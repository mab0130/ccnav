// Switching a session to the other agent. Neither agent can resume the other's sessions, so the
// conversation is written out as text and a new session in the other agent is asked to read it.
import fs from 'node:fs';
import path from 'node:path';
import { CCNAV_HOME } from './usage.mjs';

export const HANDOFF_DIR = path.join(CCNAV_HOME, 'handoffs');
export const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok' };

const DETAIL_KEYS = ['command', 'cmd', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt'];

// One line for a tool call: its name and the most telling part of its input.
export function toolLine(name, input) {
  let v = input;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { /* plain text input */ } }
  let detail = typeof v === 'string' ? v : v && typeof v === 'object' ? DETAIL_KEYS.map(k => v[k]).find(Boolean) ?? '' : '';
  if (Array.isArray(detail)) detail = detail.join(' ');
  const line = String(detail).replace(/\s+/g, ' ').trim();
  return `${name || 'tool'}${line ? `: ${line.length > 160 ? `${line.slice(0, 157)}...` : line}` : ''}`;
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} more characters cut]` : text);
const stamp = d => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 16).replace('T', ' ') : '?');

// The handoff file. `entries` are { role: 'user' | 'assistant' | 'tool', text } in order. The first
// prompt and then the newest messages are kept within `budget` characters; what falls out is counted.
export function handoffMarkdown(s, entries, { budget = 100_000, maxToolLines = 15 } = {}) {
  const from = AGENT_NAMES[s.agent] || s.agent;
  const blocks = [];
  for (const e of entries) {
    if (e.role === 'tool') {
      const last = blocks[blocks.length - 1];
      if (last?.tools) last.tools.push(e.text);
      else blocks.push({ tools: [e.text] });
    } else blocks.push({ role: e.role, text: clip(e.text, e.role === 'user' ? 8000 : 6000) });
  }
  const render = b => {
    if (b.tools) {
      const shown = b.tools.slice(0, maxToolLines).map(t => `- ${t}`);
      if (b.tools.length > maxToolLines) shown.push(`- ... and ${b.tools.length - maxToolLines} more`);
      return `Tool calls:\n${shown.join('\n')}`;
    }
    return `## ${b.role === 'user' ? 'User' : from}\n\n${b.text}`;
  };
  const rendered = blocks.map(render);

  const first = blocks.findIndex(b => b.role === 'user');
  let used = first >= 0 ? rendered[first].length : 0;
  let start = blocks.length;
  while (start > first + 1 && used + rendered[start - 1].length + 2 <= budget) used += rendered[--start].length + 2;
  const kept = [...(first >= 0 ? [rendered[first]] : []), ...rendered.slice(start)];
  const left = start - (first + 1);
  if (left > 0) kept.splice(1, 0, `[... ${left} earlier message${left === 1 ? '' : 's'} left out to keep this short; they are in the full transcript]`);

  return [
    `# Conversation handed over from ${from}`,
    '',
    ...(s.title ? [`Title: ${s.title}`] : []),
    `Directory: ${s.cwd}${s.remote ? ` (the session ran on ${s.remote})` : ''}`,
    `${from} session ${s.id}, ${stamp(s.created)} to ${stamp(s.lastUsed)}`,
    `Full transcript: ${s.file}`,
    '',
    `This is the conversation so far as text: what the user typed, what ${from} replied, and one line per`,
    'tool call. Tool output is not included, so the files in the directory are the real current state.',
    '',
    '---',
    '',
    kept.join('\n\n'),
    '',
  ].join('\n');
}

export function writeHandoff(s, text, now = new Date()) {
  fs.mkdirSync(HANDOFF_DIR, { recursive: true });
  const when = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const file = path.join(HANDOFF_DIR, `${s.agent}-${s.id}-${when}.md`);
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

// The new session's first prompt, which is also its label in the picker. One plain ASCII line: Windows
// command shims can mangle quotes, %, ! and the like, so those are dropped from the title.
export function handoffPrompt(s, file) {
  const plain = String(s.title || s.firstPrompt || '').replace(/[^\x20-\x7e]/g, ' ').replace(/["%!^&|<>`$]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 60).trim();
  return `${plain ? `${plain} - ` : ''}continuing a ${AGENT_NAMES[s.agent] || s.agent} session. `
    + `Read \`${file}\` for the conversation so far, then pick up where it left off.`;
}
