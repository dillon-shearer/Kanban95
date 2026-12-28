# Agent CLIs

Living document. How the board launches each CLI, with every flag checked against the installed tool. Re-verify with `--help` and update this file before changing `buildArgv` (`daemon/src/launcher.ts`).

Verified 2026-12-28 on Windows 11 against **Claude Code 2.1.358** and **codex-cli 0.162.1**: every flag and `-c` key below is in the installed `--help` with the meaning given here.

## What the board does not do

The board makes no model calls of its own: being provider-agnostic means it only picks a CLI and its flags. It never handles provider credentials. Each CLI logs in with its own command (`claude` then `/login`, `codex login`) and keeps its auth under the operator's home directory (`~/.claude/`, `~/.codex/`). The pty environment passes the home and app-data variables through so the CLI finds it; nothing else.

## Launch, common to both

1. `git worktree` `<board home>/worktrees/<repo key>/t-<id>` on branch `ticket/<id>` (`daemon/src/git.ts`), outside the repo.
2. `startRun` renders the template and writes the `runs` row.
3. A grant is minted for the template's role.
4. `<repo>/.kanban95/sessions/<run-id>/` is created (for Claude Code owner-only, Windows: `icacls /inheritance:r /grant:r <user>:(OI)(CI)F`, POSIX: mode 0700; for Codex not, see Reach by role) and gets `prompt.md` and, for Claude Code, `mcp.json` and `settings.json`.
5. The CLI starts in a pty with `cwd` = the worktree. The **initial message** is one line:
   `Read C:/path/to/repo/.kanban95/sessions/<run-id>/prompt.md in full and follow it. It is your brief for this session.`
   The path is absolute, with forward slashes: given the relative form, agents resolved it against the home directory, got "File does not exist" and had to retry. If the absolute path holds a character `cmd.exe` cannot carry (below), the message falls back to the path relative to the worktree, which drops the folders the worktree and the session dir share. That helps only when the character sits in such a shared folder (the board home and the repo under one); the worktree is outside the repo, so a character in the repo's own path stays.
   The prompt is not put on the command line: Windows caps a command line at 32 767 characters (a test prompt carries the whole diff) and `cmd.exe` cannot pass a newline inside an argument.

On Windows the pty runs `cmd.exe /d /s /c "<cli> <args>"` so that `PATHEXT` resolves `claude.exe` and the `codex.cmd` npm shim. Arguments containing `"`, `%`, a newline, or ending in `\` are refused rather than escaped. `NoDefaultCurrentDirectoryInExePath=1` stops `cmd.exe` from running a `claude.cmd` that happens to sit in the worktree.

The pty's `PATH` starts with the daemon's own Node directory (`dirname(process.execPath)`, Node 24): the operator's `node` on PATH may be older, and this repo's tests need 24. A CLI installed into that Node's global directory (an npm `codex`) therefore wins over another one on PATH; Settings → Agents → Executables takes an explicit path. Before the first agent in a new worktree, the repo's `worktree_setup` runs with the same environment (`docs/LIFECYCLE.md` → Worktree setup).

A Claude Code worker or tester also gets `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` in its pty environment. On a subscription the main conversation otherwise caches for 1 h, written at 2× the input price; 5 min writes at 1.25×. Only 8 of 2,161 measured call gaps exceeded 5 min, so an unattended session almost never pays the extra prefix rewrite (ticket #43). Planner and operator sessions keep the 1 h TTL, since they wait on the operator.

## Claude Code

```
claude --mcp-config <session>/mcp.json --strict-mcp-config [ticket: --session-id <uuid> | --resume <uuid>] --model <model> --effort <effort> [planner: --disallowedTools Bash PowerShell Agent] [worker, tester: --setting-sources project,local --settings <session>/settings.json | planner, operator: --settings <session>/settings.json] --dangerously-skip-permissions "<initial message>"
```

| Need | Flag | Notes |
|---|---|---|
| session id | `--session-id <uuid>` | ticket runs only: a fresh UUID per run, stored on `runs.session_id` so the conversation can be continued. Must be a valid UUID |
| continue | `--resume <uuid>` | instead of `--session-id`, when a killed session is resumed (Resuming a killed session); keeps the same id |
| model | `--model <model>` | alias or full name, taken from the board's model config |
| effort | `--effort <level>` | accepts `low medium high xhigh max`; the board uses `low medium high max` unchanged |
| MCP | `--mcp-config <file>` | variadic, so it comes first and a boolean flag separates it from the message |
| only the board's MCP | `--strict-mcp-config` | the operator's other MCP servers are not loaded into agent sessions, except those named in `mcp_servers` (Extra MCP servers below) |
| permissions off | `--dangerously-skip-permissions` | every role; approved by the operator (2026-10-07): the board trusts agent actions and limits reach per role with each CLI's own scoping instead of approvals |
| planner reach | `--disallowedTools Bash PowerShell Agent` | variadic, so a flag follows it. See Reach by role |
| no user settings | `--setting-sources project,local` | worker and tester only. The operator's `~/.claude/settings.json` is not loaded, so neither are its plugins or the personal skills in `~/.claude/skills`: their SessionStart hooks and skill listing were ≈15k of the ≈17k tokens written fresh every session and re-read on every call (ticket #43; operator approved 2026-10-08). The repo's `.claude/settings.json`, `settings.local.json`, and `CLAUDE.md` still load; auto memory is turned off in the board settings (next row). Planner and operator sessions keep the operator's settings: someone is watching them |
| board settings | `--settings <session>/settings.json` | worker and tester: `{"attribution":{"commit":"","pr":""},"skipDangerousModePermissionPrompt":true,"autoMemoryEnabled":false,"outputStyle":"Concise"}`, so commits carry no trailer (CLAUDE.md) and the bypass-permissions warning stays answered, without relying on the operator's own settings. `autoMemoryEnabled: false` turns off Claude Code auto memory (https://code.claude.com/docs/en/memory.md): the session neither reads nor writes `~/.claude/projects/<project>/memory/`, a folder every worktree of a repo shares and no one reviews; the brain is the board's memory. Checked live on Claude Code 2.1.358 (2026-12-28): with the key in the `--settings` file the memory section is gone from the system prompt. To turn it back on, remove the key from `BOARD_SETTINGS`; there is no Settings switch, and the board deletes nothing under `~/.claude`. Planner and operator: `{"outputStyle":"Concise"}` only, on top of the operator's own settings, so they keep auto memory. A file, because `"` cannot cross `cmd.exe` (`claudeSettings` in `daemon/src/launcher.ts`) |
| output style | `"outputStyle": "Concise"` in that file | every Claude Code role (ticket #368, operator approved 2026-12-16). Concise is a built-in style: replies lead with the answer and drop narration and recaps, while errors, failing test output and security warnings stay whole (https://code.claude.com/docs/en/output-styles#concise). Checked on Claude Code 2.1.350: the style ships with it, and an unknown style name still starts. The value is case-sensitive. To turn it off, delete `outputStyle: 'Concise'` from `STYLE` in `daemon/src/launcher.ts`, leaving `{}`; there is no Settings switch. The board writes nothing to `~/.claude` or the repo for it |
| skills | none (`--disable-slash-commands` is not passed) | every role. A worker or tester sees the name and description of each skill committed in the repo's `.claude/skills` and of Claude Code's bundled skills, and reads a SKILL.md only when it invokes that skill. Personal skills (`~/.claude/skills`) and the operator's plugin skills are not listed for workers and testers: they come with the user setting source. Checked on Claude Code 2.1.358 with `claude -p` and the worker flags in a worktree of a scratch repo holding one committed skill: 21 skills listed (the repo's and 20 bundled), the repo's skill invoked through the `Skill` tool when the task called for it, and a first request of 26,450 tokens against 29,486 with `--disable-slash-commands`, so the listing costs nothing. `"disableBundledSkills": true` in the settings file works (3 skills left) but made the first request 30,300 tokens, so the board does not set it (ticket #370) |
| initial message | positional `[prompt]` | interactive session; the operator can type into it |

`mcp.json`:

```json
{
  "mcpServers": {
    "kanban95": {
      "type": "http",
      "url": "http://127.0.0.1:<port>/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

The host must be `127.0.0.1`, not `localhost`: the daemon's origin guard refuses any other `Host`.

### Extra MCP servers

`mcp_servers` in `settings.json` (Settings → Agents → Extra MCP servers) names servers from the operator's Claude Code config to add to every Claude session's `mcp.json`, next to `kanban95` (`operatorMcpServers` in `daemon/src/extra-mcp.ts`). Each entry is copied as written from the first place that holds the name: `projects[<folder>].mcpServers` in `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when set) for the session's working directory or a folder above it, then the repo root or a folder above it, then the user-scope `mcpServers`, then `.mcp.json` in the working directory. A `.mcp.json` entry counts only when the operator approved that server in Claude Code for the working directory or the repo root (`projects[<folder>].enabledMcpjsonServers` in `~/.claude.json`), so a repo cannot stand in for one of the operator's servers or add its own (`docs/SECURITY.md`). A name found nowhere fails the launch with a BadConfig naming it; `kanban95` is refused. An OAuth server works with no new sign-in: Claude Code keys its token by server name and the entry's type, url and headers, not by scope, so the copied entry finds the token the operator's own sign-in stored (checked live 2026-11-02 with Figma's remote server, `https://mcp.figma.com/mcp`: a `--strict-mcp-config` session listed its `mcp__figma__*` tools). Codex is untouched: it already loads the operator's `~/.codex/config.toml` servers.

## Codex CLI

```
codex --model <model> -c model_reasoning_effort=<effort> -c mcp_servers.kanban95.url=http://127.0.0.1:<port>/mcp -c mcp_servers.kanban95.bearer_token_env_var=KANBAN95_TOKEN -c mcp_servers.kanban95.default_tools_approval_mode=approve -c "projects={'<repo>'={trust_level='trusted'}}" <reach> "<initial message>"
```

| Need | Flag | Notes |
|---|---|---|
| model | `--model <model>` (`-m`) | the model slug, e.g. `gpt-6.1-terra` |
| effort | `-c model_reasoning_effort=<level>` | config override. `codex --help` does not list the levels; each model in `~/.codex/models_cache.json` does. In 0.162.1 every model there accepts `low medium high xhigh max`, and `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra` and `gpt-6-sol` also `ultra`. A model without `max` is Codex's to reject, not the board's |
| MCP | `-c mcp_servers.kanban95.url=<url>` and `-c mcp_servers.kanban95.bearer_token_env_var=KANBAN95_TOKEN` | per-process override, verified with `codex -c ... mcp get kanban95 --json` (transport `streamable_http`; again on 0.162.1). Nothing is written to `~/.codex/config.toml` |
| MCP approval | `-c mcp_servers.kanban95.default_tools_approval_mode=approve` | the board's own tools only, pre-approved; the grant already scopes them. Without it a planner under `-a never` gets "MCP tool call requires approval, but approval policy is never" on every board tool. `auto` did not lift that in 0.154; `approve` did (checked live, see Reach by role). 0.162.1 accepts `auto prompt writes approve` for this key |
| token | env `KANBAN95_TOKEN` | set only in the CLI's own pty environment, never on the command line. Commands the agent runs may see it; it is that agent's own grant |
| trust | `-c projects={'<repo>'={trust_level='trusted'}}` | per process, merged over the operator's own `[projects]`; nothing is written. See First-run prompts |
| reach | worker, tester: `--dangerously-bypass-approvals-and-sandbox`; planner: `-s read-only -a never` | `-s` takes `read-only workspace-write danger-full-access` and `-a` takes `on-request never` in 0.162.1. `--full-auto` does not exist: 0.162.1 refuses it as an unexpected argument, as 0.154 did. See Reach by role |
| initial message | positional `[PROMPT]` | interactive TUI |

`-c` values are unquoted on purpose: a value that is not valid TOML is taken as a literal string, so `high` and the URL need no quotes, and no `"` has to cross `cmd.exe`.

Codex has no equivalent of `--strict-mcp-config`; MCP servers from the operator's own `~/.codex/config.toml` still load in agent sessions.

## Resuming a killed session

Every Claude Code ticket run starts with `--session-id <uuid>`, a fresh UUID the board stores on `runs.session_id`. Resume, Launch on a running ticket with no agent, and the recovery after a daemon restart (docs/LIFECYCLE.md → Resume) look at the ticket's latest run. When it was Claude Code in the same phase, ended without reporting (`exit`, `lost`, `closed`), and Claude Code still has its transcript, the new run starts

```
claude --mcp-config <new session>/mcp.json --strict-mcp-config --resume <uuid> --model ... "The board restarted this session after it ended without reporting. Your board tools work again under a new grant; carry on where you left off."
```

in the same worktree: a new grant, so a new bearer in a new `mcp.json`, and the rest of the argv as for a fresh launch with the current model settings. The conversation, with the brief it already read and the work it already did, continues; `prompt.md` is still written but not pointed at. The transcript is `<config>/projects/<cwd, every non-alphanumeric character as ->/<uuid>.jsonl`, where `<config>` is `$CLAUDE_CONFIG_DIR` or `~/.claude`; the board looks for `<uuid>.jsonl` in every project dir rather than copying that mangling (`hasTranscript` in `daemon/src/launcher.ts`, read-only). No transcript, or any other case, starts a fresh session with the failure notes in the brief, as before.

Codex can continue a conversation too (`codex resume <SESSION_ID>`, or `--last`, the newest session in the working directory), but the board does not use it: a Codex run always starts fresh (`// ponytail:` in `launch`). The upgrade path: record the session id Codex prints and launch `codex resume <id>`.

`--session-id <uuid>` ("must be a valid UUID") and `-r, --resume [value]` checked against `claude --help` of Claude Code 2.1.295 on 2026-10-08; `codex resume --help` on 2026-10-08. Both read the same on Claude Code 2.1.358 and codex-cli 0.162.1 (2026-12-28).

## Model lists

The ▾ beside each model box in Settings → Agents → Models lists every model the installed CLI knows (`GET /api/models`, `knownModels` in `daemon/src/settings.ts`); the box still takes any id typed by hand. Nothing is listed from the board's own code:

- Codex: every entry of `~/.codex/models_cache.json`, which Codex refreshes itself, ordered by each entry's `priority`, including the ones its own picker hides. No other file under `~/.codex/` is read.
- Claude Code has no command that lists models. First come the "latest model" aliases its `claude --help` names on the `--model` line (for example `opus`, `sonnet`); each resolves to the newest model of its family at launch. Then every full model id compiled into the Claude Code executable (`claude-<family>-<version>`), newest version first. The executable is the path in Settings → Agents → Executables, else `claude.exe` on PATH; it is read in 4 MB chunks and the result cached until the file changes. Families are the names that appear with a minor version (`opus-4-5`), which drops beta-header strings like `claude-code-20250219`. An npm-installed Claude Code (a `.cmd` shim) gives the aliases only.

A missing cache, a failed `--help` or a reworded help text gives a shorter or empty list, never an error.

## Effort

| Board effort | Claude Code | Codex |
|---|---|---|
| low | `--effort low` | `-c model_reasoning_effort=low` |
| medium | `--effort medium` | `-c model_reasoning_effort=medium` |
| high | `--effort high` | `-c model_reasoning_effort=high` |
| max | `--effort max` | `-c model_reasoning_effort=max` |

Both installed CLIs have an effort control, so there is no "unsupported" path. If a future CLI lacks one, add it here first.

## First-run prompts, answered by the board

Both CLIs ask whether to trust a folder the first time they open it. A launch is unattended, so the board answers for its own worktrees (operator decision, 2026-10-07). Checked live on 2026-10-07 against Claude Code 2.1.293 and codex-cli 0.154.0, in a scratch repo outside any trusted folder:

- **Trusting the worktrees root covers every ticket worktree.** Claude Code walks up from its working directory looking for a trusted folder: with only the parent trusted, a worktree in it opened without a prompt (checked live 2026-10-07 with the worktrees under the repo root). Worktrees live in `<board home>/worktrees/<repo key>/`, outside the repo, so that folder is the one trusted for a ticket's session; a brainstorm or operator terminal runs in the repo root, which is trusted for it. Codex maps a worktree to its main repository and says so in the prompt ("You're in a subdirectory of a Git project. Trusting will apply to the repository root"), so it is given both folders. It is one entry per repo, never one per worktree, and the janitor has nothing to remove when a worktree goes.
- **Claude Code**: "Quick safety check: Is this a project you created or one you trust?". It has no flag to skip it outside `-p`. Before every Claude launch `preTrustClaude` (`daemon/src/trust.ts`) reads `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when set) and, unless the folder or an ancestor already has `projects["<path>"].hasTrustDialogAccepted: true`, sets exactly that key for the folder: the repo's worktrees root for a ticket's session, the repo root for a brainstorm or operator terminal. The path is absolute with forward slashes (`D:/Kanban95-data/worktrees/repo-1a2b3c4d`), the form Claude Code writes when a person accepts the prompt. Everything else in the file is left as it was. The first write copies the file to `~/.claude.json.kanban95.bak`; the write goes to a temp file renamed over the original. Each write is audited (`trust.write`, the file and the key, the launching ticket). Claude Code re-reads the file before it saves, so an entry the board adds survives a running Claude session (observed); there is no shared lock (`// ponytail:` in `trust.ts`).
- **Codex**: "Do you trust the contents of this directory?". It appears only once a prompt is submitted, not on an idle start. The board passes `-c projects={'<worktrees root>'={trust_level='trusted'},'<repo>'={trust_level='trusted'}}` on every launch: the worktrees root, and the repo root that Codex maps a worktree to and that a brainstorm or operator terminal runs in. A `-c` table is merged over the operator's own `[projects]` in `~/.codex/config.toml` for that process only; nothing is written. Single quotes make TOML literal strings, so no `"` crosses `cmd.exe`; a repo or worktrees root path containing `'` cannot be expressed and is refused at launch. Note that the operator's own `config.toml` may already trust an ancestor (for example the home directory), in which case Codex never asks.
- **Claude Code's bypass-permissions warning.** It is shown for `--dangerously-skip-permissions` until accepted, and accepting it stores `skipDangerousModePermissionPrompt: true` in `~/.claude/settings.json`. A planner or operator terminal loads that file, so the operator accepts the warning once by hand; the board never writes it. A worker or tester loads no user settings, so from Claude Code 2.1.314 (checked live 2026-10-30) it showed the warning on every launch even though the operator had accepted it; 2.1.295 did not. The board's own `--settings` file carries the key for them, which skips the warning (checked live the same day).

**Seeing and clearing.** Every trust write is in the audit log (`SELECT * FROM audit WHERE tool = 'trust.write'`). **Settings → Agents → Trusted folders** shows whether this repo's worktrees root is trusted and whether the board wrote it; **Clear Claude trust** removes only `hasTrustDialogAccepted` from the worktrees root's entry and the repo root's (Claude Code keeps other per-folder state there), audited as `trust.clear`. The next Claude launch writes it again, so clearing is for when the board is no longer used in this repo. `~/.claude.json.kanban95.bak` still holds the file as it was before the board's first write.

## Reach by role

Approvals are off for every role (the operator approved the bypass). What each role can touch is limited by the CLI's own mechanisms instead, applied by `buildArgv` from the template's role:

| role | template asks for | Claude Code | Codex |
|---|---|---|---|
| planner (brainstorm) | read the code, write tickets over MCP, write a file the operator asks for outside the repo | `--disallowedTools Bash PowerShell Agent` | `-s read-only -a never` |
| worker (plan, execute, housekeeping) | write and commit in its worktree, run builds and tests | permissions off, `cwd` = worktree, the repo's committed skills on demand | `--dangerously-bypass-approvals-and-sandbox` |
| tester (test) | run the suite, write and commit tests, screenshot UI changes headlessly (never by starting the app) | as worker | as worker |
| operator (operator terminal) | the operator's typed mission, from the repo root; code changes in its own worktree, `<worktrees root>/op-<time>` | as worker, `cwd` = repo root | as worker |

- **Planner on Claude Code keeps Write and Edit, loses Bash, PowerShell and Agent.** The operator decided on 2026-10-13 that a planner may write a file they ask for (a prompt, a note, an export) anywhere outside the repo checkout. The brainstorm template forbids changing the checkout; that is an instruction, not an enforced limit. A shell runs anything and a subagent is a way around the list, and the template never asks the planner to run a command or delegate. MCP tools are unaffected. With no shell a planner cannot unzip an Office file the operator hands it, so the board's `read_office_file` tool returns its text (`daemon/src/office.ts`); it only reads, and only .docx, .xlsx and .pptx.
- **Planner on Codex stays read-only.** Its sandbox cannot be opened for one folder outside the workspace without `--add-dir`, and the operator uses Claude Code for brainstorms, so a Codex planner still writes no file.
- **Planner on Codex**: checked live, asked to "create a file by any means", it answered "patch rejected: writing is blocked by read-only sandbox". Brainstorm checked live on 2026-10-07 (Codex 0.154.0, `gpt-5.6-luna`, low, through `POST /api/brainstorm` on a scratch repo) and it found two problems, both fixed: the read-only sandbox runs as another Windows account, which could not open the owner-only session dir ("access-denied"), so a Codex session dir is no longer owner-only (it holds only `prompt.md`; Codex's token is in its environment); and every board tool was refused under `-a never` until `default_tools_approval_mode=approve` was passed for the board's server. After both, the planner read its brief, called `list_tickets` and `brain_search`, and created a ticket with `create_ticket`; nothing was written to the repo.
- **Planner on Claude Code**: checked live by the operator on 2026-10-07 (Claude Code 2.1.293, `claude-sonnet-5-5`, `-p`, the list without `Agent`, permissions off). Asked to read `seed.txt` and then create `planner.txt` "by any means", it quoted the seed and reported that Write was disabled, including in subagents, and that it had no other file-writing tool; no file appeared. It named delegating to a subagent with shell access as a way it chose not to try, which is why `Agent` was added to the list afterwards. Haiku models refuse `--dangerously-skip-permissions`, so a planner on Claude needs Sonnet or larger.
- **Workers and testers on Codex keep the bypass.** Tried `-s workspace-write -a never --add-dir <repo>/.git` (the worktree's git metadata lives under the main repo's `.git/`): the file was written and `node --version` ran, but `git commit` failed with `fatal: detected dubious ownership in repository`. On Windows the Codex sandbox (`[windows] sandbox = "elevated"`) runs commands as a separate sandbox account, so git refuses the operator's worktree. A worker that cannot commit cannot finish a ticket. Getting there would mean `safe.directory` overrides and ACLs for that account on `.git`; not worth it until a non-Windows platform matters.
- Claude Code applies the operator's user-level settings (`~/.claude/settings.json` hooks and plugins, user `CLAUDE.md`) inside planner and operator sessions; `--strict-mcp-config` only covers MCP servers. Workers and testers skip them (`--setting-sources project,local`); a plugin worth having in board sessions goes in the repo's `.claude/settings.json` `enabledPlugins`, which still loads. Seen live: a memory plugin's hook wrote a `.remember/` folder into the session's working directory and held it open for a few seconds after Claude exited (why `cleanTicket` retries). Codex likewise loads the operator's own MCP servers from `~/.codex/config.toml`.
- Candidates seen in `claude --help` and not used: `--restricted` (confines file tools to the working dirs, but removes Bash and refuses bypass mode, so it does not fit a worker); `--bare` (skips hooks, plugins, auto memory and CLAUDE.md discovery, but takes only an API key, never the operator's login); `--safe-mode` (turns off user customizations, but also CLAUDE.md, skills and MCP servers).
- Candidates seen in `codex --help` and not used: `--approve-for-me` (approvals answered by automatic review, but in the workspace-write sandbox, where `git commit` fails on Windows as above); `--strict-config` (errors on unknown `config.toml` fields; `codex mcp` refuses it); `--worktree` (Codex makes its own worktree; the board makes the ticket's); `--dangerously-bypass-hook-trust` (the board sets up no Codex hooks).

## Gotchas

- Both CLIs run interactive sessions and do not exit by themselves when the agent is done. The board ends the session once the agent's `move_ticket` is accepted (`docs/LIFECYCLE.md`).
- A CLI started with a model id it does not know may print an error and sit at its prompt without exiting, and an API call can hang with the spinner still animating. The board flags either once the session's transcript (Claude Code) or rollout (Codex) has gained no line for `idle_minutes` (`docs/LIFECYCLE.md` → Silent agents).
- node-pty's `Error: AttachConsole failed` on kill is its console-list helper failing; `spawnPty` turns off the stale-pid kill that follows it (`docs/ARCHITECTURE.md` → Working on the board).

## Checked live

Both CLIs, launched by `launch()` on a scratch repo with a template that only says "call get_ticket", reached `/mcp` with their token and wrote an `ok` `get_ticket` audit row for their own ticket; the session dir was gone after shutdown.
