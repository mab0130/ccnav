#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS, PROVIDERS, agentInstalled, ago, ensureProvider, humanSize, listSessions, providerOf, shortPath } from '../src/sessions.mjs';
import { askUser, ensureAgent, installShellFunction, launchAgent, reportCwd } from '../src/actions.mjs';
import { CACHE_FILE, attachUsage, contextLabel, loadUsageCache, money, parseSince, refreshUsage, saveUsageCache, summaryLines } from '../src/usage.mjs';

const args = process.argv.slice(2);

// Only as the first argument, so `-v` meant for the agent still reaches it.
if (args[0] === '--version' || args[0] === '-v') {
  console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  process.exit(0);
}

if (args.includes('-h') || args.includes('--help')) {
  console.log(`ccnav - coding agent session navigator: pick a Claude Code, Codex or
Grok session and resume it in its own directory

usage:
  ccnav                  open the session picker
  ccnav --claude         only Claude Code sessions
  ccnav --codex          only Codex sessions
  ccnav --grok           only Grok sessions
  ccnav --list           print sessions as a table and exit
  ccnav --json           print sessions as JSON and exit
  ccnav here             skip the picker: start a NEW session in the current
                         directory, running unattended with no permission prompts
                         (ccnav here --claude / --codex / --grok picks the agent)
  ccnav new [name]       start a NEW project: make <projects folder>/<name>, git init
                         it, and start an agent there unattended, as ccnav here does.
                         Asks for the projects folder the first time and saves it;
      --projects-dir <path>  changes it (on its own, just saves it)
  ccnav refresh          read every changed transcript in full and update token and
                         cost totals, then print them (--all rereads everything)
  ccnav cost             print the totals from the last refresh without reading
                         any transcripts
      --since 7d         (refresh or cost) only usage from the last 7 days, or
      --since 2026-11-01 on or after a date; days are local calendar days
      --daily            (refresh or cost) add a cost-per-day table
  ccnav sync             back up this machine's sessions to the sync folder (your
                         personal OneDrive by default) and index them, so every
                         machine's picker shows them; only runs when you ask
      --dry-run          show what would be copied, and where, without copying
      --folder <path>    use (and save) another sync folder
      --exclude <text>   never sync sessions whose folder contains <text> (saved)
  ccnav agents           show which agents are installed, and offer to install each
                         missing one (npm for Claude Code and Codex, xAI's script
                         for Grok); asks before running anything
  ccnav --install-shell  add a shell function (PowerShell, zsh, bash or fish) so
                         your shell is left in the session's directory afterwards
  ccnav --version        print the installed version (also -v)

Any other arguments are passed to the agent (e.g. ccnav --model opus).`);
  process.exit(0);
}

// `ccnav here` and `ccnav new` never touch the session list: they start a new session in `dir`.
async function chooseAgent(dir, command) {
  if (!process.stdin.isTTY) {
    console.error(`${command} needs an interactive terminal, or name the agent: ${command} --claude`);
    process.exit(1);
  }
  console.log(`\nNew session in ${dir}\n`);
  AGENTS.forEach((a, i) => {
    const p = PROVIDERS[a];
    console.log(`  ${i + 1}) ${p.glyph} ${a.padEnd(7)} ${a} ${p.AUTO_ARGS.join(' ')}`);
  });
  const answer = await askUser(`\nWhich agent? [1] `);
  // EOF is not a choice: never start an unattended agent nobody actually asked for.
  if (answer === null) { console.error('\nNo answer given, nothing started.'); process.exit(1); }
  if (!answer) return AGENTS[0];
  const byNumber = AGENTS[Number(answer) - 1];
  if (byNumber) return byNumber;
  const byName = AGENTS.find(a => a.startsWith(answer.toLowerCase()));
  if (byName) return byName;
  console.error(`Not an agent: ${answer}`);
  process.exit(1);
}

if (args[0] === 'here') {
  const rest = args.slice(1);
  const named = AGENTS.find(a => rest.includes(`--${a}`));
  const extra = rest.filter(a => a !== '--' && !AGENTS.some(x => a === `--${x}`));
  const provider = PROVIDERS[named || await chooseAgent(process.cwd(), 'ccnav here')];
  if (!await ensureProvider(provider)) process.exit(127);
  const argv = [...provider.AUTO_ARGS, ...extra];
  console.log(`\n\u2192 ${process.cwd()}\n\u2192 ${provider.command} ${argv.join(' ')}\n`);
  process.exit(await launchAgent(provider.command, process.cwd(), argv));
}

// `ccnav new [name]`: a new folder in the saved projects folder, git init, then `here` in it.
// Everything that can stop it is asked or checked before the folder is made, so a "no" leaves nothing behind.
// From the picker (`N`), the arguments are the agent's passthrough, so none of them is taken as the name.
async function newProject(rest, { nameFromArgs = true } = {}) {
  const { CONFIG_FILE, DEFAULT_PROJECTS_DIR, expandDir, gitInit, loadConfig, projectNameProblem, saveConfig } = await import('../src/project.mjs');
  const fail = message => { console.error(message); process.exit(1); };
  const d = rest.indexOf('--projects-dir');
  if (d >= 0 && !rest[d + 1]) fail('--projects-dir needs a folder, e.g. ccnav new --projects-dir ~/Apps');
  const named = AGENTS.find(a => rest.includes(`--${a}`));
  const others = rest.filter((a, i) => (d < 0 || (i !== d && i !== d + 1)) && a !== '--' && !AGENTS.some(x => a === `--${x}`));
  // The first bare word is the name; anything else goes to the agent, as with `here`.
  const nameArg = nameFromArgs && others[0] && !others[0].startsWith('-') ? others[0] : null;
  const extra = nameArg ? others.slice(1) : others;
  const tty = process.stdin.isTTY;
  let config;
  try { config = loadConfig(); } catch (error) { fail(error.message); }

  let projectsDir = config.projectsDir;
  if (d >= 0) {
    projectsDir = expandDir(rest[d + 1]);
    saveConfig({ projectsDir });
    console.log(`Projects folder: ${projectsDir} (saved to ${CONFIG_FILE})`);
  } else if (!projectsDir) {
    if (!tty) fail('ccnav new needs a projects folder the first time: ccnav new <name> --projects-dir <path>');
    const answer = await askUser(`\nWhich folder should ccnav new create projects in? [${shortPath(DEFAULT_PROJECTS_DIR)}] `, { keepCase: true });
    if (answer === null) fail('\nNo answer given, nothing created.');
    projectsDir = answer ? expandDir(answer) : DEFAULT_PROJECTS_DIR;
    saveConfig({ projectsDir });
    console.log(`Saved to ${CONFIG_FILE}; ccnav new --projects-dir <path> changes it.`);
  }

  let name = nameArg;
  if (!name) {
    // `ccnav new --projects-dir X` on its own only changes the setting.
    if (d >= 0) process.exit(0);
    if (!tty) fail('ccnav new needs a project name: ccnav new <name>');
    name = await askUser(`\nNew project in ${shortPath(projectsDir)}, name: `, { keepCase: true });
    if (!name) fail('\nNo name given, nothing created.');
  }
  const problem = projectNameProblem(name);
  if (problem) fail(problem);
  const dir = path.join(projectsDir, name);
  if (fs.existsSync(dir)) fail(`${dir} already exists, and ccnav new only starts new projects. To work in it: cd there and run ccnav here`);

  const provider = PROVIDERS[named || await chooseAgent(dir, 'ccnav new')];
  if (!await ensureProvider(provider)) process.exit(127);

  try {
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(dir); // not recursive: if it appeared in the meantime, stop rather than share it
  } catch (error) {
    fail(error.code === 'EEXIST' ? `${dir} already exists, nothing started` : `could not create ${dir}: ${error.message}`);
  }
  const gitProblem = gitInit(dir);
  console.log(`\nCreated ${dir}${gitProblem ? `; git init skipped: ${gitProblem}` : ' (git repository)'}`);
  reportCwd(dir);
  const argv = [...provider.AUTO_ARGS, ...extra];
  console.log(`\u2192 ${provider.command} ${argv.join(' ')}\n`);
  process.exit(await launchAgent(provider.command, dir, argv));
}

if (args[0] === 'new') await newProject(args.slice(1));

// `--since 7d` / `--since 2026-11-01` and `--daily`, shared by refresh and cost.
function reportOptions() {
  const i = args.indexOf('--since');
  const raw = i >= 0 ? args[i + 1] : null;
  const since = i >= 0 ? parseSince(raw) : null;
  if (i >= 0 && !since) {
    console.error(`--since needs a number of days or a date, e.g. --since 7d or --since 2026-11-01 (got ${raw ?? 'nothing'})`);
    process.exit(1);
  }
  return { shortPath, since, daily: args.includes('--daily') };
}

// Cost is the one thing that needs whole transcripts, so it is only ever read here, on request.
if (args[0] === 'refresh') {
  const report = reportOptions();
  const started = Date.now();
  const sessions = listSessions();
  const tty = process.stderr.isTTY;
  const { cache, scanned, reused, failed } = await refreshUsage(sessions, {
    all: args.includes('--all'),
    providers: PROVIDERS,
    onProgress: (i, n) => { if (tty && (i % 5 === 0 || i === n)) process.stderr.write(`\rreading transcripts ${i}/${n}`); },
  });
  if (tty) process.stderr.write('\r\x1b[K');
  saveUsageCache(cache);
  console.log(`Read ${scanned} changed session${scanned === 1 ? '' : 's'}, ${reused} unchanged, `
    + (failed ? `${failed} unreadable (kept their previous totals), ` : '')
    + `in ${((Date.now() - started) / 1000).toFixed(1)}s. Saved to ${CACHE_FILE}\n`);
  console.log(summaryLines(cache, report).join('\n'));
  process.exit(0);
}

if (args[0] === 'cost') {
  const report = reportOptions();
  const cache = loadUsageCache();
  if (!cache.refreshedAt) { console.log('No usage recorded yet. Run: ccnav refresh'); process.exit(0); }
  const sessions = listSessions();
  attachUsage(sessions, cache);
  const changed = sessions.filter(s => s.cost == null || s.costStale).length;
  console.log(`From the refresh ${ago(new Date(cache.refreshedAt))}`
    + (changed ? `; ${changed} session${changed === 1 ? ' has' : 's have'} changed since (ccnav refresh to update)` : '') + '\n');
  console.log(summaryLines(cache, report).join('\n'));
  process.exit(0);
}

// `ccnav sync`: a one-way copy of this machine's sessions and memory files into the sync folder.
if (args[0] === 'sync') {
  const { expandDir, loadConfig, saveConfig, CONFIG_FILE } = await import('../src/project.mjs');
  const { ONEDRIVE_PATH_LIMIT, planSync, runSync, syncSettings } = await import('../src/sync.mjs');
  const fail = message => { console.error(message); process.exit(1); };
  let config;
  try { config = loadConfig(); } catch (error) { fail(error.message); }
  const valueOf = flag => {
    const i = args.indexOf(flag);
    if (i < 0) return null;
    if (!args[i + 1]) fail(`${flag} needs a value`);
    return args[i + 1];
  };
  const folderArg = valueOf('--folder');
  const excludeArg = valueOf('--exclude');
  if (folderArg) config = saveConfig({ syncFolder: expandDir(folderArg) });
  if (excludeArg) config = saveConfig({ syncExclude: [...new Set([...(config.syncExclude || []), excludeArg])] });
  const settings = syncSettings(config);
  if (!settings.folder) fail('No personal OneDrive found on this machine. Choose a folder: ccnav sync --folder <path>');
  const dry = args.includes('--dry-run');

  const sessions = listSessions();
  attachUsage(sessions);
  const plan = planSync(sessions, settings);
  const mb = n => `${(n / 1024 ** 2).toFixed(1)} MB`;
  console.log(`Sync folder:  ${settings.folder}`);
  console.log(`This machine: ${settings.machine}`);
  if (settings.exclude.length) console.log(`Excluding sessions in folders containing: ${settings.exclude.join(', ')}`);
  console.log(`\n${plan.entries.length} sessions${plan.excluded ? ` (${plan.excluded} excluded)` : ''}, ${plan.copies.length} files, ${mb(plan.bytes)}. `
    + (plan.changed.length ? `${plan.changed.length} new or changed (${mb(plan.changedBytes)}) to copy.` : 'Nothing changed since the last sync.'));
  console.log(`Longest path in the backup: ${plan.longest.length} characters`
    + (plan.longest.length > ONEDRIVE_PATH_LIMIT ? `, over OneDrive's ${ONEDRIVE_PATH_LIMIT}, so this file will not upload: ${plan.longest}` : ''));
  if (dry) {
    const byFolder = new Map();
    for (const e of plan.entries) {
      const k = e.cwd.split(/[\\/]/).slice(0, 4).join(path.sep);
      byFolder.set(k, (byFolder.get(k) || 0) + 1);
    }
    console.log('\nSessions by folder:');
    for (const [k, n] of [...byFolder].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${shortPath(k)}`);
    console.log('\nDry run: nothing was copied. Run ccnav sync to copy.');
    process.exit(0);
  }
  // Remember where this machine syncs to, and under what name, so later syncs and a renamed computer stay put.
  if (!config.machineName || (!config.syncFolder && !process.env.CCNAV_SYNC_DIR)) {
    saveConfig({ machineName: settings.machine, ...(process.env.CCNAV_SYNC_DIR ? {} : { syncFolder: settings.folder }) });
  }
  fs.mkdirSync(settings.folder, { recursive: true });
  const tty = process.stderr.isTTY;
  const r = runSync(plan, { onProgress: (i, n) => { if (tty && (i % 20 === 0 || i === n)) process.stderr.write(`\rcopying ${i}/${n}`); } });
  if (tty) process.stderr.write('\r\x1b[K');
  console.log(`\nCopied ${r.copied} file${r.copied === 1 ? '' : 's'} (${mb(r.bytes)}) and wrote the index.`
    + (r.failed.length ? ` ${r.failed.length} could not be read (in use?) and will be tried next time.` : ''));
  console.log(`OneDrive uploads it in the background. Settings are in ${CONFIG_FILE}`);
  process.exit(r.failed.length ? 2 : 0);
}

// `ccnav agents`: which agents are installed, and an offer to install each missing one. Runs only when asked.
if (args[0] === 'agents') {
  const { probeAgent, installCommand, hasCommand } = await import('../src/platform.mjs');
  const { AGENT_NAMES } = await import('../src/handoff.mjs');
  const missing = AGENTS.filter(a => !agentInstalled(PROVIDERS[a]));
  const found = await Promise.all(AGENTS.map(a => (missing.includes(a) ? null : probeAgent(PROVIDERS[a].command))));
  console.log('Agents on this machine:\n');
  AGENTS.forEach((a, i) => {
    const p = PROVIDERS[a];
    const name = `${p.glyph} ${(AGENT_NAMES[a] || a).padEnd(12)}`;
    if (missing.includes(a)) {
      // Grok only counts from its own folder; say so when some other `grok` is on PATH.
      const other = p.isInstalled && hasCommand(a) ? `  (a different "${a}" command is on PATH; it is not this one)` : '';
      console.log(`  ${name} not installed${other}`);
    } else console.log(`  ${name} ${(found[i]?.version || 'installed').padEnd(36)} ${found[i]?.path ? shortPath(found[i].path) : ''}`);
  });
  if (!missing.length) { console.log('\nAll agents are installed.'); process.exit(0); }
  if (!process.stdin.isTTY) {
    console.log('\nTo install the missing ones:');
    for (const a of missing) console.log(`  ${installCommand(a)?.label || `install ${a} yourself`}`);
    process.exit(1);
  }
  let left = 0;
  for (const a of missing) if (!await ensureProvider(PROVIDERS[a])) left++;
  process.exit(left ? 1 : 0);
}

if (args.includes('--install-shell')) {
  const { shell, file, reload } = installShellFunction();
  console.log(`ccnav ${shell} function written to ${file}\nto use it now: ${reload}`);
  process.exit(0);
}

// PowerShell swallows a bare `--`, so anything ccnav doesn't recognise goes to the agent.
const OWN_FLAGS = new Set(['--list', '--json', '--install-shell', ...AGENTS.map(a => `--${a}`), '-h', '--help', '--']);
const passthrough = args.filter(a => !OWN_FLAGS.has(a));
const agents = AGENTS.filter(a => args.includes(`--${a}`));
const sessions = listSessions(agents.length ? { agents } : {});
const usageCache = attachUsage(sessions);
// Other machines' sessions, from the indexes `ccnav sync` wrote there. Reading them never syncs anything.
{
  const { loadConfig } = await import('../src/project.mjs');
  const { remoteSessions, syncSettings } = await import('../src/sync.mjs');
  let config = {};
  try { config = loadConfig(); } catch { /* reported by the commands that use it */ }
  const settings = syncSettings(config);
  if (settings.folder) sessions.push(...remoteSessions(settings).filter(s => !agents.length || agents.includes(s.agent)));
}

if (args.includes('--json')) {
  console.log(JSON.stringify(sessions, null, 2));
  process.exit(0);
}

if (args.includes('--list')) {
  for (const s of sessions) {
    console.log([s.agent.padEnd(6), ago(s.lastUsed).padEnd(9), ago(s.created).padEnd(9), humanSize(s.size).padStart(6),
      contextLabel(s.context).padStart(9), (money(s.cost) + (s.costStale ? '+' : '')).padStart(9),
      shortPath(s.cwd).padEnd(40), (s.title || s.firstPrompt).replace(/\s+/g, ' ').slice(0, 60),
      s.remote ? `on ${s.remote}` : ''].join('  ').trimEnd());
  }
  process.exit(0);
}

if (!process.stdin.isTTY) {
  console.error('ccnav needs an interactive terminal (use --list or --json otherwise)');
  process.exit(1);
}

// Ink and React take most of a second to load, so only the picker pays for them.
const [{ default: React }, { render }, { App }] = await Promise.all([import('react'), import('ink'), import('../src/app.mjs')]);
let choice = null;
const app = render(React.createElement(App, { sessions, passthrough, usageCache, onChoose: c => { choice = c; } }));
await app.waitUntilExit();

if (!choice) process.exit(0);
const { action, session } = choice;

if (action === 'new-project') await newProject(passthrough, { nameFromArgs: false });

// Switching agent: the conversation goes to a handoff file and a new session in the other agent reads it.
if (action === 'switch') {
  const { AGENT_NAMES, handoffMarkdown, handoffPrompt, writeHandoff } = await import('../src/handoff.mjs');
  const target = PROVIDERS[choice.target || AGENTS.find(a => a !== session.agent)];
  if (!await ensureProvider(target)) process.exit(127);
  console.log(`\nReading the ${AGENT_NAMES[session.agent]} transcript (${humanSize(session.size)})...`);
  let entries;
  try { entries = await providerOf(session).readConversation(session); }
  catch (error) { console.error(`could not read ${session.file}: ${error.message}`); process.exit(1); }
  if (!entries.some(e => e.role === 'user')) { console.error('Nothing to hand over: the session has no prompts in it.'); process.exit(1); }
  const file = writeHandoff(session, handoffMarkdown(session, entries));
  // The prompt goes first, so an option in passthrough that takes several values cannot swallow it.
  const argv = [handoffPrompt(session, file), ...target.launchArgs('new', session, passthrough)];
  reportCwd(session.cwd);
  console.log(`Handoff written to ${file}\n\n→ ${session.cwd}\n→ ${target.command} ${argv.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}\n`);
  process.exit(await launchAgent(target.command, session.cwd, argv));
}

const provider = providerOf(session);
const agentArgs = provider.launchArgs(action, session, passthrough);

// The agent may not be installed yet; offer to install it rather than just failing.
if (!await ensureProvider(provider)) process.exit(127);

reportCwd(session.cwd);
console.log(`\n→ ${session.cwd}\n→ ${provider.command} ${agentArgs.join(' ')}\n`);
process.exit(await launchAgent(provider.command, session.cwd, agentArgs));
