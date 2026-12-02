// Runs on every platform against a throwaway CLAUDE_CONFIG_DIR; never touches real sessions.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccnav-test-"));
const config = path.join(root, 'config');
const codexHome = path.join(root, 'codex');
const workDir = path.join(root, 'work');
const projectDir = path.join(config, 'projects', 'proj');
process.env.CLAUDE_CONFIG_DIR = config;
process.env.CODEX_HOME = codexHome;
process.env.GROK_HOME = path.join(root, 'grok');
// Never the real OneDrive: sync tests, and every ccnav the tests start, use this folder.
process.env.CCNAV_SYNC_DIR = path.join(root, 'sync');
process.env.CCNAV_HOME = path.join(root, 'ccnav');

const { listSessions } = await import('../src/sessions.mjs');
const { ARCHIVE_ROOT: CLAUDE_ARCHIVE } = await import('../src/providers/claude.mjs');
const { ARCHIVE_ROOT: CODEX_ARCHIVE } = await import('../src/providers/codex.mjs');
const { archiveSession, searchTranscript } = await import('../src/actions.mjs');
const { App } = await import('../src/app.mjs');

// The subagent's request is a day later, so cx01's usage spans two days.
const CODEX_TIMES = { r1: '2026-09-19T21:05:00Z', r9: '2026-09-20T15:00:00Z' };

const SESSIONS = [
  ['aaaa', '2026-01-01T00:00:00Z', 'zebra'],
  ['bbbb', '2026-06-01T00:00:00Z', 'pineapple'],
  ['cccc', new Date(Date.now() - 86400e3).toISOString(), 'mango'],
];

const turn = (id, model, usage, extra = {}) =>
  ({ type: 'assistant', timestamp: new Date().toISOString(), ...extra, message: { id, model, content: [{ type: 'text', text: 'ok' }], usage } });
const write1h = n => ({ cache_creation_input_tokens: n, cache_creation: { ephemeral_1h_input_tokens: n, ephemeral_5m_input_tokens: 0 } });
// m1 appears twice and the later copy has the final output count; m2 is the last request.
const CCCC_TURNS = [
  turn('m1', 'claude-opus-5-5', { input_tokens: 10, ...write1h(1000), output_tokens: 5 }),
  turn('m1', 'claude-opus-5-5', { input_tokens: 10, ...write1h(1000), output_tokens: 50 }),
  turn('m2', 'claude-opus-5-5', { input_tokens: 2, cache_read_input_tokens: 1000, ...write1h(200), output_tokens: 100,
    server_tool_use: { web_search_requests: 2 } }),
];

// One Codex rollout (plus a subagent one that must stay hidden) and its index entry.
function writeCodexFixture() {
  const day = path.join(codexHome, 'sessions', '2026', '09', '19');
  fs.mkdirSync(day, { recursive: true });
  const meta = (id, source) => ({
    timestamp: '2026-09-19T21:02:21.449Z', type: 'session_meta',
    payload: { session_id: id, timestamp: '2026-09-19T21:02:00.894Z', cwd: workDir, originator: 'codex-tui', cli_version: '0.154.0', source },
  });
  const prompt = '<recommended_plugins>noise</recommended_plugins>\nreview the firewall rules';
  const user = { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } };
  const done = { type: 'event_msg', timestamp: '2026-09-19T21:11:19.877Z', payload: { type: 'task_complete', last_agent_message: 'the mango rule was wrong' } };
  const turnContext = { type: 'turn_context', payload: { model: 'gpt-6.1-sol' } };
  const usage = (response_id, input_tokens, cached_input_tokens, output_tokens, timestamp = CODEX_TIMES[response_id]) =>
    ({ timestamp, type: 'token_usage_record', payload: { response_id, usage: { input_tokens, cached_input_tokens, cache_write_input_tokens: 0, output_tokens } } });
  const count = { type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 20 },
    last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 20 }, model_context_window: 475000 } } };
  const write = (file, records, mtime) => {
    fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    if (mtime) fs.utimesSync(file, mtime, mtime);
  };
  const when = new Date('2026-09-19T21:11:20Z') / 1000;
  // r1 is recorded twice and must count once.
  write(path.join(day, 'rollout-2026-09-19T17-02-00-cx01.jsonl'),
    [meta('cx01', 'cli'), user, turnContext, usage('r1', 1000, 800, 20), usage('r1', 1000, 800, 20), count, done], when);
  // The subagent's tokens bill to cx01; a 300K prompt is past gpt-6.1-sol's long-context threshold.
  write(path.join(day, 'rollout-2026-09-19T17-30-00-cx02.jsonl'),
    [meta('cx02', { subagent: { thread_spawn: { parent_thread_id: 'cx01', depth: 1 } } }), user, turnContext, usage('r9', 300000, 0, 10)], when);
  write(path.join(codexHome, 'session_index.jsonl'),
    [{ id: 'cx01', thread_name: 'Firewall review', updated_at: '2026-09-19T21:11:20Z' }]);
}

before(() => {
  writeCodexFixture();
  fs.mkdirSync(path.join(projectDir, 'aaaa'), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'aaaa', 'agent-side.jsonl'), '{}\n');
  // A subagent of cccc on Haiku 5.5 with a 150K prompt, past its 100K long-prompt threshold.
  fs.mkdirSync(path.join(projectDir, 'cccc', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'cccc', 'subagents', 'agent-a.jsonl'),
    JSON.stringify(turn('s1', 'claude-haiku-5-5', { input_tokens: 150000, output_tokens: 10 }, { isSidechain: true })) + '\n');
  for (const [id, ts, word] of SESSIONS) {
    const file = path.join(projectDir, `${id}.jsonl`);
    const lines = [
      { type: 'user', isMeta: true, message: { role: 'user', content: '<system-reminder>ignore me</system-reminder>' }, cwd: workDir, timestamp: ts },
      { type: 'user', message: { role: 'user', content: `hello ${id}` }, cwd: workDir, timestamp: ts, gitBranch: 'main' },
      { type: 'assistant', message: { content: [{ type: 'text', text: `the secret is ${word}` }] }, timestamp: ts },
      ...(id === 'cccc' ? CCCC_TURNS : []),
      { type: 'ai-title', aiTitle: `Session ${id}` },
    ];
    fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    const t = new Date(ts) / 1000;
    fs.utimesSync(file, t, t);
  }
});

const wait = (ms = 80) => new Promise(r => setTimeout(r, ms));

test('lists both agents, newest first, skipping sidechains and codex subagents', () => {
  const s = listSessions();
  assert.deepEqual(s.map(x => x.id), ['cccc', 'cx01', 'bbbb', 'aaaa']);
  assert.deepEqual(s.map(x => x.agent), ['claude', 'codex', 'claude', 'claude']);
  assert.equal(s[0].title, 'Session cccc');
  assert.equal(s[0].firstPrompt, 'hello cccc');
  assert.equal(s[0].cwd, workDir);
  assert.equal(s[0].branch, 'main');
});

test('reads codex metadata: title from the index, prompt without the injected block', () => {
  const [cx] = listSessions({ agents: ['codex'] });
  assert.equal(cx.title, 'Firewall review');
  assert.equal(cx.firstPrompt, 'review the firewall rules');
  assert.equal(cx.lastText, 'the mango rule was wrong');
  assert.equal(cx.cwd, workDir);
  assert.equal(cx.version, '0.154.0');
});

test('launch arguments differ per agent', async () => {
  const claude = await import('../src/providers/claude.mjs');
  const codex = await import('../src/providers/codex.mjs');
  const s = { id: 'x' };
  assert.deepEqual(claude.launchArgs('resume', s, ['--model', 'opus']), ['--resume', 'x', '--model', 'opus']);
  assert.deepEqual(claude.launchArgs('fork', s), ['--resume', 'x', '--fork-session']);
  assert.deepEqual(codex.launchArgs('resume', s), ['resume', 'x']);
  assert.deepEqual(codex.launchArgs('fork', s), ['fork', 'x']);
  assert.deepEqual(codex.launchArgs('new', s, ['-m', 'gpt']), ['-m', 'gpt']);
});

test('full-text search returns the matching string, not raw JSON', async () => {
  const [bbbb] = listSessions().filter(s => s.id === 'bbbb');
  assert.match(await searchTranscript(bbbb, 'PINEAPPLE'), /^the secret is pineapple$/);
  assert.equal(await searchTranscript(bbbb, 'zebra'), null);
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(await searchTranscript(bbbb, 'pineapple', cancelled.signal), null);
});

test('head/tail reads include the final record for overlapping and separate slices', async () => {
  const { readEnds } = await import('../src/jsonl.mjs');
  const filler = JSON.stringify({ type: 'filler', text: 'x'.repeat(1000) }) + '\n';
  for (const count of [300, 600]) {
    const file = path.join(root, `tail-${count}.jsonl`);
    fs.writeFileSync(file, filler.repeat(count) + JSON.stringify({ type: 'ai-title', aiTitle: `Last ${count}` }) + '\n');
    const { head, tail } = readEnds(file);
    assert.ok(head.length > 0);
    assert.equal(tail.at(-1).aiTitle, `Last ${count}`);
  }
});

test('unreadable session files are reported while other sessions remain visible', () => {
  const bad = path.join(projectDir, 'unreadable.jsonl');
  const corrupt = path.join(projectDir, 'corrupt.jsonl');
  fs.mkdirSync(bad);
  fs.writeFileSync(corrupt, '{invalid json}\n');
  try {
    const errors = [];
    const sessions = listSessions({ agents: ['claude'], onError: (agent, file, error) => errors.push({ agent, file, error }) });
    assert.equal(sessions.length, 3);
    assert.deepEqual(errors.map(e => e.file).sort(), [bad, corrupt].sort());
    assert.ok(errors.every(e => e.agent === 'claude'));
  } finally {
    fs.unlinkSync(corrupt);
    fs.rmdirSync(bad);
  }
});

test('Windows launch preserves special arguments or rejects them safely',
  { skip: process.platform !== 'win32' && 'requires PowerShell' }, async () => {
  const { launchAgent } = await import('../src/platform.mjs');
  const bin = path.join(root, 'shim-bin');
  const captured = path.join(root, 'captured-args.json');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'capture.mjs'),
    "import fs from 'node:fs'; fs.writeFileSync(process.env.CCNAV_CAPTURE, JSON.stringify(process.argv.slice(2)));\n");
  fs.writeFileSync(path.join(bin, 'capture.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0capture.mjs" %*\r\n`);
  fs.writeFileSync(path.join(bin, 'capture.ps1'), `& "${process.execPath}" "$PSScriptRoot/capture.mjs" @args\nexit $LASTEXITCODE\n`);
  const saved = { path: process.env.PATH, capture: process.env.CCNAV_CAPTURE };
  process.env.PATH = `${bin}${path.delimiter}${saved.path}`;
  process.env.CCNAV_CAPTURE = captured;
  try {
    const args = ['space value', 'a&b', 'x|y', 'quote"inside', '100%', 'caret^', 'a^&b', '%COMSPEC%', '!PATH!', 'a"b&c', 'semi;colon', '$([int]42)', 'line1\r\nline2'];
    assert.equal(await launchAgent('capture', root, args), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(captured, 'utf8')), args);
    assert.equal(await launchAgent(process.execPath, root, ['-e', 'process.exit(7)']), 7);
    const { spawnSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const helper = fileURLToPath(new URL('../src/windows-tab.mjs', import.meta.url));
    const spec = Buffer.from(JSON.stringify({ cmd: 'capture', cwd: root, args })).toString('base64');
    const tab = spawnSync(process.execPath, [helper, spec], { encoding: 'utf8' });
    assert.equal(tab.status, 0, tab.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(captured, 'utf8')), args);
    process.env.PATH = [path.join(process.env.SystemRoot, 'System32'),
      path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0'), bin].join(path.delimiter);
    const legacyArgs = ['space value', '--model', 'opus', 'C:\\Some Folder\\file.txt'];
    assert.equal(await launchAgent('capture', root, legacyArgs), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(captured, 'utf8')), legacyArgs);
    assert.equal(await launchAgent(process.execPath, root, ['-e', 'process.exit(7)']), 7);
    const originalError = console.error;
    const errors = [];
    console.error = message => errors.push(message);
    try { assert.equal(await launchAgent('capture', root, args), 127); }
    finally { console.error = originalError; }
    assert.match(errors.join(' '), /cannot safely pass these arguments/);
  } finally {
    process.env.PATH = saved.path;
    if (saved.capture === undefined) delete process.env.CCNAV_CAPTURE;
    else process.env.CCNAV_CAPTURE = saved.capture;
  }
});

test('picker groups both agents under one directory header with their glyphs', async () => {
  const t = render(React.createElement(App, { sessions: listSessions(), onChoose: () => {} }));
  await wait();
  const frame = t.lastFrame();
  assert.ok(frame.includes(`▾ ${workDir}`), frame);
  assert.ok(frame.includes('◆ Session cccc'), frame);
  assert.ok(frame.includes('● Firewall review'), frame);
  assert.ok(/3 claude/.test(frame) && /1 codex/.test(frame), frame);
  t.unmount();
});

test('picker applies an asynchronous full-transcript filter', async () => {
  const t = render(React.createElement(App, { sessions: listSessions(), onChoose: () => {} }));
  await wait();
  t.stdin.write('/'); await wait();
  t.stdin.write('\t'); await wait();
  t.stdin.write('pineapple'); await wait();
  t.stdin.write('\r');
  for (let i = 0; i < 30 && !t.lastFrame().includes('1 transcripts match'); i++) await wait(20);
  const frame = t.lastFrame();
  assert.match(frame, /1 transcripts match/);
  assert.match(frame, /Session bbbb/);
  assert.doesNotMatch(frame, /Session cccc/);
  t.unmount();
});

test('Enter hands the selected session to onChoose', async () => {
  let chosen;
  const t = render(React.createElement(App, { sessions: listSessions(), onChoose: c => { chosen = c; } }));
  await wait();
  t.stdin.write('j'); await wait();
  t.stdin.write('\r'); await wait();
  assert.equal(chosen.action, 'resume');
  assert.equal(chosen.session.id, 'cx01');
  assert.equal(chosen.session.agent, 'codex');
  t.unmount();
});

test('N asks for a new project, n and w still act on the selected session', async () => {
  for (const [key, action] of [['N', 'new-project'], ['n', 'new'], ['w', 'switch']]) {
    let chosen;
    // Grok not installed: `w` has one other agent to go to, so it goes straight there.
    const t = render(React.createElement(App, { sessions: listSessions(), isInstalled: a => a !== 'grok', onChoose: c => { chosen = c; } }));
    await wait();
    t.stdin.write(key); await wait();
    assert.equal(chosen?.action, action, key);
    assert.equal(Boolean(chosen.session), action !== 'new-project', key);
    if (key === 'w') assert.ok(chosen.target && chosen.target !== chosen.session.agent && chosen.target !== 'grok');
    t.unmount();
  }
});

test('w asks which agent to switch to when more than one other is installed', async () => {
  for (const [answer, pick] of [['2', 1], ['g', null], ['x', undefined]]) {
    let chosen = null;
    const t = render(React.createElement(App, { sessions: listSessions(), isInstalled: () => true, onChoose: c => { chosen = c; } }));
    await wait();
    t.stdin.write('w'); await wait();
    assert.equal(chosen, null, 'nothing chosen until a target is picked');
    assert.match(t.lastFrame(), /Switch ".*" to: 1\) . \w+ +2\) . \w+/);
    t.stdin.write(answer); await wait();
    if (pick === undefined) assert.equal(chosen, null, 'any other key cancels');
    else {
      const others = ['claude', 'codex', 'grok'].filter(a => a !== chosen.session.agent);
      assert.equal(chosen.action, 'switch');
      assert.equal(chosen.target, pick === null ? 'grok' : others[pick]);
    }
    t.unmount();
  }
});

test('S opens the setup screen: agents, versions, sessions and costs; r refreshes in place', async () => {
  const { CACHE_FILE } = await import('../src/usage.mjs');
  const hadCache = fs.existsSync(CACHE_FILE);
  const probe = async cmd => (/grok/.test(cmd) ? { path: null, version: null } : { path: '/opt/bin/' + cmd, version: cmd + ' 9.9.9' });
  const shellStatus = async () => ({ file: '/home/you/.zshrc', installed: false });
  const t = render(React.createElement(App, { sessions: listSessions(), onChoose: () => {}, probe, shellStatus }));
  try {
    await wait();
    t.stdin.write('S'); await wait(); await wait();
    let frame = t.lastFrame();
    assert.match(frame, /ccnav setup/);
    assert.match(frame, /Claude Code\s+claude 9\.9\.9/);
    assert.match(frame, /Codex\s+codex 9\.9\.9/);
    assert.match(frame, /Grok\s+not installed/);
    assert.match(frame, /install: (irm|curl) https:\/\/x\.ai\/cli\/install/);
    assert.match(frame, /Usage\s+nothing recorded yet: press r/);
    assert.match(frame, /last 7 days\s+last 30 days\s+all time/);
    assert.match(frame, /not installed \(ccnav --install-shell writes it to \/home\/you\/\.zshrc\)/);

    t.stdin.write('r');
    for (let i = 0; i < 40 && !/Read \d+ changed/.test(t.lastFrame()); i++) await wait();
    frame = t.lastFrame();
    assert.match(frame, /Read 4 changed sessions, 0 unchanged/);
    assert.match(frame, /Usage\s+from the refresh just now/);
    assert.ok(fs.existsSync(CACHE_FILE));

    t.stdin.write('\x1b'); await wait();
    assert.match(t.lastFrame(), /TITLE\s+BRANCH/, 'esc goes back to the list');
    assert.match(t.lastFrame(), /est\. as of|est\./, 'the list shows the refreshed costs');

    t.stdin.write('?'); await wait();
    assert.match(t.lastFrame(), /ccnav keys/);
    assert.match(t.lastFrame(), /S\s+setup: agents, versions, sessions and costs/);
    t.stdin.write('x'); await wait();
    assert.match(t.lastFrame(), /TITLE\s+BRANCH/, 'any key leaves the key list');
  } finally {
    t.unmount();
    if (!hadCache) fs.rmSync(CACHE_FILE, { force: true });
  }
});

test('ccnav sync backs up sessions and memory once, indexes them, and other machines see them', async () => {
  const { planSync, runSync, readMachines, remoteSessions, syncSettings } = await import('../src/sync.mjs');
  const { archiveSession } = await import('../src/actions.mjs');
  const folder = fs.mkdtempSync(path.join(root, 'sync-'));
  const memory = path.join(projectDir, 'memory', 'note.md');
  fs.mkdirSync(path.dirname(memory), { recursive: true });
  fs.writeFileSync(memory, '# remember this');
  try {
    const alpha = { folder, machine: 'alpha', exclude: [] };
    const sessions = listSessions();
    const plan = planSync(sessions, alpha);
    assert.equal(plan.entries.length, sessions.length);
    assert.ok(plan.changed.length > sessions.length, 'transcripts plus sidechains and memory');
    const r = runSync(plan, { now: new Date('2026-12-01T12:00:00Z') });
    assert.deepEqual([r.copied, r.failed.length], [plan.changed.length, 0]);

    // The files are mirrored under raw/<agent>/, memory under memory/<agent>/, and no temp files are left.
    const cccc = sessions.find(s => s.id === 'cccc');
    const copied = path.join(folder, 'machines', 'alpha', 'raw', 'claude', path.relative(cccc.root, cccc.file));
    assert.equal(fs.readFileSync(copied, 'utf8'), fs.readFileSync(cccc.file, 'utf8'));
    assert.ok(fs.existsSync(path.join(folder, 'machines', 'alpha', 'memory', 'claude', 'projects', 'proj', 'memory', 'note.md')));
    const all = fs.readdirSync(folder, { recursive: true });
    assert.ok(!all.some(f => f.endsWith('.ccnav-tmp')));

    // Nothing changed, nothing copied; an exclusion leaves a session out of the index and the copy.
    assert.equal(planSync(listSessions(), alpha).changed.length, 0);
    const without = planSync(listSessions(), { ...alpha, exclude: [path.basename(cccc.cwd).toLowerCase()] });
    assert.ok(without.excluded >= 1);
    assert.ok(!without.entries.some(e => e.id === 'cccc'));

    // The index has what the picker lists; its own machine does not list itself.
    const { machines } = readMachines(folder);
    assert.deepEqual(machines.map(m => [m.machine, m.syncedAt, m.sessions.length]), [['alpha', '2026-12-01T12:00:00.000Z', sessions.length]]);
    assert.deepEqual(remoteSessions(alpha), []);
    const seen = remoteSessions({ ...alpha, machine: 'beta' });
    const there = seen.find(s => s.id === 'cccc');
    assert.equal(there.remote, 'alpha');
    assert.equal(there.file, copied);
    assert.equal(there.cwd, cccc.cwd);
    assert.ok(there.lastUsed instanceof Date);
    assert.throws(() => archiveSession(there), /on alpha; archive it there/);

    // A half-written or unreadable index is skipped, not fatal.
    fs.writeFileSync(path.join(folder, 'machines', 'broken.json'), '{"version":1,"sess');
    const read = readMachines(folder);
    assert.equal(read.machines.length, 1);
    assert.equal(read.errors[0].file, 'broken.json');

    // The settings: the test folder, the saved machine name, exclusions lowercased.
    const settings = syncSettings({ machineName: 'My Laptop!', syncExclude: ['Customers'] });
    assert.deepEqual(settings, { folder: process.env.CCNAV_SYNC_DIR, machine: 'My-Laptop-', exclude: ['customers'] });
  } finally {
    fs.rmSync(path.dirname(memory), { recursive: true, force: true });
  }
});

test('other machines\' sessions show in the picker, and only w acts on them', async () => {
  const { planSync, runSync, remoteSessions } = await import('../src/sync.mjs');
  const folder = fs.mkdtempSync(path.join(root, 'sync-'));
  runSync(planSync(listSessions(), { folder, machine: 'alpha', exclude: [] }));
  const remote = remoteSessions({ folder, machine: 'beta' });
  const sessions = [...listSessions(), ...remote];
  let chosen = null;
  const t = render(React.createElement(App, { sessions, isInstalled: () => true, onChoose: c => { chosen = c; } }));
  try {
    await wait();
    // Only this machine's sessions at first; m shows the others, and m again hides them.
    assert.doesNotMatch(t.lastFrame(), /MACHINE/);
    assert.match(t.lastFrame(), new RegExp(`${remote.length} from other machines hidden \\(m\\)`));
    t.stdin.write('m'); await wait();
    assert.match(t.lastFrame(), /TITLE\s+MACHINE\s+BRANCH/);
    assert.match(t.lastFrame(), /alpha/);
    t.stdin.write('m'); await wait();
    assert.doesNotMatch(t.lastFrame(), /alpha/);
    t.stdin.write('m'); await wait();
    // Move to the first remote row.
    const firstRemote = () => /›[^\n]*alpha/.test(t.lastFrame());
    for (let i = 0; i < sessions.length && !firstRemote(); i++) { t.stdin.write('j'); await wait(); }
    assert.ok(firstRemote(), 'reached a session from alpha');
    assert.match(t.lastFrame(), /on alpha/);
    for (const key of ['\r', 'f', 'n', 'x']) {
      t.stdin.write(key); await wait();
      assert.equal(chosen, null, `${JSON.stringify(key)} does nothing on another machine's session`);
      assert.match(t.lastFrame(), /This session is on alpha\. Press w to continue it here/);
    }
    // w offers every agent, its own included, to continue it here.
    t.stdin.write('w'); await wait();
    assert.match(t.lastFrame(), /Switch ".*" to: 1\) . claude +2\) . codex +3\) . grok/);
    t.stdin.write('1'); await wait();
    assert.equal(chosen.action, 'switch');
    assert.equal(chosen.target, 'claude');
    assert.equal(chosen.session.remote, 'alpha');
  } finally { t.unmount(); }
});

test('`ccnav sync --dry-run` reports and copies nothing; `ccnav sync` copies and saves its settings', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/ccnav.mjs', import.meta.url));
  const home = path.join(root, 'sync-cli-home');
  const folder = path.join(root, 'sync-cli');
  const run = (...a) => spawnSync(process.execPath, [bin, 'sync', ...a], { encoding: 'utf8', input: '', env: { ...process.env, CCNAV_HOME: home, CCNAV_SYNC_DIR: folder } });

  let r = run('--dry-run');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Sync folder: +.*sync-cli/);
  assert.match(r.stdout, /Dry run: nothing was copied/);
  assert.ok(!fs.existsSync(folder));

  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Copied \d+ files .* and wrote the index/);
  const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.ok(config.machineName, 'the machine name is saved on the first sync');
  assert.equal(config.syncFolder, undefined, 'a folder from CCNAV_SYNC_DIR is not saved');
  assert.ok(fs.existsSync(path.join(folder, 'machines', `${config.machineName}.json`)));

  r = run();
  assert.match(r.stdout, /Nothing changed since the last sync/);
});

test('ccnav agents lists each agent and how to install the missing ones; Grok counts only from its own folder', async () => {
  const { installCommand, ensureAgent } = await import('../src/platform.mjs');
  const grok = await import('../src/providers/grok.mjs');
  const { agentInstalled } = await import('../src/sessions.mjs');

  assert.equal(installCommand('claude').label, 'npm install -g @anthropic-ai/claude-code');
  assert.equal(installCommand('codex').label, 'npm install -g @openai/codex');
  assert.match(installCommand('grok').label, /^(irm https:\/\/x\.ai\/cli\/install\.ps1 \| iex|curl -fsSL https:\/\/x\.ai\/cli\/install\.sh \| bash)$/);
  assert.equal(installCommand('grok').npm, false);
  assert.equal(installCommand('nope'), null);

  // Whatever `grok` may be on PATH, Grok is installed only once its own binary is in $GROK_HOME/bin.
  const bin = path.join(process.env.GROK_HOME, 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok');
  assert.equal(agentInstalled(grok), false);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '');
  try {
    assert.equal(agentInstalled(grok), true);
    assert.equal(grok.command, bin, 'launched by its full path once installed');
  } finally { fs.rmSync(path.dirname(bin), { recursive: true, force: true }); }
  assert.equal(grok.isInstalled(), false);

  // No terminal: nothing is asked or run, the install command is printed.
  const saved = process.stdin.isTTY;
  const errors = [];
  const origError = console.error;
  console.error = m => errors.push(String(m));
  try {
    process.stdin.isTTY = false;
    assert.equal(await ensureAgent('grok', { agent: 'grok', isInstalled: () => false }), false);
  } finally { process.stdin.isTTY = saved; console.error = origError; }
  assert.match(errors.join('\n'), /grok is not installed\. Install it: (irm|curl) /);

  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const cli = fileURLToPath(new URL('../bin/ccnav.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'agents'], { encoding: 'utf8', input: '' });
  assert.equal(r.status, 1, 'an agent is missing');
  assert.match(r.stdout, /Agents on this machine:/);
  assert.match(r.stdout, /Grok\s+not installed/);
  assert.match(r.stdout, /To install the missing ones:\n(.*\n)*\s+(irm|curl) .*x\.ai\/cli\/install/);
});

test('context size comes from the last request in the tail, for both agents', () => {
  const byId = Object.fromEntries(listSessions().map(s => [s.id, s]));
  assert.equal(byId.cccc.model, 'claude-opus-5-5');
  assert.deepEqual(byId.cccc.context, { used: 2 + 1000 + 200, window: 1_000_000 });
  assert.equal(byId.cx01.model, 'gpt-6.1-sol');
  assert.deepEqual(byId.cx01.context, { used: 1000, window: 475000 });
  assert.equal(byId.bbbb.context, null);
});

test('prices match the longest model id and apply per-request tiers', async () => {
  const { priceOf, contextWindow, costOf } = await import('../src/usage.mjs');
  assert.equal(priceOf('claude-opus-5-5').input, 4);
  assert.equal(priceOf('claude-opus-5').input, 5);
  assert.equal(priceOf('claude-fable-5').cacheRead, 1);
  assert.equal(contextWindow('claude-haiku-4-5-20251001'), 200_000);
  assert.equal(priceOf('some-new-model'), null);
  const t = { input: 1e6, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, webSearches: 0, requests: 1 };
  assert.equal(costOf({ 'claude-haiku-5-5': t }).cost, 0.1);
  assert.equal(costOf({ 'claude-haiku-5-5@long': t }).cost, 0.5);
  assert.equal(costOf({ 'claude-opus-5-5@fast': t }).cost, 8);
  assert.deepEqual(costOf({ 'some-new-model': t }), { cost: 0, unpriced: ['some-new-model'] });
});

test('refresh reads whole transcripts once, then only the ones that changed', async () => {
  const { PROVIDERS } = await import('../src/sessions.mjs');
  const { attachUsage, costOf, loadUsageCache, refreshUsage, saveUsageCache, summaryLines } = await import('../src/usage.mjs');
  const first = await refreshUsage(listSessions(), { providers: PROVIDERS });
  assert.deepEqual([first.scanned, first.reused], [4, 0]);
  saveUsageCache(first.cache);

  const cccc = loadUsageCache().sessions['claude:cccc'].byModel;
  // m1 counted once with its final output; the subagent's request lands in the long tier.
  assert.deepEqual(cccc['claude-opus-5-5'],
    { input: 12, cacheWrite5m: 0, cacheWrite1h: 1200, cacheRead: 1000, output: 150, webSearches: 2, requests: 2, reportedUsd: 0 });
  assert.deepEqual(cccc['claude-haiku-5-5@long'],
    { input: 150000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 10, webSearches: 0, requests: 1, reportedUsd: 0 });
  assert.ok(Math.abs(costOf(cccc).cost - (0.012848 + 0.02 + 0.075025)) < 1e-9);

  const cx01 = loadUsageCache().sessions['codex:cx01'].byModel;
  assert.equal(cx01['gpt-6.1-sol'].requests, 1);
  assert.deepEqual([cx01['gpt-6.1-sol'].input, cx01['gpt-6.1-sol'].cacheRead], [200, 800]);
  assert.equal(cx01['gpt-6.1-sol@long'].input, 300000);

  const second = await refreshUsage(listSessions(), { providers: PROVIDERS, cache: loadUsageCache() });
  assert.deepEqual([second.scanned, second.reused], [0, 4]);

  let sessions = listSessions();
  attachUsage(sessions);
  const before = sessions.find(s => s.id === 'cccc');
  assert.ok(before.cost > 0.1 && !before.costStale);

  const file = before.file;
  fs.appendFileSync(file, JSON.stringify(turn('m3', 'claude-opus-5-5',
    { input_tokens: 2, cache_read_input_tokens: 1000, ...write1h(200), output_tokens: 1 })) + '\n');
  sessions = listSessions();
  attachUsage(sessions);
  assert.equal(sessions.find(s => s.id === 'cccc').costStale, true);
  const third = await refreshUsage(sessions, { providers: PROVIDERS, cache: loadUsageCache() });
  assert.deepEqual([third.scanned, third.reused], [1, 3]);

  const report = summaryLines(third.cache).join('\n');
  assert.match(report, /all 4 sessions/);
  assert.match(report, /claude-haiku-5-5@long/);
  assert.doesNotMatch(report, /Not priced/);
});

test('a transcript that vanishes mid-refresh is reported and the rest still saved', async () => {
  const { PROVIDERS } = await import('../src/sessions.mjs');
  const { refreshUsage } = await import('../src/usage.mjs');
  const sessions = listSessions();
  // A copy of bbbb under a new id, deleted after listing but before its scan.
  const ghost = { ...sessions.find(s => s.id === 'bbbb'), id: 'ghost', file: path.join(projectDir, 'ghost.jsonl'), extraPaths: [] };
  const errors = [];
  const r = await refreshUsage([...sessions, ghost], { all: true, providers: PROVIDERS, cache: { version: 1, sessions: {} },
    onError: (s, e) => errors.push(s.id) });
  assert.deepEqual([r.scanned, r.reused, r.failed], [4, 0, 1]);
  assert.deepEqual(errors, ['ghost']);
  assert.deepEqual(Object.keys(r.cache.sessions).sort(), ['claude:aaaa', 'claude:bbbb', 'claude:cccc', 'codex:cx01']);
});

test('usage is kept per local day, and a report can cover just a period', async () => {
  const { PROVIDERS } = await import('../src/sessions.mjs');
  const { UNDATED, dayOf, emptyTally, parseSince, refreshUsage, sumTallies, summaryLines } = await import('../src/usage.mjs');
  const now = new Date(2026, 10, 20, 12); // local noon, so these hold in any time zone
  assert.equal(parseSince('7d', now), '2026-11-14');
  assert.equal(parseSince('1d', now), '2026-11-20');
  assert.equal(parseSince('today', now), '2026-11-20');
  assert.equal(parseSince('2026-11-01', now), '2026-11-01');
  for (const bad of ['0d', 'banana', '2026-02-30', '', undefined]) assert.equal(parseSince(bad, now), null);
  assert.equal(dayOf(new Date(2026, 0, 2, 23, 59).toISOString()), '2026-01-02'); // the local day, not UTC's
  assert.equal(dayOf(undefined), UNDATED);

  // Every session's totals are exactly the sum of its days.
  const fresh = await refreshUsage(listSessions(), { all: true, providers: PROVIDERS, cache: { version: 1, sessions: {} } });
  for (const e of Object.values(fresh.cache.sessions)) assert.deepEqual(sumTallies(Object.values(e.byDay)), e.byModel);
  const cccc = fresh.cache.sessions['claude:cccc'];
  assert.deepEqual(Object.keys(cccc.byDay), [dayOf(CCCC_TURNS[0].timestamp)]);
  const cx01 = fresh.cache.sessions['codex:cx01'].byDay;
  assert.deepEqual(Object.keys(cx01).sort(), [dayOf(CODEX_TIMES.r1), dayOf(CODEX_TIMES.r9)].sort());
  assert.equal(cx01[dayOf(CODEX_TIMES.r9)]['gpt-6.1-sol@long'].input, 300000);

  // A cache entry from before daily totals is read again once, even though its transcript is unchanged.
  delete cccc.byDay;
  const again = await refreshUsage(listSessions(), { providers: PROVIDERS, cache: fresh.cache });
  assert.deepEqual([again.scanned, again.reused], [1, 3]);
  assert.ok(again.cache.sessions['claude:cccc'].byDay);

  const opus = n => ({ 'claude-opus-5-5': { ...emptyTally(), input: n, requests: 1 } });
  const cache = { version: 1, refreshedAt: now.toISOString(), sessions: {
    'claude:a': { agent: 'claude', cwd: '/a', byModel: opus(3e6), byDay: { '2026-11-10': opus(1e6), '2026-11-18': opus(2e6) } },
    'claude:old': { agent: 'claude', cwd: '/b', byModel: opus(5e6), gone: true },
    'claude:untimed': { agent: 'claude', cwd: '/c', byModel: opus(25e4), byDay: { [UNDATED]: opus(25e4) } },
  } };
  const period = summaryLines(cache, { since: '2026-11-14', daily: true }).join('\n');
  assert.match(period, /on or after 2026-11-14/);
  assert.match(period, /all 1 sessions\s+\$8\.00/); // 2M input tokens at $4 per million
  assert.match(period, /2026-11-18\s+\$8\.00/);
  assert.doesNotMatch(period, /2026-11-10/);
  assert.match(period, /1 session not counted here, from before ccnav kept daily totals: it was archived or deleted/);
  assert.match(period, /Not counted here: 250k tokens \(\$1\.00\) in 1 session with no timestamp/);
  assert.match(summaryLines(cache, { since: '2026-12-01' }).join('\n'), /No usage on or after 2026-12-01/);
  const everything = summaryLines(cache).join('\n');
  assert.match(everything, /all 3 sessions\s+\$33\.00/);
  assert.doesNotMatch(everything, /not counted/);
});

test('picker shows context and cost columns and the listed total', async () => {
  const { attachUsage } = await import('../src/usage.mjs');
  const sessions = listSessions();
  const cache = attachUsage(sessions);
  const t = render(React.createElement(App, { sessions, refreshedAt: cache.refreshedAt, onChoose: () => {} }));
  await wait();
  const frame = t.lastFrame();
  assert.match(frame, /CONTEXT\s+COST/);
  assert.match(frame, /1k 0%\s+\$0\.11/);
  assert.match(frame, /\$1\.31 est\./);
  assert.match(frame, /usage {2}claude-opus-5-5 {2}· {2}context 1k of 1M/);
  t.unmount();
});

test('`ccnav cost` reads the cache only, and says so when there is none', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/ccnav.mjs', import.meta.url));
  const env = { ...process.env, CCNAV_HOME: path.join(root, 'fresh-home') };
  const none = spawnSync(process.execPath, [bin, 'cost'], { encoding: 'utf8', env });
  assert.match(none.stdout, /Run: ccnav refresh/);
  assert.ok(!fs.existsSync(path.join(root, 'fresh-home')));
  const refresh = spawnSync(process.execPath, [bin, 'refresh'], { encoding: 'utf8', env });
  assert.equal(refresh.status, 0, refresh.stderr);
  assert.match(refresh.stdout, /Read 4 changed sessions, 0 unchanged/);
  const cost = spawnSync(process.execPath, [bin, 'cost'], { encoding: 'utf8', env });
  assert.match(cost.stdout, /From the refresh just now/);
  assert.match(cost.stdout, /\$1\.31/);
});

test('archive moves the transcript and its sidechain folder', () => {
  const [aaaa] = listSessions().filter(s => s.id === 'aaaa');
  archiveSession(aaaa);
  const dest = path.join(CLAUDE_ARCHIVE, 'proj');
  assert.ok(fs.existsSync(path.join(dest, 'aaaa.jsonl')));
  assert.ok(fs.existsSync(path.join(dest, 'aaaa', 'agent-side.jsonl')));
  assert.ok(!fs.existsSync(path.join(projectDir, 'aaaa.jsonl')));
  assert.deepEqual(listSessions({ agents: ['claude'] }).map(s => s.id), ['cccc', 'bbbb']);
});

test('archiving a codex session keeps its dated folders', () => {
  const [cx] = listSessions({ agents: ['codex'] });
  archiveSession(cx);
  assert.ok(fs.existsSync(path.join(CODEX_ARCHIVE, '2026', '09', '19', path.basename(cx.file))));
  assert.deepEqual(listSessions({ agents: ['codex'] }), []);
});

test('shell function install is idempotent', { skip: process.platform === 'win32' && 'edits the real PowerShell profile' }, async () => {
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const saved = { HOME: process.env.HOME, SHELL: process.env.SHELL, ZDOTDIR: process.env.ZDOTDIR };
  Object.assign(process.env, { HOME: home, SHELL: '/bin/zsh' });
  delete process.env.ZDOTDIR;
  try {
    const { installShellFunction } = await import('../src/platform.mjs');
    fs.writeFileSync(path.join(home, '.zshrc'), 'export FOO=1\n');
    installShellFunction();
    const { file } = installShellFunction();
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(file, path.join(home, '.zshrc'));
    assert.equal(text.match(/>>> ccnav >>>/g).length, 1);
    assert.ok(text.startsWith('export FOO=1'));
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v;
  }
});

// Regression: after the picker closed, ccnav kept reading the console and took keystrokes from the
// agent. Needs a real console, so the fixture runs in a hidden window of its own.
test('the agent gets the terminal to itself after the picker closes',
  { skip: process.platform !== 'win32' && 'needs a real console; the POSIX pseudo-terminal leg is not written yet' }, async () => {
  const { spawnSync } = await import('node:child_process');
  const out = path.join(root, 'tty-handoff.json');
  const lit = s => `'${String(s).replace(/'/g, "''")}'`;
  const quoted = s => lit(`"${s}"`);
  const { fileURLToPath } = await import('node:url');
  const fixture = fileURLToPath(new URL('./fixtures/tty-handoff.mjs', import.meta.url));
  const platformFile = fileURLToPath(new URL('../src/platform.mjs', import.meta.url));
  const shell = spawnSync('where', ['pwsh'], { stdio: 'ignore' }).status === 0 ? 'pwsh' : 'powershell.exe';
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
    `Start-Process -FilePath ${lit(process.execPath)} -ArgumentList ${[fixture, platformFile, out].map(quoted).join(',')}`
    + ` -WorkingDirectory ${lit(process.cwd())} -WindowStyle Hidden -Wait`], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr || r.error?.message);
  const result = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.afterInk.isTTY, true, 'the fixture did not get a console');
  assert.equal(typeof result.afterInk.reading, 'boolean', 'stdin read state is no longer observable');
  assert.equal(result.afterLaunch.destroyed, true, 'ccnav still held stdin while the agent ran');
  assert.notEqual(result.afterLaunch.reading, true, 'ccnav was still reading the console while the agent ran');
  assert.deepEqual(result.probe, { isTTY: true, raw: true });
  assert.equal(result.exitCode, 0);
});

test('an installed agent launches without prompting to install', async () => {
  const { ensureAgent, hasCommand } = await import('../src/platform.mjs');
  const self = path.basename(process.execPath); // node is on PATH while these tests run
  assert.equal(hasCommand(self), true);
  assert.equal(await ensureAgent(self), true);
});

test('a missing agent never prompts when there is no terminal to answer',
  { skip: process.platform === 'win32' && 'builds a POSIX PATH' }, async () => {
  const { ensureAgent, hasCommand, INSTALL_PKG } = await import('../src/platform.mjs');
  const bin = path.join(root, 'stubbin');
  fs.mkdirSync(bin, { recursive: true });
  const saved = { path: process.env.PATH, tty: process.stdin.isTTY };
  // A PATH with no agents on it, but still enough to resolve sh.
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  try {
    assert.equal(hasCommand('codex'), false);
    // Piped output has nobody to answer, so it must decline rather than block forever.
    process.stdin.isTTY = false;
    assert.equal(await ensureAgent('codex'), false);
    assert.equal(await ensureAgent('claude'), false);
  } finally {
    process.env.PATH = saved.path;
    process.stdin.isTTY = saved.tty;
  }
  assert.deepEqual(Object.keys(INSTALL_PKG).sort(), ['claude', 'codex']);
});

test('`here` carries each agent\'s own unattended flag', async () => {
  const claude = await import('../src/providers/claude.mjs');
  const codex = await import('../src/providers/codex.mjs');
  assert.deepEqual(claude.AUTO_ARGS, ['--dangerously-skip-permissions']);
  // codex dropped --full-auto in 0.156: passing it now aborts with "unexpected argument".
  assert.deepEqual(codex.AUTO_ARGS, ['--dangerously-bypass-approvals-and-sandbox']);
  assert.ok(!codex.AUTO_ARGS.includes('--full-auto'));
});

test('`ccnav new` checks the name, and remembers the projects folder', async () => {
  const { expandDir, gitInit, projectNameProblem } = await import('../src/project.mjs');
  for (const ok of ['myapp', 'My App', 'app.v2', 'ünïcode']) assert.equal(projectNameProblem(ok), null, ok);
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'c:', 'why?', 'trailing.', 'trailing ', ' leading', 'CON', 'nul.txt', 'com1'])
    assert.ok(projectNameProblem(bad), bad);
  assert.equal(expandDir('~'), os.homedir());
  assert.equal(expandDir('~/Projects'), path.join(os.homedir(), 'Projects'));
  assert.equal(expandDir('"sub dir"', root), path.join(root, 'sub dir'));

  const { hasCommand } = await import('../src/platform.mjs');
  if (hasCommand('git')) {
    const repo = fs.mkdtempSync(path.join(root, 'git-'));
    assert.equal(gitInit(repo), null);
    assert.ok(fs.existsSync(path.join(repo, '.git')));
  }
});

test('`ccnav new` creates nothing until it can start, and never reuses a folder', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/ccnav.mjs', import.meta.url));
  const home = path.join(root, 'ccnav-new-home');
  const projects = path.join(root, 'projects');
  const run = (...a) => spawnSync(process.execPath, [bin, 'new', ...a], { encoding: 'utf8', input: '', env: { ...process.env, CCNAV_HOME: home } });

  let r = run('demo');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /needs a projects folder/);

  // On its own, --projects-dir only saves the setting.
  r = run('--projects-dir', projects);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).projectsDir, projects);

  // No terminal to ask which agent: it stops before making the folder.
  r = run('demo');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ccnav new needs an interactive terminal/);
  assert.ok(!fs.existsSync(path.join(projects, 'demo')));

  fs.mkdirSync(path.join(projects, 'taken'), { recursive: true });
  r = run('taken', '--claude');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already exists/);

  r = run('bad/name', '--claude');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot contain/);
});

// Made-up Grok sessions: a folder per session, grouped by URL-encoded directory, one with a subagent.
function writeGrokFixture() {
  const grok = process.env.GROK_HOME;
  const cwd = path.join(root, 'grok-work');
  fs.mkdirSync(cwd, { recursive: true });
  const group = path.join(grok, 'sessions', encodeURIComponent(cwd));
  const session = (id, extra = {}) => {
    const dir = path.join(group, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
      info: { id, cwd }, generated_title: `Title of ${id}`, created_at: '2026-11-02T10:00:00Z',
      updated_at: '2026-11-03T09:00:00Z', current_model_id: 'grok-9-build', context_window: 500000, ...extra,
    }));
    return dir;
  };
  const update = (ts, update) => JSON.stringify({ timestamp: Math.floor(Date.parse(ts) / 1000), timestamp_us: Date.parse(ts) * 1000,
    method: 'session/update', params: { sessionId: 'g1', update } });
  const usage = (input, cached, output, ticks) => ({ inputTokens: input, cachedReadTokens: cached, cacheCreationTokens: 0, outputTokens: output,
    modelCalls: 2, ...(ticks == null ? {} : { costUsdTicks: ticks }) });
  const parent = session('g1');
  fs.writeFileSync(path.join(parent, 'updates.jsonl'), [
    update('2026-11-02T10:00:00Z', { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'tidy the <b>logs</b> folder' } }),
    update('2026-11-02T10:00:01Z', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'SECRET THOUGHT' } }),
    update('2026-11-02T10:00:02Z', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looking ' } }),
    update('2026-11-02T10:00:02Z', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'now.' } }),
    update('2026-11-02T10:00:03Z', { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Shell', rawInput: { command: 'ls   logs' } }),
    update('2026-11-02T10:00:04Z', { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: { out: 'TOOL OUTPUT' } }),
    update('2026-11-02T10:00:05Z', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Old logs removed.' } }),
    // Older Grok: usage without a recorded cost, so it is priced (here: not at all, the model is unknown).
    update('2026-11-02T10:00:06Z', { sessionUpdate: 'turn_completed', usage: { ...usage(1000, 600, 50), modelUsage: { 'grok-9-build': usage(1000, 600, 50) } } }),
    // Newer Grok: the turn's cost is recorded, $0.25 in ticks.
    update('2026-11-03T09:00:00Z', { sessionUpdate: 'turn_completed', usage: { ...usage(2000, 1500, 80, 2.5e9), modelUsage: { 'grok-9-build': usage(2000, 1500, 80, 2.5e9) } } }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(parent, 'signals.json'), JSON.stringify({ contextTokensUsed: 120000, contextWindowTokens: 500000 }));
  fs.mkdirSync(path.join(parent, 'subagents', 'sub1'), { recursive: true });
  fs.writeFileSync(path.join(parent, 'subagents', 'sub1', 'meta.json'), JSON.stringify({ parent_session_id: 'g1', child_session_id: 'g2' }));
  const child = session('g2');
  fs.writeFileSync(path.join(child, 'prompt_context.json'), JSON.stringify({ audience: 'subagent' }));
  fs.writeFileSync(path.join(child, 'updates.jsonl'), update('2026-11-02T10:00:03Z', { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'subtask' } }) + '\n');
  return { grok, cwd, parent, child };
}

test('Grok sessions list, launch, cost, hand over and archive like the others', async () => {
  const grok = await import('../src/providers/grok.mjs');
  const { costOf, sumTallies, summaryLines } = await import('../src/usage.mjs');
  const { archiveSession } = await import('../src/actions.mjs');
  const { grok: home, cwd, parent, child } = writeGrokFixture();
  try {
    // The subagent's own session is not listed.
    const sessions = grok.listSessions();
    assert.deepEqual(sessions.map(s => s.id), ['g1']);
    const [s] = sessions;
    assert.equal(s.agent, 'grok');
    assert.equal(s.cwd, cwd);
    assert.equal(s.title, 'Title of g1');
    assert.equal(s.firstPrompt, 'tidy the  folder');
    assert.equal(s.lastText, 'Old logs removed.');
    assert.equal(s.model, 'grok-9-build');
    assert.deepEqual(s.context, { used: 120000, window: 500000 });
    assert.equal(s.file, path.join(parent, 'updates.jsonl'));
    assert.equal(s.dir, parent);
    assert.deepEqual(s.extraPaths, [child]);
    assert.ok(s.size > 0);

    assert.deepEqual(grok.launchArgs('resume', s, ['-m', 'x']), ['--resume', 'g1', '-m', 'x']);
    assert.deepEqual(grok.launchArgs('fork', s), ['--resume', 'g1', '--fork-session']);
    assert.deepEqual(grok.launchArgs('new', s), []);
    assert.deepEqual(grok.AUTO_ARGS, ['--always-approve']);

    // Per local day; the recorded cost is used as is, cached tokens are not counted twice.
    const byDay = await grok.scanUsage(s);
    assert.equal(Object.keys(byDay).length, 2);
    const all = sumTallies(Object.values(byDay));
    assert.deepEqual(Object.keys(all).sort(), ['grok-9-build', 'grok-9-build@reported']);
    assert.equal(all['grok-9-build@reported'].input, 500);
    assert.equal(all['grok-9-build@reported'].cacheRead, 1500);
    assert.equal(all['grok-9-build@reported'].requests, 2);
    const { cost, unpriced } = costOf(all);
    assert.equal(Math.round(cost * 100), 25);
    assert.deepEqual(unpriced, ['grok-9-build']);
    const report = summaryLines({ version: 1, sessions: { 'grok:g1': { agent: 'grok', cwd, byModel: all, byDay } } }).join('\n');
    assert.match(report, /grok-9-build \(reported\)\s+\$0\.25/);
    assert.match(report, /cost the agent recorded itself/);

    assert.deepEqual(await grok.readConversation(s), [
      { role: 'user', text: 'tidy the  folder' },
      { role: 'assistant', text: 'Looking now.' },
      { role: 'tool', text: 'Shell: ls logs' },
      { role: 'assistant', text: 'Old logs removed.' },
    ]);

    // A session Grok has open stays put; otherwise the whole folder moves to the archive.
    fs.writeFileSync(path.join(home, 'active_sessions.json'), JSON.stringify([{ session_id: 'g1' }]));
    assert.throws(() => archiveSession(s), /has this session open/);
    fs.writeFileSync(path.join(home, 'active_sessions.json'), '[]');
    archiveSession(s);
    assert.ok(!fs.existsSync(parent));
    assert.ok(!fs.existsSync(child), 'the subagent session goes with its parent');
    assert.ok(fs.existsSync(path.join(grok.ARCHIVE_ROOT, path.relative(grok.SESSIONS_ROOT, parent), 'updates.jsonl')));
    assert.deepEqual(grok.listSessions(), []);
  } finally {
    fs.rmSync(path.join(home, 'sessions'), { recursive: true, force: true });
    fs.rmSync(grok.ARCHIVE_ROOT, { recursive: true, force: true });
  }
});

test('switching agent hands over the conversation as text, in order, without the noise', async () => {
  const claude = await import('../src/providers/claude.mjs');
  const codex = await import('../src/providers/codex.mjs');
  const dir = fs.mkdtempSync(path.join(root, 'handoff-'));
  const jsonl = (name, records) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    return file;
  };
  const say = (uuid, content, extra = {}) => ({ type: 'user', uuid, message: { role: 'user', content }, ...extra });
  const reply = (uuid, block, extra = {}) => ({ type: 'assistant', uuid, message: { id: 'm1', model: 'claude-opus-5-5', content: [block] }, ...extra });
  const claudeFile = jsonl('claude.jsonl', [
    say('u1', 'fix the <b>flaky</b> test<system-reminder>injected</system-reminder>'),
    say('u2', [{ type: 'text', text: 'Caveat: meta' }], { isMeta: true }),
    reply('a1', { type: 'thinking', thinking: 'secret thoughts' }),
    reply('a2', { type: 'text', text: 'Looking at it.' }),
    reply('a2', { type: 'text', text: 'Looking at it.' }), // the same record written twice
    reply('a3', { type: 'tool_use', name: 'Bash', input: { command: 'npm   test\n-- --grep flaky', description: 'run' } }),
    say('u3', [{ type: 'tool_result', content: 'TOOL OUTPUT' }], { toolUseResult: {} }),
    reply('a4', { type: 'text', text: 'side quest' }, { isSidechain: true }),
    say('u4', 'This session is being continued... summary', { isCompactSummary: true }),
    reply('a5', { type: 'text', text: 'No response requested.' }, { message: { model: '<synthetic>', content: [{ type: 'text', text: 'x' }] } }),
    say('u5', [{ type: 'text', text: 'now this' }, { type: 'image', source: {} }]),
    reply('a6', { type: 'text', text: 'Fixed.' }),
  ]);
  assert.deepEqual(await claude.readConversation({ file: claudeFile }), [
    { role: 'user', text: 'fix the  test' },
    { role: 'assistant', text: 'Looking at it.' },
    { role: 'tool', text: 'Bash: npm test -- --grep flaky' },
    { role: 'user', text: 'now this\n[1 image attached]' },
    { role: 'assistant', text: 'Fixed.' },
  ]);

  const item = payload => ({ type: 'response_item', payload });
  const msg = (role, type, text) => item({ type: 'message', role, content: [{ type, text }] });
  const codexFile = jsonl('codex.jsonl', [
    { type: 'session_meta', payload: { id: 'cx', cwd: dir } },
    msg('developer', 'input_text', 'you are codex'),
    msg('user', 'input_text', '<environment_context><cwd>x</cwd></environment_context>'),
    msg('user', 'input_text', 'add a flag'),
    { type: 'event_msg', payload: { type: 'agent_message', message: 'On it.' } },
    msg('assistant', 'output_text', 'On it.'),
    item({ type: 'custom_tool_call', name: 'exec', input: 'rg --files\n| head' }),
    item({ type: 'custom_tool_call_output', output: 'TOOL OUTPUT' }),
    item({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['git', 'status'] }) }),
    msg('assistant', 'output_text', 'Done.'),
  ]);
  const codexEntries = await codex.readConversation({ file: codexFile });
  assert.deepEqual(codexEntries, [
    { role: 'user', text: 'add a flag' },
    { role: 'assistant', text: 'On it.' },
    { role: 'tool', text: 'exec: rg --files | head' },
    { role: 'tool', text: 'shell: git status' },
    { role: 'assistant', text: 'Done.' },
  ]);

  const { HANDOFF_DIR, handoffMarkdown, handoffPrompt, writeHandoff } = await import('../src/handoff.mjs');
  const s = { agent: 'codex', id: 'cx', cwd: dir, file: codexFile, title: 'Add a "--fast" flag & more 100% ✓', created: new Date(0), lastUsed: new Date(0) };
  const md = handoffMarkdown(s, codexEntries);
  assert.match(md, /^# Conversation handed over from Codex/);
  assert.ok(md.includes(`Full transcript: ${codexFile}`));
  assert.match(md, /## User\n\nadd a flag\n\n## Codex\n\nOn it\.\n\nTool calls:\n- exec: rg --files \| head\n- shell: git status\n\n## Codex\n\nDone\./);
  assert.doesNotMatch(md, /TOOL OUTPUT|you are codex|environment_context/);

  // Over budget: the first prompt and the newest messages stay, and the gap is counted.
  const many = [{ role: 'user', text: 'FIRST' }, ...Array.from({ length: 50 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', text: `msg${i} ${'x'.repeat(100)}` }))];
  const capped = handoffMarkdown(s, many, { budget: 1000 });
  assert.match(capped, /## User\n\nFIRST\n\n\[\.\.\. \d+ earlier messages left out/);
  assert.match(capped, /msg49/);
  assert.doesNotMatch(capped, /msg0 /);

  const file = writeHandoff(s, md);
  assert.equal(path.dirname(file), HANDOFF_DIR);
  assert.ok(file.startsWith(process.env.CCNAV_HOME));
  const prompt = handoffPrompt(s, file);
  assert.ok(prompt.startsWith('Add a --fast flag more 100 - continuing a Codex session. Read `'), prompt);
  assert.ok(prompt.includes(file));
  assert.doesNotMatch(prompt, /[\r\n"%!^&|<>]|[^\x20-\x7e]/);
});

// Regression: after the picker closed, `N` asked for a name and Node exited at once ("unsettled
// top-level await"), because Ink leaves stdin unref'd. The answer here arrives only after a pause.
test('a question asked after the picker waits for the answer', async () => {
  const { spawn } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const platform = pathToFileURL(path.resolve('src/platform.mjs')).href;
  const script = `const { askUser } = await import(${JSON.stringify(platform)});
    process.stdin.unref(); // what Ink does when it exits
    console.log('ANSWER=' + await askUser('name? ', { keepCase: true }));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  setTimeout(() => child.stdin.end('MyApp\n'), 500);
  const code = await new Promise(done => child.on('close', done));
  assert.doesNotMatch(err, /unsettled top-level await/);
  assert.equal(code, 0, err);
  assert.match(out, /ANSWER=MyApp/);
});

test('`ccnav --version` prints the package version', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/ccnav.mjs', import.meta.url));
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const flag of ['--version', '-v']) {
    const r = spawnSync(process.execPath, [bin, flag], { encoding: 'utf8', input: '' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), version);
  }
});

test('`ccnav here` starts nothing when there is no terminal and no named agent', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/ccnav.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [bin, 'here'], { encoding: 'utf8', input: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /interactive terminal/);
});
