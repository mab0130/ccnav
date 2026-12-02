// The setup screen (`S` in the picker): which agents are installed, what their sessions add up to, and
// what they cost, all from inside ccnav. Agent versions and the shell function are checked in the
// background when the screen opens, so none of it slows the picker down at start.
import fs from 'node:fs';
import path from 'node:path';
import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { AGENTS, PROVIDERS, ago, humanSize, listSessions, shortPath } from './sessions.mjs';
import { installCommand, probeAgent, shellFunctionStatus } from './platform.mjs';
import { CACHE_FILE, CCNAV_HOME, humanTokens, money, parseSince, periodTotals } from './usage.mjs';
import { AGENT_NAMES, HANDOFF_DIR } from './handoff.mjs';
import { CONFIG_FILE, loadConfig } from './project.mjs';
import { readMachines, syncSettings } from './sync.mjs';

const h = React.createElement;
export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const pad = (s, n) => {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s.padEnd(n);
};
const installHint = a => installCommand(a)?.label || '';

function folderStats(dir) {
  let files = 0, bytes = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      try { const st = fs.statSync(path.join(dir, f)); if (st.isFile()) { files++; bytes += st.size; } } catch { /* vanished */ }
    }
  } catch { /* none yet */ }
  return { files, bytes };
}

// What the sessions on disk add up to, per agent. Archived ones are counted separately.
function agentStats() {
  const sessions = listSessions({ onError: () => {} });
  return Object.fromEntries(AGENTS.map(a => {
    const mine = sessions.filter(s => s.agent === a);
    return [a, {
      count: mine.length,
      archived: PROVIDERS[a].archivedCount?.() ?? 0,
      bytes: mine.reduce((n, s) => n + (s.size || 0), 0),
      first: mine.length ? new Date(Math.min(...mine.map(s => s.created))) : null,
      last: mine.length ? new Date(Math.max(...mine.map(s => s.lastUsed))) : null,
    }];
  }));
}

export function Setup({ cache, refreshing = null, probe = probeAgent, shellStatus = shellFunctionStatus }) {
  const [found, setFound] = useState({}); // agent -> { path, version }, as each check finishes
  const [shell, setShell] = useState(null);
  const [stats] = useState(agentStats);
  const [handoffs] = useState(() => folderStats(HANDOFF_DIR));
  const [config] = useState(() => { try { return loadConfig(); } catch (e) { return { error: e.message }; } });
  // Every machine that has run `ccnav sync`, from the indexes in the sync folder (this one included).
  const [sync] = useState(() => {
    const settings = syncSettings(config.error ? {} : config);
    return { settings, ...(settings.folder ? readMachines(settings.folder) : { machines: [], errors: [] }) };
  });

  useEffect(() => {
    let live = true;
    for (const a of AGENTS) {
      // An agent with its own check (Grok) that fails it is not run at all: whatever is on PATH may not be it.
      Promise.resolve().then(() => (PROVIDERS[a].isInstalled && !PROVIDERS[a].isInstalled() ? { path: null, version: null } : probe(PROVIDERS[a].command)))
        .catch(() => ({ path: null, version: null }))
        .then(r => { if (live) setFound(x => ({ ...x, [a]: r })); });
    }
    Promise.resolve().then(() => shellStatus()).then(r => { if (live) setShell(r); }, () => {});
    return () => { live = false; };
  }, []);

  const periods = [['last 7 days', parseSince('7d')], ['last 30 days', parseSince('30d')], ['all time', null]];
  const totals = periods.map(([, since]) => periodTotals(cache, since));
  const cell = t => `${money(t?.cost || 0).padStart(10)} ${humanTokens(t?.tokens || 0).padStart(7)}`;
  const section = title => h(Text, { bold: true, color: 'cyan' }, title);
  const dim = text => h(Text, { dimColor: true }, text);

  const agentRows = AGENTS.flatMap(a => {
    const p = PROVIDERS[a], st = stats[a], f = found[a];
    const version = !f ? dim(pad('checking…', 22)) : f.path ? pad(f.version || 'installed', 22) : h(Text, { color: 'red' }, pad('not installed', 22));
    const where = f?.path ? dim(shortPath(f.path)) : '';
    // A missing agent's install command gets a line of its own, so it is never cut off.
    const install = f && !f.path ? [h(Text, { key: `install-${a}`, color: 'yellow', wrap: 'truncate' }, `      install: ${installHint(a)}`)] : [];
    return [h(Text, { key: `agent-${a}`, wrap: 'truncate' },
      '  ', h(Text, { color: p.color }, p.glyph), ' ', pad(AGENT_NAMES[a] || a, 12), version, ' ',
      String(st.count).padStart(8), String(st.archived).padStart(9), humanSize(st.bytes).padStart(8), '  ',
      pad(st.first ? ago(st.first) : '-', 9), pad(st.last ? ago(st.last) : '-', 9),
      money(totals[2].byAgent[a]?.cost || 0).padStart(10), '  ', where), ...install];
  });

  const usageHead = cache.refreshedAt ? `from the refresh ${ago(new Date(cache.refreshedAt))}` : 'nothing recorded yet: press r';
  const topModels = totals[1].byModel.filter(m => m.tokens).slice(0, 5);
  const shellLine = !shell ? dim('checking…')
    : shell.installed ? `installed in ${shortPath(shell.file)}`
      : h(Text, { color: 'yellow' }, `not installed (ccnav --install-shell writes it to ${shortPath(shell.file)})`);

  return h(Box, { flexDirection: 'column' },
    h(Box, null, h(Text, { bold: true, color: 'cyan' }, 'ccnav setup'), dim(`  v${VERSION}`)),
    h(Text, null, ' '),
    section('Agents'),
    h(Text, { dimColor: true, wrap: 'truncate' }, `    ${pad('AGENT', 12)}${pad('VERSION', 22)} ${'SESSIONS'.padStart(8)}${'ARCHIVED'.padStart(9)}${'DISK'.padStart(8)}  ${pad('FIRST', 9)}${pad('LAST', 9)}${'COST'.padStart(10)}  PATH`),
    ...agentRows,
    h(Text, null, ' '),
    h(Text, { wrap: 'truncate' }, h(Text, { bold: true, color: 'cyan' }, 'Usage'), dim(`  ${usageHead}`),
      refreshing ? h(Text, { color: 'yellow' }, `   reading transcripts ${refreshing.done}/${refreshing.total}…`) : null),
    dim(`  ${pad('', 14)}${periods.map(([label]) => label.padStart(18)).join('  ')}`),
    h(Text, { wrap: 'truncate' }, `  ${pad('all agents', 14)}${totals.map(t => cell(t.all)).join('  ')}`),
    ...AGENTS.map(a => h(Text, { key: `usage-${a}`, wrap: 'truncate' }, '  ', h(Text, { color: PROVIDERS[a].color }, PROVIDERS[a].glyph), ' ',
      pad(AGENT_NAMES[a] || a, 12), totals.map(t => cell(t.byAgent[a])).join('  '))),
    topModels.length ? dim('  top models, last 30 days') : null,
    ...topModels.map(m => h(Text, { key: m.model, wrap: 'truncate' }, `    ${pad(m.model, 32)}${money(m.cost).padStart(10)} ${humanTokens(m.tokens).padStart(7)}`)),
    h(Text, null, ' '),
    h(Text, { wrap: 'truncate' }, h(Text, { bold: true, color: 'cyan' }, 'Machines'),
      dim(sync.settings.folder ? `  synced to ${shortPath(sync.settings.folder)}` : '  no sync folder: ccnav sync --folder <path>')),
    ...(sync.machines.length ? [dim(`    ${pad('MACHINE', 18)}${'SESSIONS'.padStart(8)}  ${pad('LAST SYNC', 12)}${'COST'.padStart(10)}`)] : [dim('    no machine has run ccnav sync yet')]),
    ...sync.machines.map(m => h(Text, { key: `machine-${m.machine}`, wrap: 'truncate' },
      `    ${pad(m.machine + (m.machine === sync.settings.machine ? ' (this one)' : ''), 18)}${String(m.sessions.length).padStart(8)}  `
      + `${pad(ago(new Date(m.syncedAt)), 12)}${money(m.sessions.reduce((n, e) => n + (e.cost || 0), 0)).padStart(10)}`)),
    ...sync.errors.map(e => h(Text, { key: `err-${e.file}`, color: 'yellow', wrap: 'truncate' }, `    could not read ${e.file}: ${e.error}`)),
    h(Text, null, ' '),
    section('ccnav'),
    h(Text, { wrap: 'truncate' }, dim('  home      '), shortPath(CCNAV_HOME)),
    h(Text, { wrap: 'truncate' }, dim('  projects  '), config.error ? h(Text, { color: 'red' }, config.error)
      : config.projectsDir ? shortPath(config.projectsDir) : dim('not set yet (ccnav new asks)'), dim(`  in ${shortPath(CONFIG_FILE)}`)),
    h(Text, { wrap: 'truncate' }, dim('  shell     '), shellLine),
    h(Text, { wrap: 'truncate' }, dim('  costs     '), shortPath(CACHE_FILE)),
    h(Text, { wrap: 'truncate' }, dim('  handoffs  '), `${handoffs.files} file${handoffs.files === 1 ? '' : 's'}, ${humanSize(handoffs.bytes)}`, dim(`  in ${shortPath(HANDOFF_DIR)}`)),
  );
}
