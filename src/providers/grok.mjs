// Grok Build sessions: $GROK_HOME/sessions/<url-encoded dir>/<session-id>/, a folder per session.
// summary.json is the index entry; updates.jsonl is the conversation log Grok itself resumes from.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forEachRecord, humanText, readEnds } from '../jsonl.mjs';
import { addTally, contextWindow, dayOf, fingerprint } from '../usage.mjs';
import { toolLine } from '../handoff.mjs';

export const agent = 'grok';
export const glyph = '▲';
export const color = 'magenta';
// `ccnav here`: Grok's "always-approve" mode. Unlike the other two, deny rules and hooks still apply.
export const AUTO_ARGS = ['--always-approve'];

export const HOME_DIR = process.env.GROK_HOME || path.join(os.homedir(), '.grok');
export const SESSIONS_ROOT = path.join(HOME_DIR, 'sessions');
export const ARCHIVE_ROOT = path.join(HOME_DIR, 'ccnav-archive');
const ACTIVE_FILE = path.join(HOME_DIR, 'active_sessions.json');
const CONVERSATION = 'updates.jsonl';

// Grok installs its own binary here. An unrelated npm package also puts a `grok` command on PATH, so
// Grok only counts as installed from this folder, and is always launched from it by its full path.
const OWN_BIN = path.join(HOME_DIR, 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok');
export let command = fs.existsSync(OWN_BIN) ? OWN_BIN : 'grok';
export function isInstalled() {
  const yes = fs.existsSync(OWN_BIN);
  if (yes) command = OWN_BIN; // installed since ccnav started
  return yes;
}

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const updateOf = r => r?.params?.update;
// Records carry whole seconds and microseconds; the microseconds are exact.
const timeOf = r => (r.timestamp_us ? r.timestamp_us / 1000 : r.timestamp ? r.timestamp * 1000 : undefined);

function folderSize(dir) {
  let size = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isFile()) try { size += fs.statSync(path.join(dir, e.name)).size; } catch { /* vanished */ }
    }
  } catch { /* unreadable */ }
  return size;
}

export function readSession(dir) {
  const summary = readJson(path.join(dir, 'summary.json'));
  const cwd = summary?.info?.cwd;
  if (!cwd) return null; // not a session folder, or never got as far as an index entry

  const file = path.join(dir, CONVERSATION);
  let stat = null;
  try { stat = fs.statSync(file); } catch { /* no conversation yet */ }
  let firstPrompt = '', lastText = '';
  if (stat?.size) {
    const { head, tail } = readEnds(file);
    firstPrompt = head.map(r => (updateOf(r)?.sessionUpdate === 'user_message_chunk' ? humanText(updateOf(r).content?.text) : ''))
      .find(Boolean) || '';
    for (const r of tail) {
      const u = updateOf(r);
      if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.text?.trim()) lastText = u.content.text;
    }
  }

  const model = summary.current_model_id || '';
  const signals = readJson(path.join(dir, 'signals.json'));
  const dirStat = fs.statSync(dir);
  const stamps = [summary.updated_at, summary.last_active_at].map(t => t && new Date(t)).filter(d => d && !Number.isNaN(d.getTime()));
  if (stat) stamps.push(stat.mtime);
  return {
    agent,
    id: summary.info.id || path.basename(dir),
    file: stat ? file : path.join(dir, 'summary.json'),
    // The whole folder is the session, so archiving moves it in one piece.
    dir,
    extraPaths: [],
    root: SESSIONS_ROOT,
    archiveRoot: ARCHIVE_ROOT,
    cwd,
    cwdExists: fs.existsSync(cwd),
    branch: '',
    version: '',
    origin: 'cli',
    title: summary.generated_title || '',
    firstPrompt,
    lastText: humanText(lastText || summary.last_turn_summary),
    lastLabel: 'reply',
    created: new Date(summary.created_at || dirStat.birthtime),
    lastUsed: stamps.length ? new Date(Math.max(...stamps.map(Number))) : dirStat.mtime,
    size: folderSize(dir),
    fingerprint: fingerprint(stat || dirStat),
    model,
    context: signals?.contextTokensUsed ? {
      used: signals.contextTokensUsed,
      window: signals.contextWindowTokens || summary.context_window || contextWindow(model),
    } : null,
    // A subagent's session says so in the context its prompt was built from.
    subagent: readJson(path.join(dir, 'prompt_context.json'))?.audience === 'subagent',
    scratch: false,
  };
}

// sessions/<encoded dir>/<id>/. A subagent runs as a session of its own in the same tree. It is not
// listed (its usage is already in the parent's turn totals), and it is archived along with its parent,
// whose subagents/*/meta.json names it.
export function listSessions({ onError = (file, error) => console.error(`ccnav: could not read Grok session at ${file}: ${error.message}`) } = {}) {
  if (!fs.existsSync(SESSIONS_ROOT)) return [];
  const found = [];
  const childrenOf = new Map(); // parent id -> child ids
  const list = dir => {
    try { return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()); }
    catch (error) { onError(dir, error); return []; }
  };
  for (const group of list(SESSIONS_ROOT)) {
    const groupDir = path.join(SESSIONS_ROOT, group.name);
    for (const entry of list(groupDir)) {
      const dir = path.join(groupDir, entry.name);
      try {
        const s = readSession(dir);
        if (s) found.push(s);
        const subs = path.join(dir, 'subagents');
        if (s && fs.existsSync(subs)) {
          childrenOf.set(s.id, fs.readdirSync(subs).map(sub => readJson(path.join(subs, sub, 'meta.json'))?.child_session_id).filter(Boolean));
        }
      } catch (error) { onError(dir, error); }
    }
  }
  const byId = new Map(found.map(s => [s.id, s]));
  const children = new Set([...childrenOf.values()].flat());
  const top = found.filter(s => !s.subagent && !children.has(s.id));
  for (const s of top) s.extraPaths = (childrenOf.get(s.id) || []).map(id => byId.get(id)?.dir).filter(Boolean);
  return top;
}

// Grok lists the sessions it has open; one of those must not be moved out from under it.
export function isOpen(s) {
  const active = readJson(ACTIVE_FILE);
  return Boolean(active) && JSON.stringify(active).includes(s.id);
}

export function usageFingerprint(s) {
  try { return fingerprint(fs.statSync(s.file)); } catch { return '-'; }
}

// Each turn_completed record carries that turn's usage, per model, subagents included. Newer Grok
// also records what the turn cost (`costUsdTicks`, 10^10 ticks to the dollar): that is kept under an
// `@reported` key and shown as is, while older turns without it are priced like the other agents.
export async function scanUsage(s) {
  const byDay = {};
  await forEachRecord(s.file, ['"turn_completed"'], r => {
    const u = updateOf(r);
    if (u?.sessionUpdate !== 'turn_completed' || !u.usage) return;
    const day = dayOf(timeOf(r));
    const perModel = Object.entries(u.usage.modelUsage || {});
    const parts = perModel.length ? perModel : [[s.model || 'unknown', u.usage]];
    for (const [model, m] of parts) {
      const ticks = m.costUsdTicks ?? (parts.length === 1 ? u.usage.costUsdTicks : undefined);
      const cacheRead = m.cachedReadTokens || 0, cacheWrite = m.cacheCreationTokens || 0;
      addTally(byDay[day] ||= {}, ticks == null ? model : `${model}@reported`, {
        // inputTokens counts the cached part too.
        input: Math.max(0, (m.inputTokens || 0) - cacheRead - cacheWrite),
        cacheWrite5m: cacheWrite,
        cacheRead,
        output: m.outputTokens || 0,
        requests: m.modelCalls || 0,
        reportedUsd: ticks == null ? 0 : ticks / 1e10,
      });
    }
  });
  return byDay;
}

// The conversation as text, for handing it to another agent: prompts, replies and one line per tool
// call. Thinking, tool output, hooks and plan updates are left out. Messages arrive as chunks, so
// consecutive chunks of the same kind are joined.
export async function readConversation(s) {
  const out = [];
  await forEachRecord(s.file, ['"user_message_chunk"', '"agent_message_chunk"', '"tool_call"'], r => {
    const u = updateOf(r);
    const kind = u?.sessionUpdate;
    if (kind === 'tool_call') { out.push({ role: 'tool', text: toolLine(u.title || u.kind || 'tool', u.rawInput) }); return; }
    if (kind !== 'user_message_chunk' && kind !== 'agent_message_chunk') return;
    const role = kind === 'user_message_chunk' ? 'user' : 'assistant';
    const text = u.content?.type === 'text' || !u.content?.type ? String(u.content?.text || '') : '';
    if (!text) return;
    const last = out[out.length - 1];
    if (last?.role === role) last.raw += text;
    else out.push({ role, raw: text });
  });
  return out
    .map(e => (e.role === 'tool' ? e : { role: e.role, text: e.role === 'user' ? humanText(e.raw) : e.raw.trim() }))
    .filter(e => e.text);
}

export function launchArgs(action, session, passthrough = []) {
  if (action === 'fork') return ['--resume', session.id, '--fork-session', ...passthrough];
  if (action === 'new') return [...passthrough];
  return ['--resume', session.id, ...passthrough];
}

// Archived sessions, for the setup screen: <encoded dir>/<id>/ folders under the archive.
export function archivedCount() {
  let n = 0;
  try {
    for (const g of fs.readdirSync(ARCHIVE_ROOT, { withFileTypes: true })) {
      if (!g.isDirectory()) continue;
      for (const d of fs.readdirSync(path.join(ARCHIVE_ROOT, g.name))) if (fs.existsSync(path.join(ARCHIVE_ROOT, g.name, d, 'summary.json'))) n++;
    }
  } catch { /* no archive yet */ }
  return n;
}
