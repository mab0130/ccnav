// `ccnav sync`: a one-way backup of this machine's sessions into a sync folder (by default in the
// personal OneDrive), plus an index of them, so ccnav on every machine can show which machine each
// session is on. Nothing is ever deleted from the backup, and nothing is read back into the agents.
//
//   <sync folder>/machines/<machine>.json                    index: every session on that machine
//   <sync folder>/machines/<machine>/raw/<agent>/<path>      the session files, as under the agent's root
//   <sync folder>/machines/<machine>/memory/<agent>/<path>   Claude's CLAUDE.md and memory files, Grok's memory
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROVIDERS } from './sessions.mjs';

export const INDEX_VERSION = 1;
const IS_WIN = process.platform === 'win32';
// OneDrive (and SharePoint behind it) refuses paths longer than this.
export const ONEDRIVE_PATH_LIMIT = 400;

// The personal OneDrive only: on Windows `OneDrive` can point at a work account, `OneDriveConsumer` cannot.
export function defaultSyncFolder() {
  const candidates = IS_WIN ? [process.env.OneDriveConsumer]
    : [path.join(os.homedir(), 'Library', 'CloudStorage', 'OneDrive-Personal')];
  const base = candidates.find(c => c && fs.existsSync(c));
  return base ? path.join(base, 'ccnav-sync') : null;
}

const safeName = s => String(s || 'machine').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60);

// CCNAV_SYNC_DIR (used by the tests) wins over the saved folder, which wins over the default. The
// machine name is saved on the first sync, so a renamed computer keeps its history under one name.
export function syncSettings(config = {}) {
  return {
    folder: process.env.CCNAV_SYNC_DIR || config.syncFolder || defaultSyncFolder(),
    machine: safeName(config.machineName || os.hostname()),
    exclude: (config.syncExclude || []).map(s => String(s).toLowerCase()).filter(Boolean),
  };
}

const excluded = (s, exclude) => exclude.some(x => s.cwd.toLowerCase().includes(x));

function* walk(p) {
  let st;
  try { st = fs.statSync(p); } catch { return; }
  if (st.isFile()) { yield { file: p, st }; return; }
  if (!st.isDirectory()) return;
  for (const e of fs.readdirSync(p)) yield* walk(path.join(p, e));
}

// Every file that makes up a session: the transcript and what belongs with it. Lock files are skipped.
function sessionFiles(s) {
  const sources = [s.dir || s.file, ...(s.extraPaths || []), ...(s.childFiles || [])];
  const out = [];
  for (const src of sources) for (const f of walk(src)) if (!f.file.endsWith('.lock')) out.push(f);
  return out;
}

// Claude's global CLAUDE.md and per-project memory, and Grok's memory. Codex keeps its memory in a live
// SQLite database, which a plain copy could catch mid-write, so it is left out.
function memoryFiles() {
  const out = [];
  const claudeHome = PROVIDERS.claude.HOME_DIR;
  const add = (agent, root, file, st) => out.push({ agent, rel: path.relative(root, file), file, st });
  for (const f of walk(path.join(claudeHome, 'CLAUDE.md'))) add('claude', claudeHome, f.file, f.st);
  try {
    for (const p of fs.readdirSync(PROVIDERS.claude.SESSIONS_ROOT)) {
      for (const f of walk(path.join(PROVIDERS.claude.SESSIONS_ROOT, p, 'memory'))) add('claude', claudeHome, f.file, f.st);
    }
  } catch { /* no projects yet */ }
  const grokHome = PROVIDERS.grok.HOME_DIR;
  for (const f of walk(path.join(grokHome, 'memory-v2'))) if (!f.file.endsWith('.lock')) add('grok', grokHome, f.file, f.st);
  return out;
}

const sameFile = (st, dest) => {
  try { const d = fs.statSync(dest); return d.size === st.size && Math.abs(d.mtimeMs - st.mtimeMs) < 2000; } catch { return false; }
};

// Written under a temporary name and renamed, so OneDrive never uploads half a file.
function copyInto(src, st, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.ccnav-tmp`;
  fs.copyFileSync(src, tmp);
  fs.utimesSync(tmp, st.atime, st.mtime);
  fs.renameSync(tmp, dest);
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.ccnav-tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
}

const clip = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const toPosix = p => p.split(path.sep).join('/');

// What a session looks like in the index: enough to list it, and where its files are in the backup.
function indexEntry(s, rawRel) {
  return {
    agent: s.agent, id: s.id, cwd: s.cwd, branch: s.branch || '', title: clip(s.title, 200),
    firstPrompt: clip(s.firstPrompt, 300), lastText: clip(s.lastText, 300), lastLabel: s.lastLabel,
    created: s.created, lastUsed: s.lastUsed, size: s.size, model: s.model || '', context: s.context || null,
    origin: s.origin, version: s.version || '', cost: s.cost ?? null, file: toPosix(rawRel),
  };
}

// The plan for this machine: which files go where, and which of them changed since the last sync.
// `--dry-run` prints this without writing anything.
export function planSync(sessions, settings) {
  const { folder, machine, exclude } = settings;
  const base = path.join(folder, 'machines', machine);
  const kept = sessions.filter(s => !excluded(s, exclude));
  const copies = [];
  const entries = [];
  for (const s of kept) {
    const rawRoot = path.join(base, 'raw', s.agent);
    for (const { file, st } of sessionFiles(s)) {
      copies.push({ file, st, dest: path.join(rawRoot, path.relative(s.root, file)) });
    }
    entries.push(indexEntry(s, path.relative(base, path.join(rawRoot, path.relative(s.root, s.file)))));
  }
  for (const m of memoryFiles()) copies.push({ file: m.file, st: m.st, dest: path.join(base, 'memory', m.agent, m.rel) });
  const changed = copies.filter(c => !sameFile(c.st, c.dest));
  return {
    folder, machine, base, entries, copies, changed,
    excluded: sessions.length - kept.length,
    bytes: copies.reduce((n, c) => n + c.st.size, 0),
    changedBytes: changed.reduce((n, c) => n + c.st.size, 0),
    longest: copies.reduce((a, c) => (c.dest.length > a.length ? c.dest : a), ''),
  };
}

// Copies what changed, then writes the index last, so the index never points at files not there yet.
// A file another program holds locked is counted and left for the next sync.
export function runSync(plan, { onProgress = () => {}, now = new Date() } = {}) {
  let copied = 0, bytes = 0;
  const failed = [];
  plan.changed.forEach((c, i) => {
    onProgress(i + 1, plan.changed.length);
    try { copyInto(c.file, c.st, c.dest); copied++; bytes += c.st.size; }
    catch (error) { failed.push({ file: c.file, error: error.code || error.message }); }
  });
  writeJson(path.join(plan.folder, 'machines', `${plan.machine}.json`), {
    version: INDEX_VERSION, machine: plan.machine, platform: process.platform, syncedAt: now.toISOString(),
    sessions: plan.entries,
  });
  return { copied, bytes, failed };
}

// Every machine's index in the sync folder. A file that cannot be read (offline, still downloading,
// half-synced) is reported and skipped rather than holding up the picker.
export function readMachines(folder) {
  const dir = folder && path.join(folder, 'machines');
  const machines = [], errors = [];
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json')); } catch { return { machines, errors }; }
  for (const n of names) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (data?.version === INDEX_VERSION && Array.isArray(data.sessions)) machines.push(data);
    } catch (error) { errors.push({ file: n, error: error.message }); }
  }
  return { machines, errors };
}

// Other machines' sessions, shaped like local ones so the picker can list them. `remote` names the
// machine; their files are the backed-up copies, which are only read on request.
export function remoteSessions(settings, machines = readMachines(settings.folder).machines) {
  const out = [];
  for (const m of machines) {
    if (m.machine === settings.machine) continue;
    const base = path.join(settings.folder, 'machines', m.machine);
    for (const e of m.sessions) {
      const root = path.join(base, 'raw', e.agent);
      out.push({
        ...e, remote: m.machine, file: path.join(base, ...String(e.file).split('/')), extraPaths: [], root, archiveRoot: root,
        cwdExists: fs.existsSync(e.cwd), created: new Date(e.created), lastUsed: new Date(e.lastUsed),
        cost: e.cost ?? undefined, scratch: false, fingerprint: '',
      });
    }
  }
  return out;
}
