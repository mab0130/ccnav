import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import { AGENTS, PROVIDERS, agentInstalled, ago, humanSize, listSessions, providerOf } from './sessions.mjs';
import { archiveSession, copyToClipboard, hasCommand, isMaybeLive, openFolder, openInNewTab, searchTranscript } from './actions.mjs';
import { attachUsage, contextLabel, humanTokens, loadUsageCache, money, refreshUsage, saveUsageCache, tokensOf } from './usage.mjs';
import { Setup } from './setup.mjs';

const h = React.createElement;

const SORTS = [
  { key: 'lastUsed', label: 'last used', fn: (a, b) => b.lastUsed - a.lastUsed },
  { key: 'created', label: 'created', fn: (a, b) => b.created - a.created },
  { key: 'size', label: 'size', fn: (a, b) => b.size - a.size },
  { key: 'context', label: 'context used', fn: (a, b) => (b.context?.used ?? -1) - (a.context?.used ?? -1) || b.lastUsed - a.lastUsed },
  { key: 'cost', label: 'cost', fn: (a, b) => (b.cost ?? -1) - (a.cost ?? -1) || b.lastUsed - a.lastUsed },
  { key: 'project', label: 'directory name', fn: (a, b) => a.cwd.toLowerCase().localeCompare(b.cwd.toLowerCase()) || b.lastUsed - a.lastUsed },
];

const pad = (s, n) => {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s.padEnd(n);
};
const oneLine = s => String(s || '').replace(/\s+/g, ' ').trim();
// Another machine's copy of a session is a different row from this machine's, even with the same id.
const keyOf = s => `${s.remote ? `${s.remote}:` : ''}${s.agent}:${s.id}`;

// Model and context window come from the transcript's tail; tokens and cost from the last refresh.
function usageLine(s) {
  const parts = [];
  if (s.model) parts.push(s.model);
  if (s.context?.used) parts.push(`context ${humanTokens(s.context.used)} of ${humanTokens(s.context.window)}`
    + ` (${Math.round((s.context.used / s.context.window) * 100)}%)`);
  if (s.usage) {
    const t = Object.values(s.usage).reduce((a, x) => ({
      input: a.input + x.input, write: a.write + x.cacheWrite5m + x.cacheWrite1h,
      read: a.read + x.cacheRead, output: a.output + x.output, all: a.all + tokensOf(x),
    }), { input: 0, write: 0, read: 0, output: 0, all: 0 });
    parts.push(`${humanTokens(t.all)} tokens (in ${humanTokens(t.input)} · cache write ${humanTokens(t.write)}`
      + ` · cache read ${humanTokens(t.read)} · out ${humanTokens(t.output)})`);
    parts.push(`~${money(s.cost)}${s.costStale ? ', changed since the last refresh' : ''}`);
  } else if (s.remote && s.cost != null) parts.push(`~${money(s.cost)} (from ${s.remote}'s last sync)`);
  else parts.push('cost: run ccnav refresh');
  return parts.join('  ·  ');
}
const DAY = 86400 * 1000;

// Every key, for the `?` screen; the footer only has room for the common ones.
const KEYS = [
  ['↑ ↓  j k', 'move (PgUp PgDn, g G for page and ends)'],
  ['[ ]', 'previous / next directory'],
  ['tab', 'cycle agents: all, then each one'],
  ['enter', 'resume in its directory'],
  ['t', 'resume in a new terminal tab'],
  ['f', 'fork (resume under a new session id)'],
  ['n', 'new session in that directory, same agent'],
  ['N', 'new project (as ccnav new)'],
  ['w', 'switch agent: hand the conversation to another agent'],
  ['o', 'open the directory'],
  ['c', 'copy the session id'],
  ['/', 'filter; tab inside it searches whole transcripts'],
  ['s', 'cycle sort'],
  ['x', 'archive the selected session'],
  ['X', 'archive sessions not used in N days'],
  ['a', 'show or hide Claude Desktop scratch sessions'],
  ['m', "show or hide other machines' sessions (after ccnav sync there)"],
  ['S', 'setup: agents, versions, sessions and costs'],
  ['?', 'this list'],
  ['q  esc', 'quit'],
];

const installedAgent = a => agentInstalled(PROVIDERS[a]);

// mode: list | filter | confirm-archive | prune-days | confirm-prune | switch-target
export function App({ sessions: initialSessions, onChoose, passthrough = [], refreshedAt: refreshedAtProp = null, usageCache = null,
  isInstalled = installedAgent, probe, shellStatus }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const width = stdout?.columns || 120;
  const height = stdout?.rows || 30;

  const [sessions, setSessions] = useState(initialSessions);
  const [cursor, setCursor] = useState(0);
  const [sortIdx, setSortIdx] = useState(0);
  const [filter, setFilter] = useState('');
  const [mode, setMode] = useState('list');
  const [deep, setDeep] = useState(false);
  const [deepHits, setDeepHits] = useState(null); // Map id -> snippet, for the last deep query
  const [searchQuery, setSearchQuery] = useState(null);
  const [showScratch, setShowScratch] = useState(false);
  // This machine's sessions first; `m` adds the other machines' from the sync folder.
  const [showRemote, setShowRemote] = useState(false);
  const [agentIdx, setAgentIdx] = useState(0); // 0 = all agents, then one per agent
  const [message, setMessage] = useState(null); // { text, color }
  const [days, setDays] = useState('30');
  const [switchTargets, setSwitchTargets] = useState([]);
  const [cache, setCache] = useState(() => usageCache || { version: 1, refreshedAt: refreshedAtProp, sessions: {} });
  const [refreshing, setRefreshing] = useState(null); // { done, total } while the setup screen refreshes costs
  const refreshedAt = cache.refreshedAt || refreshedAtProp;

  // Search once per submitted query, cancelling when the query or session list changes.
  useEffect(() => {
    if (searchQuery === null) return;
    const controller = new AbortController();
    const search = async () => {
      const hits = new Map();
      for (const s of sessions) {
        if (controller.signal.aborted) return;
        if (s.remote) continue;
        const snip = await searchTranscript(s, searchQuery, controller.signal);
        if (snip) hits.set(keyOf(s), snip);
      }
      if (controller.signal.aborted) return;
      setDeepHits(hits);
      setSearchQuery(null);
      setCursor(0);
    };
    search();
    return () => controller.abort();
  }, [searchQuery, sessions]);

  const searching = searchQuery !== null;

  const sorted = useMemo(() => {
    const q = filter.toLowerCase();
    const onlyAgent = AGENTS[agentIdx - 1];
    return sessions
      .filter(s => showScratch || !s.scratch)
      .filter(s => showRemote || !s.remote)
      .filter(s => !onlyAgent || s.agent === onlyAgent)
      .filter(s => {
        if (!q) return true;
        if (deep) return deepHits ? deepHits.has(keyOf(s)) : true;
        return [s.title, s.cwd, s.branch, s.firstPrompt, s.lastText, s.id, s.agent]
          .some(v => v && v.toLowerCase().includes(q));
      })
      .sort(SORTS[sortIdx].fn);
  }, [sessions, filter, sortIdx, showScratch, showRemote, deep, deepHits, agentIdx]);

  // Group by directory; groups appear in the order of their best session under the current sort,
  // and `rows` is re-ordered to match so the cursor walks sessions top to bottom.
  const { rows, groups } = useMemo(() => {
    const byDir = new Map();
    for (const s of sorted) {
      const k = s.cwd.toLowerCase();
      if (!byDir.has(k)) byDir.set(k, { cwd: s.cwd, exists: s.cwdExists, sessions: [] });
      byDir.get(k).sessions.push(s);
    }
    const groups = [...byDir.values()];
    return { groups, rows: groups.flatMap(g => g.sessions) };
  }, [sorted]);

  const pruneTargets = useMemo(() => {
    const n = Number(days);
    if (!Number.isFinite(n) || n < 1) return [];
    return rows.filter(s => !s.remote && Date.now() - s.lastUsed > n * DAY && !isMaybeLive(s));
  }, [rows, days]);

  const sel = rows[Math.min(cursor, rows.length - 1)];
  const listHeight = Math.max(4, height - 14);

  // Display lines: a (possibly wrapping) header per directory, then its sessions.
  const items = useMemo(() => {
    const out = [];
    let i = 0;
    for (const g of groups) {
      const elsewhere = !g.exists && g.sessions.every(s => s.remote);
      const label = `▾ ${g.cwd}  (${g.sessions.length}${g.exists ? '' : elsewhere ? ', not on this machine' : ', missing'})`;
      out.push({ kind: 'dir', group: g, label, elsewhere, lines: Math.max(1, Math.ceil(label.length / Math.max(20, width))) });
      for (const s of g.sessions) out.push({ kind: 'session', session: s, index: i++, lines: 1 });
    }
    return out;
  }, [groups, width]);

  // Pick a window of items that fits listHeight lines, keeping the cursor roughly centred.
  const visible = useMemo(() => {
    let ci = items.findIndex(it => it.kind === 'session' && it.index === cursor);
    if (ci < 0) ci = 0;
    if (!items.length) return [];
    let start = ci, end = ci + 1, used = items[ci].lines;
    const up = limit => { while (start > 0 && used + items[start - 1].lines <= limit) used += items[--start].lines; };
    const down = () => { while (end < items.length && used + items[end].lines <= listHeight) used += items[end++].lines; };
    up(Math.floor(listHeight / 2));
    down();
    up(listHeight);
    const win = items.slice(start, end);
    // Pin the directory header when the window starts mid-group.
    if (win[0]?.kind === 'session') {
      const hdrIdx = items.slice(0, start).findLastIndex(it => it.kind === 'dir');
      const hdr = { ...items[hdrIdx], label: items[hdrIdx].label + ' (cont.)' };
      let spare = listHeight - used;
      while (spare < hdr.lines && win.length > 1 && win[win.length - 1] !== items[ci]) spare += win.pop().lines;
      while (spare < hdr.lines && win.length > 1) spare += win.shift().lines;
      if (spare >= hdr.lines) win.unshift(hdr);
    }
    return win;
  }, [items, cursor, listHeight]);

  const flash = (text, color = 'green') => setMessage({ text, color });

  const requireDir = () => {
    if (sel.cwdExists) return true;
    flash(sel.remote ? `${sel.cwd} is not on this machine, so it cannot be continued here yet.` : `Directory no longer exists: ${sel.cwd}`, 'red');
    return false;
  };

  // Another machine's session can only be read or continued here with w; the rest needs it on this machine.
  const requireLocal = () => {
    if (!sel?.remote) return true;
    flash(`This session is on ${sel.remote}. Press w to continue it here in any agent.`, 'yellow');
    return false;
  };

  const choose = (action, extra = {}) => {
    if (!sel || (action !== 'switch' && !requireLocal()) || !requireDir()) return;
    onChoose({ action, session: sel, ...extra });
    exit();
  };

  // `w`: straight to the other agent when only one is installed, otherwise ask which.
  const startSwitch = () => {
    if (!sel || !requireDir()) return;
    // From another machine, the same agent is a target too: it continues the conversation here.
    const others = sel.remote ? [...AGENTS] : AGENTS.filter(a => a !== sel.agent);
    const installed = others.filter(a => isInstalled(a));
    const targets = installed.length ? installed : others;
    if (targets.length === 1) choose('switch', { target: targets[0] });
    else { setSwitchTargets(targets); setMode('switch-target'); }
  };

  // `r` on the setup screen: the same refresh as `ccnav refresh`, over every agent's sessions (a filtered
  // list would mark the others as gone), then the picker's costs are updated in place.
  const refreshCosts = async () => {
    if (refreshing) return;
    setRefreshing({ done: 0, total: 0 });
    try {
      const all = listSessions({ onError: () => {} });
      let failed = 0;
      const r = await refreshUsage(all, {
        providers: PROVIDERS, cache: loadUsageCache(), onError: () => { failed++; },
        onProgress: (i, n) => { if (i % 10 === 0 || i === n) setRefreshing({ done: i, total: n }); },
      });
      saveUsageCache(r.cache);
      setSessions(list => { const copy = list.map(x => ({ ...x })); attachUsage(copy, r.cache); return copy; });
      setCache(r.cache);
      flash(`Read ${r.scanned} changed session${r.scanned === 1 ? '' : 's'}, ${r.reused} unchanged${failed ? `, ${failed} unreadable` : ''}.`);
    } catch (e) { flash(`Refresh failed: ${e.message}`, 'red'); }
    finally { setRefreshing(null); }
  };

  const removeSessions = gone => {
    const ids = new Set(gone.map(keyOf));
    setSessions(list => list.filter(s => !ids.has(keyOf(s))));
    setCursor(c => Math.max(0, Math.min(c, rows.length - 1 - gone.length)));
  };

  const archive = targets => {
    const done = [];
    for (const s of targets) {
      try { archiveSession(s); done.push(s); } catch (e) { flash(`Archive failed for ${s.id}: ${e.message}`, 'red'); }
    }
    removeSessions(done);
    if (done.length) flash(`Archived ${done.length} session${done.length === 1 ? '' : 's'} to the agent's ccnav-archive folder`);
  };

  useInput((input, key) => {
    setMessage(null);

    if (mode === 'setup') {
      if (key.escape || input === 'S' || input === 'q') setMode('list');
      else if (input === 'r') refreshCosts();
      return;
    }
    if (mode === 'help') { setMode('list'); return; }

    if (mode === 'filter') {
      if (key.escape) { setMode('list'); setFilter(''); setDeepHits(null); setSearchQuery(null); return; }
      if (key.tab) { setDeep(d => !d); setDeepHits(null); setSearchQuery(null); return; }
      if (key.return) { setMode('list'); if (deep && filter) { setDeepHits(null); setSearchQuery(filter); } return; }
      if (key.backspace || key.delete) { setFilter(f => f.slice(0, -1)); setDeepHits(null); setSearchQuery(null); setCursor(0); return; }
      if (input && !key.ctrl && !key.meta) { setFilter(f => f + input); setDeepHits(null); setSearchQuery(null); setCursor(0); }
      return;
    }

    if (mode === 'switch-target') {
      const byNumber = switchTargets[Number(input) - 1];
      const byName = input && /^[a-z]$/i.test(input) ? switchTargets.find(a => a.startsWith(input.toLowerCase())) : null;
      setMode('list');
      if (byNumber || byName) choose('switch', { target: byNumber || byName });
      return;
    }

    if (mode === 'confirm-archive') {
      if (input === 'y' || input === 'Y') archive([sel]);
      setMode('list');
      return;
    }

    if (mode === 'prune-days') {
      if (key.escape) { setMode('list'); return; }
      if (key.return) { setMode(pruneTargets.length ? 'confirm-prune' : 'list'); if (!pruneTargets.length) flash('Nothing that old.', 'yellow'); return; }
      if (key.backspace || key.delete) { setDays(d => d.slice(0, -1)); return; }
      if (/^\d$/.test(input)) setDays(d => (d + input).slice(0, 4));
      return;
    }

    if (mode === 'confirm-prune') {
      if (input === 'y' || input === 'Y') archive(pruneTargets);
      setMode('list');
      return;
    }

    const move = d => setCursor(c => Math.max(0, Math.min(rows.length - 1, c + d)));
    if (key.upArrow || input === 'k') move(-1);
    else if (key.downArrow || input === 'j') move(1);
    else if (key.pageUp) move(-listHeight);
    else if (key.pageDown) move(listHeight);
    else if (input === 'g') setCursor(0);
    else if (input === 'G') setCursor(rows.length - 1);
    else if (input === ']' || input === '[') {
      // Jump to the first session of the next / previous directory.
      const starts = [];
      let n = 0;
      for (const g of groups) { starts.push(n); n += g.sessions.length; }
      const cur = starts.findLastIndex(st => st <= cursor);
      const target = input === ']' ? starts[cur + 1] : (cursor > starts[cur] ? starts[cur] : starts[cur - 1]);
      if (target !== undefined) setCursor(target);
    }
    else if (key.return) choose('resume');
    else if (input === 'f') choose('fork');
    else if (input === 'n') choose('new');
    else if (input === 'N') { onChoose({ action: 'new-project' }); exit(); }
    else if (input === 'w') startSwitch();
    else if (input === 't' && sel && requireLocal() && requireDir()) {
      try {
        const p = providerOf(sel);
        // A new tab has nowhere to report an install prompt, so send them to enter instead.
        if (!agentInstalled(p)) {
          flash(`${p.command} is not installed — press enter to resume and ccnav will offer to install it.`, 'yellow');
          return;
        }
        const where = openInNewTab(p.command, sel.cwd, p.launchArgs('resume', sel, passthrough), oneLine(sel.title) || sel.id);
        flash(`Opened "${oneLine(sel.title) || sel.id}" in a new ${where}`);
      } catch (e) { flash(`Could not open a new tab: ${e.message}`, 'red'); }
    }
    else if (input === 'o' && sel && requireDir()) { openFolder(sel.cwd); flash(`Opened ${sel.cwd}`); }
    else if (input === 'c' && sel) {
      try { copyToClipboard(sel.id); flash(`Copied ${sel.id}`); } catch (e) { flash(`Copy failed: ${e.message}`, 'red'); }
    }
    else if (input === 'x' && sel && requireLocal()) {
      if (isMaybeLive(sel)) flash('Used in the last 10 minutes; it may still be open. Not archiving.', 'yellow');
      else setMode('confirm-archive');
    }
    else if (input === 'X') setMode('prune-days');
    else if (input === '/') setMode('filter');
    else if (input === 's') { setSortIdx(i => (i + 1) % SORTS.length); setCursor(0); }
    else if (key.tab) { setAgentIdx(i => (i + 1) % (AGENTS.length + 1)); setCursor(0); }
    else if (input === 'a') { setShowScratch(v => !v); setCursor(0); }
    else if (input === 'm') {
      if (!sessions.some(x => x.remote)) flash('No other machines yet: run ccnav sync on each of them.', 'yellow');
      else { setShowRemote(v => !v); setCursor(0); }
    }
    else if (input === 'S') setMode('setup');
    else if (input === '?') setMode('help');
    else if (key.escape && filter) { setFilter(''); setDeepHits(null); setSearchQuery(null); setCursor(0); }
    else if (input === 'q' || key.escape) exit();
  });

  // A MACHINE column appears once another machine's sessions are listed (after ccnav sync there).
  const machineW = rows.some(s => s.remote) ? 14 : 0;
  const cTitle = Math.max(20, width - 4 - 2 - 14 - 10 - 10 - 7 - 9 - 9 - 7 - (machineW ? machineW + 1 : 0));
  const header = pad('TITLE', cTitle) + ' ' + (machineW ? pad('MACHINE', machineW) + ' ' : '') + pad('BRANCH', 14) + ' '
    + pad('CREATED', 10) + ' ' + pad('LAST USED', 10) + ' ' + pad('SIZE', 7) + ' '
    + pad('CONTEXT', 9) + ' ' + 'COST'.padStart(9);
  const costed = rows.filter(s => s.cost != null);
  const costNote = !refreshedAt ? ' · ccnav refresh for costs'
    : ` · ${money(costed.reduce((a, s) => a + s.cost, 0))} est.`
      + (costed.some(s => s.costStale) || costed.length < rows.length ? ` as of ${ago(new Date(refreshedAt))} (+ changed since)` : '');
  const hiddenScratch = showScratch ? 0 : sessions.filter(s => s.scratch).length;
  const hiddenRemote = showRemote ? 0 : sessions.filter(s => s.remote).length;
  const agentCounts = AGENTS
    .map(a => [a, rows.filter(s => s.agent === a).length])
    .filter(([, n]) => n)
    .map(([a, n]) => ` · ${n} ${a}`).join('');

  const filterLine = h(Text, { wrap: 'truncate' },
    h(Text, { color: mode === 'filter' ? 'yellow' : 'gray' }, deep ? 'full-text / ' : 'filter / '),
    filter || (mode === 'filter' ? '' : h(Text, { dimColor: true }, 'press / to filter')),
    mode === 'filter' ? h(Text, { inverse: true }, ' ') : null,
    mode === 'filter' ? h(Text, { dimColor: true }, deep
      ? '   tab: titles only · enter: search all transcripts'
      : '   tab: search full transcripts') : null,
    searching ? h(Text, { color: 'yellow' }, '   searching…') : null,
    deep && deepHits && !searching ? h(Text, { dimColor: true }, `   ${deepHits.size} transcripts match`) : null,
  );

  let prompt = null;
  if (mode === 'switch-target' && sel) {
    prompt = h(Text, { color: 'yellow' }, `Switch "${oneLine(sel.title) || sel.id}" to: `,
      ...switchTargets.map((a, i) => h(Text, { key: a }, `${i + 1}) `, h(Text, { color: PROVIDERS[a].color }, PROVIDERS[a].glyph), ` ${a}   `)),
      h(Text, { dimColor: true }, 'any other key cancels'));
  } else if (mode === 'confirm-archive' && sel) {
    prompt = h(Text, { color: 'yellow' }, `Archive "${oneLine(sel.title) || sel.id}"? It moves to the ${sel.agent} ccnav-archive folder and can be moved back. (y/N)`);
  } else if (mode === 'prune-days') {
    prompt = h(Text, { color: 'yellow' }, 'Archive sessions not used in the last ', h(Text, { inverse: true }, days || ' '),
      ` days  →  ${pruneTargets.length} match (of those listed). enter to continue, esc to cancel`);
  } else if (mode === 'confirm-prune') {
    prompt = h(Text, { color: 'yellow' }, `Archive ${pruneTargets.length} sessions not used in ${days} days? (y/N)`);
  }

  const snippet = sel && deep && deepHits?.get(keyOf(sel));

  const note = message ? h(Text, { color: message.color, wrap: 'truncate' }, message.text) : null;
  if (mode === 'setup') {
    return h(Box, { flexDirection: 'column', width },
      h(Setup, { cache, refreshing, ...(probe && { probe }), ...(shellStatus && { shellStatus }) }),
      note,
      h(Text, { dimColor: true, wrap: 'truncate' }, '\nesc back  r refresh costs (reads every transcript that changed)'));
  }
  if (mode === 'help') {
    return h(Box, { flexDirection: 'column', width },
      h(Text, { bold: true, color: 'cyan' }, 'ccnav keys'),
      ...KEYS.map(([k, what]) => h(Text, { key: k, wrap: 'truncate' }, h(Text, { bold: true }, `  ${k.padEnd(14)}`), what)),
      h(Text, { dimColor: true }, '\nany key to go back'));
  }

  return h(Box, { flexDirection: 'column', width },
    h(Box, null,
      h(Box, { flexShrink: 0 }, h(Text, { bold: true, color: 'cyan' }, 'ccnav')),
      h(Text, { dimColor: true, wrap: 'truncate' },
        ` ${rows.length} sessions${agentCounts} · sorted by ${SORTS[sortIdx].label}`
        + (AGENTS[agentIdx - 1] ? ` · ${AGENTS[agentIdx - 1]} only (tab)` : '')
        + (hiddenRemote ? ` · ${hiddenRemote} from other machines hidden (m)` : '')
        + (hiddenScratch ? ` · ${hiddenScratch} desktop scratch hidden (a)` : '')
        + costNote),
    ),
    filterLine,
    h(Text, { bold: true, dimColor: true }, '      ' + header),
    ...visible.map(it => {
      if (it.kind === 'dir') {
        return h(Text, { key: 'dir:' + it.group.cwd, bold: true, color: it.group.exists ? 'cyan' : it.elsewhere ? 'gray' : 'red', wrap: 'wrap' }, it.label);
      }
      const s = it.session;
      const p = providerOf(s);
      const active = it.index === cursor;
      const line = pad(oneLine(s.title || s.firstPrompt) || '(untitled)', cTitle) + ' '
        + (machineW ? pad(s.remote || '', machineW) + ' ' : '') + pad(s.branch, 14) + ' ' + pad(ago(s.created), 10) + ' ' + pad(ago(s.lastUsed), 10) + ' '
        + pad(humanSize(s.size), 7) + ' ' + pad(contextLabel(s.context), 9) + ' '
        + (s.cost == null ? '' : money(s.cost) + (s.costStale ? '+' : '')).padStart(9);
      // Other machines' sessions are dimmed; a missing folder is only red for this machine's own.
      const missing = !s.cwdExists && !s.remote;
      return h(Text, { key: keyOf(s), inverse: active, dimColor: Boolean(s.remote) && !active, color: missing ? 'red' : undefined, wrap: 'truncate' },
        (active ? '  › ' : '    '),
        h(Text, { color: missing ? 'red' : p.color }, p.glyph + ' '),
        line);
    }),
    rows.length === 0 ? h(Text, { dimColor: true }, searching ? '  searching…' : '  no sessions match') : null,
    h(Box, { marginTop: 1, flexDirection: 'column', borderStyle: 'round', borderColor: 'gray', paddingX: 1 },
      sel ? [
        h(Text, { key: 'p', wrap: 'truncate' }, h(Text, { dimColor: true }, 'dir    '), sel.cwd,
          sel.cwdExists ? '' : h(Text, { color: sel.remote ? 'gray' : 'red' }, sel.remote ? '  (not on this machine)' : '  (missing)')),
        h(Text, { key: 'i', wrap: 'truncate' }, h(Text, { dimColor: true }, 'id     '), sel.id,
          sel.remote ? h(Text, { color: 'yellow' }, `  ·  on ${sel.remote}`) : null,
          h(Text, { dimColor: true }, `  ·  ${sel.agent}${sel.origin === 'desktop' ? ' (desktop/IDE)' : ''}`
            + `${sel.version ? ' ' + sel.version : ''}`
            + `  ·  started ${sel.created.toLocaleString()}  ·  last ${sel.lastUsed.toLocaleString()}`)),
        h(Text, { key: 'u', wrap: 'truncate' }, h(Text, { dimColor: true }, 'usage  '), usageLine(sel)),
        h(Text, { key: 'f', wrap: 'truncate' }, h(Text, { dimColor: true }, 'first  '), oneLine(sel.firstPrompt)),
        snippet
          ? h(Text, { key: 'm', wrap: 'truncate' }, h(Text, { dimColor: true }, 'match  '), h(Text, { color: 'yellow' }, '…' + snippet + '…'))
          : h(Text, { key: 'l', wrap: 'truncate' }, h(Text, { dimColor: true }, pad(sel.lastLabel || 'last', 7)), oneLine(sel.lastText)),
      ] : h(Text, { dimColor: true }, 'nothing selected'),
    ),
    prompt,
    note,
    h(Text, { dimColor: true, wrap: 'truncate' },
      '↑↓ move  enter resume  n new here  N new project  w switch agent  / filter  s sort  tab agent  S setup  ? all keys  q quit'),
  );
}
