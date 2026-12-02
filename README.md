# ccnav — coding agent session navigator

A terminal picker for the Claude Code, Codex and Grok sessions on this machine. Pick one and it resumes in the directory it was started in, whichever agent it belongs to.

![The ccnav picker: sessions grouped by directory, with branch, age, size, context used and cost for each, and details of the selected session below](https://raw.githubusercontent.com/mab0130/ccnav/main/docs/screenshot.png)

Works on Windows, macOS and Linux with Node 20 or later. Everything that differs by OS (launching the agent, new tabs, Finder/Explorer, clipboard, shell function) is in `src/platform.mjs`; everything that differs by agent is in `src/providers/`.

## Install

```sh
npm install -g ccnav    # the -g matters
ccnav --install-shell   # optional: leave your shell in the session's directory afterwards
```

Without `-g`, npm treats the current folder as a project and puts the command in
`./node_modules/.bin`, which is not on PATH — the install succeeds and `ccnav` still
reports `command not found`. If that happens after a `-g` install, npm's global bin
folder is missing from PATH; `npm prefix -g` prints the folder whose `bin` belongs there.

From a checkout instead:

```sh
npm install
npm link                # puts `ccnav` on PATH
```

Or build a tarball once and install it anywhere:

```sh
npm pack                        # -> ccnav-1.0.0.tgz
npm install -g ./ccnav-1.0.0.tgz
```

`--install-shell` writes a function to the right file for your shell: the PowerShell `$PROFILE` on Windows, `~/.zshrc` for zsh (macOS default), `~/.bash_profile` (macOS) or `~/.bashrc` (Linux) for bash, and `~/.config/fish/functions/ccnav.fish` for fish. Running it again replaces the block rather than adding a second one.

New tabs (`t`) use Windows Terminal, iTerm2, WezTerm, kitty, GNOME Terminal or Konsole. Terminal.app gets a new window, because real tabs need Accessibility permission. On macOS the first new tab asks for permission to control the terminal; if it is refused, allow it again under System Settings → Privacy & Security → Automation.

On Windows, PowerShell 7 preserves forwarded arguments including quotes and shell characters. With the built-in Windows PowerShell 5.1 fallback, arguments containing quotes, shell characters or line breaks are rejected because its npm command shim cannot pass them safely.

## Agents

`ccnav agents` shows which of the three agents are installed, with their versions and where they
run from, and offers to install each missing one:

```
Agents on this machine:

  ◆ Claude Code  2.1.334 (Claude Code)                ~\AppData\Roaming\npm\claude.cmd
  ● Codex        codex-cli 0.172.0                    ~\AppData\Roaming\npm\codex.cmd
  ▲ Grok         not installed

grok is not installed. Install it now with "irm https://x.ai/cli/install.ps1 | iex"? (y/N)
```

It only runs when you ask, and it asks before each install. Answer `y` and ccnav runs that install;
answer `n` and nothing is installed. Without a terminal it just prints the install commands. The same
offer comes up when you resume a session, or start one, with an agent that is missing; the agent then
launches so you can sign in and finish its own setup.

| Agent | Installed with |
|---|---|
| Claude Code | `npm install -g @anthropic-ai/claude-code` |
| Codex | `npm install -g @openai/codex` |
| Grok | xAI's installer: `irm https://x.ai/cli/install.ps1 \| iex` on Windows, `curl -fsSL https://x.ai/cli/install.sh \| bash` on macOS and Linux |

Sessions are listed whether or not the agent that wrote them is still installed, so an old
machine's transcripts stay visible.

Grok's installer puts it in `~/.grok/bin` (or `$GROK_HOME/bin`), and ccnav counts Grok as
installed only from there, launching it by its full path. An unrelated npm package, `grok-cli`,
also installs a `grok` command, which runs Claude Code through a proxy; ccnav never runs that one,
and `ccnav agents` says when it is on PATH.

## Use

```
ccnav                  open the picker
ccnav --claude         only Claude Code sessions
ccnav --codex          only Codex sessions
ccnav --grok           only Grok sessions
ccnav --list           print sessions and exit
ccnav --json           print sessions as JSON and exit
ccnav --model opus     any other arguments are passed to the agent
ccnav here             new session in the current directory, running unattended
ccnav here --codex     the same, without being asked which agent
ccnav new myapp        new project: make <projects folder>/myapp, git init, start there unattended
ccnav refresh          update token and cost totals from changed transcripts, then print them
ccnav cost             print the totals from the last refresh
ccnav cost --since 7d  the same, for the last 7 days only (--daily adds a per-day table)
ccnav agents           which agents are installed; offers to install missing ones
ccnav sync             back up this machine's sessions to OneDrive so other machines list them
ccnav --version        print the installed version (also -v)
```

## Start one here

`ccnav here` ignores the session list entirely. It asks which agent, then starts a
**new** session in the current directory with that agent's permission prompts turned
off, so it runs unattended:

```
New session in /Users/you/project

  1) ◆ claude  claude --dangerously-skip-permissions
  2) ● codex   codex --dangerously-bypass-approvals-and-sandbox
  3) ▲ grok    grok --always-approve

Which agent? [1]
```

Pressing enter takes the first agent; a number or a name (`codex`, `cl`, `g`) picks one.
`ccnav here --claude`, `--codex` or `--grok` skips the question, and any other arguments go to
the agent (`ccnav here --claude --model opus`). The exact command is printed before it
runs, and ctrl-D at the prompt starts nothing.

What those flags mean is worth being clear about. Claude's
`--dangerously-skip-permissions` bypasses every permission check. Codex's
`--dangerously-bypass-approvals-and-sandbox` skips approvals *and* runs without a
sandbox — its own help calls it EXTREMELY DANGEROUS and intends it for environments
that are already sandboxed. Grok's `--always-approve` approves tool calls in general, but its deny rules and hooks
still apply, and its sandbox is off unless you turn it on. None of them confines the agent
to the directory you started in.
Codex removed `--full-auto` in 0.156, so the sandboxed middle ground is now spelled
`--ask-for-approval never --sandbox workspace-write` if you would rather edit
`src/providers/codex.mjs` to use that instead.

## Start a new project

`ccnav new myapp` makes a folder named `myapp` in your projects folder, runs `git init`
in it, and then does what `ccnav here` does there: asks which agent and starts it
**unattended**, with the same flags and the same warnings as above.

```
ccnav new                         asks for the name
ccnav new myapp --codex           skips the agent question; other arguments go to the agent
ccnav new --projects-dir ~/code   change the projects folder (on its own, just saves it)
```

The first `ccnav new` asks which folder to create projects in (enter takes `~/Apps`)
and saves the answer as `projectsDir` in `~/.ccnav/config.json` (or `$CCNAV_HOME/config.json`).
It never reuses a folder: if `myapp` already exists it stops, so `cd` there and use
`ccnav here` instead. The name has to be a single folder name that works on every OS, so
no `/ \ : * ? " < > |`, no trailing dot or space, and none of Windows' reserved names
(`CON`, `NUL`, `COM1` …). The folder is only made once the agent is chosen and installed,
so answering no or pressing ctrl-D leaves nothing behind. If git is missing, the folder is
made anyway and ccnav says that git init was skipped. With the `--install-shell` function,
your shell ends up in the new project when the agent exits.

| Key | Action |
|---|---|
| ↑ ↓ / j k, PgUp PgDn, g G | move |
| [ ] | jump to the previous / next directory |
| Tab | cycle agents: all → Claude → Codex → Grok |
| Enter | resume in its directory |
| t | resume in a new terminal tab (picker stays open) |
| f | fork (resume under a new session id) |
| n | new session in that directory, with the same agent |
| N | new project, as `ccnav new` (asks for the name and agent) |
| w | switch agent: continue the conversation in another agent (see below) |
| o | open the directory in Explorer, Finder or the Linux file manager |
| c | copy the session id |
| / | filter titles, paths, branches and prompts; Tab switches to full-transcript search |
| s | cycle sort: last used, created, size, context used, cost, directory name (sessions stay grouped by directory) |
| x | archive the selected session |
| X | archive every listed session not used in N days |
| a | show or hide Claude Desktop scratch sessions |
| m | show or hide other machines' sessions (after `ccnav sync` there) |
| S | setup screen: agents, versions, sessions and costs (see below) |
| ? | list every key (the footer only shows the common ones) |
| q / Esc | quit |

`◆` in cyan marks a Claude Code session, `●` in green a Codex one, `▲` in magenta a Grok one.

## Setup screen

`S` in the picker shows everything about the agents and ccnav itself in one place; `esc` goes back.

- **Agents**: for Claude Code, Codex and Grok, whether each is installed, its version and where it
  runs from, how many sessions and archived sessions it has, the disk they use, the oldest and newest
  session, and what they cost. A missing agent shows the command that installs it.
- **Usage**: cost and tokens for the last 7 days, the last 30 days and all time, in total and per
  agent, plus the top models of the last 30 days. These are the same numbers `ccnav cost` prints.
  `r` refreshes them in place, reading every transcript that changed, as `ccnav refresh` does.
- **ccnav**: where it keeps its files, the projects folder `ccnav new` uses, whether the shell
  function is installed (and in which file), and how many handoff files there are.

Versions and the shell function are checked in the background when the screen opens, so they show
"checking…" for a second or so. Nothing on this screen runs at picker start.

## Switch agent

`w` takes the selected session to another agent: Claude Code, Codex or Grok. When only one
other agent is installed it goes straight there; otherwise it asks which (`1`, `2`, or the
first letter; any other key cancels). None of them can resume another's sessions, so this is
a handoff, not a resume. ccnav writes the conversation out as text and starts a **new**
session in the chosen agent, in the same directory, with a first prompt telling it to read
that file and carry on:

```
Fix the flaky test - continuing a Claude Code session. Read `~/.ccnav/handoffs/claude-<id>-<time>.md`
for the conversation so far, then pick up where it left off.
```

The file has what you typed, the agent's replies, and one line per tool call (`Bash: npm test`).
It leaves out tool output, thinking, subagents and injected system text, so the new agent
learns the current state from the files, not from old output. Long conversations keep
the first prompt and the newest messages, up to about 100K characters (roughly 25K tokens).
The file says how many messages were left out and where the full transcript is. Handoff
files live in `~/.ccnav/handoffs/` (or `$CCNAV_HOME/handoffs/`), never in the project, so
they don't end up in a commit. Delete them whenever you like.

The new session starts with normal permission prompts. The original session is left
untouched, so you can switch back by resuming it. Arguments given to ccnav still go to the
agent, so `ccnav --model opus` then `w` on a Claude session passes `--model opus` to the
other agent, which won't know that model.

## Sync between machines

`ccnav sync` copies this machine's sessions into a sync folder and writes an index of them. ccnav on
every other machine that sees the same folder then lists them too, with the machine's name, so you no
longer have to remember which computer you did the work on.

```
ccnav sync --dry-run              what would be copied, how much, and where; copies nothing
ccnav sync                        copy what changed since the last sync, then update the index
ccnav sync --folder D:\Sync       use (and remember) another folder
ccnav sync --exclude Customers    never sync sessions whose folder contains "Customers" (remembered)
```

The folder defaults to `ccnav-sync` in your **personal** OneDrive (`%OneDriveConsumer%` on
Windows, `~/Library/CloudStorage/OneDrive-Personal` on a Mac); a work OneDrive is never picked on
its own. ccnav only writes files there and OneDrive uploads them, so a sync takes seconds and works
offline. It only runs when you run it.

```
ccnav-sync/machines/<machine>.json                    the index: every session on that machine
ccnav-sync/machines/<machine>/raw/<agent>/...         the session files, as under the agent's own folder
ccnav-sync/machines/<machine>/memory/<agent>/...      Claude's CLAUDE.md and memory files, Grok's memory
```

- It is a one-way backup. Each machine writes only its own folder, so machines never conflict, and
  nothing is ever deleted from it: an archived or deleted session keeps its last copy.
- Only files that changed are copied, each under a temporary name and then renamed, so OneDrive never
  uploads half a file. A file in use is skipped and tried again next time.
- What is copied: Claude transcripts with their subagent folders, Codex rollouts with their subagent
  rollouts, whole Grok session folders, and the memory files above. Codex's memory is a live SQLite
  database and is left out. Nothing from the agents' own settings or sign-in files is copied.
- The copies are the raw transcripts: everything the agents read and ran, including file contents,
  command output and anything secret that passed through a session. They cannot be redacted, so
  `--exclude` is the way to keep a folder's sessions off OneDrive.
- The machine name is saved on the first sync, so renaming a computer does not split its history.

The picker opens with this machine's sessions only; the header says how many from other machines
are hidden, and `m` shows or hides them. Shown, another machine's sessions are dimmed, with a
**MACHINE** column, and their folder
group says "not on this machine" when that folder does not exist here. They can be read but not
resumed, forked or archived from here. `w` continues one on this machine in any agent, its own
included: ccnav reads the backed-up transcript and starts a new session in the same folder (which has
to exist on this machine) with the conversation handed over, as for switching agents. The setup screen
(`S`) lists every machine that has synced, with its session count, last sync and cost.

## Where sessions come from

| | Claude Code | Codex | Grok |
|---|---|---|---|
| Files | `~/.claude/projects/<encoded-dir>/<id>.jsonl` | `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl` | `~/.grok/sessions/<encoded-dir>/<id>/` (a folder per session) |
| Override | `$CLAUDE_CONFIG_DIR` | `$CODEX_HOME` | `$GROK_HOME` |
| Title | `ai-title` record | `thread_name` in `~/.codex/session_index.jsonl`, else the first prompt | `generated_title` in the session's `summary.json` |
| Resume / fork | `claude --resume <id>` / `--fork-session` | `codex resume <id>` / `codex fork <id>` | `grok --resume <id>` / `--fork-session` |
| Hidden | subagent sidechain folders, Desktop scratch workspaces | subagent threads spawned by other sessions | subagent sessions (their `prompt_context.json` says `audience: subagent`) |

Only the first and last 256 KB of each transcript are read when listing, so a 21 MB session costs the same as a small one. Full-text search streams each file in full and can be cancelled while it runs.

Archived sessions move to `~/.claude/ccnav-archive/`, `~/.codex/ccnav-archive/` or `~/.grok/ccnav-archive/`, keeping the folders they had underneath (`<project>/` for Claude, `YYYY/MM/DD/` for Codex, `<encoded-dir>/` for Grok). A Grok session moves as a whole folder, together with its subagents' sessions, and one that Grok lists as open in `active_sessions.json` is not moved. Moving a file back restores it. Sessions used in the last 10 minutes are never archived, because they may still be open. Archiving a Codex session leaves its line in `session_index.jsonl`; that is harmless but not cleaned up.

## Context and cost

**CONTEXT** shows how full each session's context window was at its last request, for
example `187k 19%`. It comes from the end of the transcript, which ccnav reads anyway, so it
costs nothing extra. For Claude that is the request's input plus cache reads and writes, against
the model's window (1M for current models). For Codex it is the last request's input, against the
`model_context_window` that Codex records. For Grok it is the `contextTokensUsed` and
`contextWindowTokens` that Grok keeps in the session's `signals.json`.

**COST** is an estimate at API list prices, except where the agent records the cost itself (Grok). Working it out means reading every transcript in
full, so ccnav never does that on its own. Run it when you want fresh numbers:

```
ccnav refresh          read every transcript that changed since the last refresh
ccnav refresh --all    read them all again
ccnav cost             print the last totals without reading any transcripts
ccnav cost --since 7d  only usage from the last 7 days (or --since 2026-11-01)
ccnav cost --daily     add a cost-per-day table (both flags work with refresh too)
```

`refresh` prints the total, then breakdowns by agent, model and directory. It stores token counts
per session and per day (not dollars) in `~/.ccnav/usage.json`, or `$CCNAV_HOME/usage.json`. Prices are applied
when the numbers are shown, so a price change never needs a rescan. The picker and `--list`
read that file, and a `+` after a cost means the session has changed since the last refresh.

- Claude: each message is counted once, though Claude Code writes several records per message.
  Subagent transcripts count towards their session. Cache writes are split into 5-minute and
  1-hour writes, Haiku 5.5's prices for prompts over 100K tokens and fast mode are applied, and
  web searches are charged at $0.01 each.
- Codex: each model response is counted once. Subagent rollouts count towards the session that
  spawned them, and prompts over 272K tokens pay the higher rates.
- Grok: each completed turn records its tokens per model, subagents included, and newer versions
  also record what the turn cost (`costUsdTicks`, 10^10 to the dollar). That cost is used as is and
  marked `(reported)` in the by-model list. Older turns without it are priced like the other agents,
  which needs a price for the Grok model in `~/.ccnav/prices.json`; until then they are listed as
  not priced.
- Archived or deleted sessions stay in the total and are shown on their own line.
- Days are local calendar days, taken from each request's timestamp. Older Codex rollouts that only
  record running totals are put on the day of their last total. Totals saved by ccnav 1.2.1 or
  earlier have no days, so the first refresh after upgrading reads every transcript again. Sessions
  archived or deleted before then cannot be dated; `--since` and `--daily` leave them out and say how many.
- Prices date from 2026-10-30 (`PRICES` in `src/usage.mjs`). To add a model or override a
  price, put entries of the same shape in `~/.ccnav/prices.json`:
  `{ "gpt-7": { "input": 3, "output": 12, "cacheRead": 0.3 } }` (USD per million tokens).
- Not included: subscription billing (Pro, Max, ChatGPT plans charge differently), batch and
  regional pricing, and server-tool fees other than web search. A forked session repeats its
  parent's history, so that history can be counted twice.

## Troubleshooting

If a resumed session ignores the keyboard, or drops keys, set `CCNAV_DEBUG=1` before running
ccnav. Each launch appends two lines to `ccnav-debug.log` in your temp folder (`%TEMP%` on Windows,
`$TMPDIR` or `/tmp` elsewhere) recording ccnav's stdin state just before the agent starts. The
`after` line should show `destroyed=true`, meaning ccnav has stopped reading the terminal.

## Test

```sh
npm test                                                               # unit + UI tests, any OS
                                                                       # (on Windows, also a real-console handoff test)
docker run --rm -v "$PWD:/src:ro" node:24 bash /src/test/docker-e2e.sh # Linux install + zsh end-to-end
```
