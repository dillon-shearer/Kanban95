// Launches an agent CLI on a ticket: worktree, run row, grant, session dir, argv, pty. Tears it all down on exit or revoke.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { IPty } from 'node-pty';
import { buildContext, startRun } from './context.js';
import { createWorktree, git, unlinkLinks, worktreePath, worktreesRoot } from './git.js';
import { mint, revoke, type Role } from './grants.js';
import { mark, who } from './memlog.js';
import { saveOutput } from './output.js';
import { childEnv, cmdSafe, lastLines, spawnPty } from './pty.js';
import { fill, loadTemplate, TEMPLATES, type TicketTemplate } from './templates.js';
import { BadConfig, localHome, readConfig, repoKey, type Cli, type Effort } from './settings.js';
import { operatorMcpServers } from './extra-mcp.js';
import { preTrustClaude } from './trust.js';

/** Codex reads the bearer token for the board's MCP server from this variable; it is set only in the CLI's own environment. */
const TOKEN_ENV = 'KANBAN95_TOKEN';
// ponytail: a grant outlives its session by at most 24 h; in practice teardown revokes it when the pty exits.
const GRANT_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * Claude Code tools a planner loses. It keeps Write and Edit so it can save a file the operator asks for outside the repo;
 * the brainstorm template forbids touching the checkout. Bash and PowerShell go, since a shell runs anything, and Agent,
 * since a subagent is a way around the list (the live check's agent named it).
 */
const PLANNER_DENY = ['Bash', 'PowerShell', 'Agent'];

/** Workers and testers run without the operator at the keyboard; planner and operator sessions are interactive. */
const unattended = (role: Role) => role === 'worker' || role === 'tester';
const BOARD_SETTINGS = { attribution: { commit: '', pr: '' }, skipDangerousModePermissionPrompt: true, autoMemoryEnabled: false };
const STYLE = { outputStyle: 'Concise' };
export const claudeSettings = (role: Role) => (unattended(role) ? { ...BOARD_SETTINGS, ...STYLE } : STYLE);
/** The initial message of a resumed Claude Code session, in place of the brief: the conversation already holds it. */
export const RESUME_MESSAGE = 'The board restarted this session after it ended without reporting. Your board tools work again under a new grant; carry on where you left off.';

export interface ArgvIn {
  cli: Cli;
  role: Role;
  /** The main repo root and its worktrees root (`worktreesRoot`): Codex is told per process that both are trusted (docs/CLIS.md). */
  repo: string;
  wtRoot: string;
  model: string;
  effort: Effort;
  promptPath: string;
  /** Claude Code: the session's mcp.json (URL + bearer header). */
  mcpConfigPath: string;
  /** Claude Code: the session's settings file (`claudeSettings`); for workers and testers it replaces the operator's user settings. */
  settingsPath: string;
  /** Codex: the daemon's /mcp URL, passed as a per-process config override. */
  mcpUrl: string;
  cwd: string;
  /** Claude Code: the conversation's id, chosen at launch (`--session-id`), or the killed one to continue when `resume` is set. */
  sessionId?: string;
  resume?: boolean;
}

/**
 * The exact command line per CLI, flags verified against the installed `--help` (docs/CLIS.md).
 * The initial message points at prompt.md instead of carrying it: Windows caps a command line at 32 767 characters
 * (a test prompt holds the whole diff) and cmd.exe cannot pass a newline inside an argument.
 * Reach is limited by role, not by approvals: a planner cannot write files; workers, testers and the operator run with permissions off.
 */
export function buildArgv(a: ArgvIn): string[] {
  // Absolute: given the relative form, agents resolved it against the home directory and had to retry (12 sessions, ticket #81).
  // A path cmd.exe cannot carry (docs/CLIS.md) keeps the relative form, which drops the folders the worktree and the repo share,
  // where such a character may sit.
  const abs = resolve(a.promptPath);
  const brief = `Read ${(cmdSafe(abs) ? abs : relative(a.cwd, abs)).replaceAll('\\', '/')} in full and follow it. It is your brief for this session.`;
  const planner = a.role === 'planner';
  switch (a.cli) {
    case 'claude':
      // --mcp-config and --disallowedTools are variadic, so each is followed by another flag, never by the message.
      // An empty model (an operator terminal with no operator row in models.json) runs the CLI's own default model.
      // Workers and testers load no user settings, so none of the operator's plugin hooks or personal skills, which cost ~15k
      // tokens on every call (ticket #43, operator approved). The repo's committed .claude/skills stay on, read only when invoked.
      return ['claude', '--mcp-config', a.mcpConfigPath, '--strict-mcp-config',
        ...(a.sessionId ? [a.resume ? '--resume' : '--session-id', a.sessionId] : []), ...(a.model ? ['--model', a.model] : []), '--effort', a.effort,
        ...(planner ? ['--disallowedTools', ...PLANNER_DENY] : []),
        ...(unattended(a.role) ? ['--setting-sources', 'project,local', '--settings', a.settingsPath] : ['--settings', a.settingsPath]),
        '--dangerously-skip-permissions', a.resume ? RESUME_MESSAGE : brief];
    case 'codex': {
      // Unquoted -c values fail TOML parsing and are taken as literal strings, which keeps `"` out of the cmd.exe line.
      // The trust table's keys are TOML literal strings, which cannot hold a single quote.
      const quote = [a.wtRoot, a.repo].find((p) => p.includes("'"));
      if (quote) throw new Error(`cannot pre-trust a path containing ' for Codex: ${quote}`);
      // Workers and testers keep the bypass: under -s workspace-write Codex on Windows runs commands as a sandbox account
      // and git refuses the worktree ("dubious ownership"), so an agent could not commit (docs/CLIS.md).
      return ['codex', ...(a.model ? ['--model', a.model] : []), '-c', `model_reasoning_effort=${a.effort}`,
        '-c', `mcp_servers.kanban95.url=${a.mcpUrl}`, '-c', `mcp_servers.kanban95.bearer_token_env_var=${TOKEN_ENV}`,
        // The board's own tools are pre-approved (`approve`; `auto` still asks); the grant already scopes them. Without this a
        // planner under -a never is refused every MCP call ("requires approval, but approval policy is never"; checked live).
        '-c', 'mcp_servers.kanban95.default_tools_approval_mode=approve',
        '-c', `projects={'${a.wtRoot}'={trust_level='trusted'},'${a.repo}'={trust_level='trusted'}}`,
        ...(planner ? ['-s', 'read-only', '-a', 'never'] : ['--dangerously-bypass-approvals-and-sandbox']), brief];
    }
  }
}

export interface Session {
  /** The key in `sessions` and in `/pty/<key>`: the run id, or minus the grant id for a brainstorm or operator terminal (no ticket, so no run). */
  key: number;
  runId: number | null;
  grantId: number;
  ticketId: number | null;
  role: Role;
  /** For the terminal title: the run's phase (`brainstorm` or `operator` for a session without a ticket) and model. */
  phase: string;
  model: string;
  cli: Cli;
  cwd: string;
  /** Claude Code's conversation id; Codex has none the board knows (`transcriptSize`). */
  sessionId?: string;
  /** Date.now() at spawn. */
  started: number;
  /** Set by the lifecycle when it ends the session after the agent reported (a move_ticket); its exit is then expected. */
  outcome?: string;
  /** The pty's exit code, once it has exited. */
  exitCode?: number;
  dir: string;
  pty: IPty;
  scrollback: () => string;
  /** Set by killSession when the kill may have missed a CLI still starting (reapOrphans); `done` waits for it. */
  reaped?: Promise<void>;
  /** Resolves once the run row is written, the grant revoked, the session dir gone and any orphan reaped. */
  done: Promise<void>;
}

/** Live sessions by key. */
export const sessions = new Map<number, Session>();
export const sessionsOf = (ticketId: number) => [...sessions.values()].filter((s) => s.ticketId === ticketId);

const sessionDir = (repo: string, key: number) => join(repo, '.kanban95', 'sessions', String(key));

export const tempRoot = (repo: string) => join(localHome(), 'tmp', repoKey(repo).replace(/[^A-Za-z0-9._-]/g, '_'));

function makeTemp(repo: string, name: string) {
  const dir = join(tempRoot(repo), name);
  mkdirSync(dir, { recursive: true });
  return { dir, env: { TEMP: dir, TMP: dir, TMPDIR: dir } };
}

export const deletingTemp = new Set<string>();

export async function removeTempDir(repo: string, dir: string): Promise<string | undefined> {
  let gone = dir;
  try {
    const aside = `${dir}.del-${randomUUID().slice(0, 8)}`;
    try {
      renameSync(dir, aside);
      gone = aside;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    }
    deletingTemp.add(gone);
    unlinkLinks(repo, gone);
    await rm(gone, { recursive: true, force: true });
  } catch (e) {
    return (e as Error).message;
  } finally {
    deletingTemp.delete(gone);
  }
}

/** Owner-only: mode 0700 on POSIX; on Windows inheritance is cut and only the current user is granted access. */
function privateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', `${userInfo().username}:(OI)(CI)F`], { stdio: 'ignore' });
  }
}

type Daemon = { db: DatabaseSync; brain: DatabaseSync; repo: string; port: number; onExit?: (s: Session) => void };
/** `path`: the operator's configured executable for the CLI (Settings); the bare name, resolved through PATH, when unset. */
type RunSettings = { cli: Cli; model: string; effort: Effort; path?: string };

/** How many of the setup command's last output lines a failure note quotes. */
const SETUP_TAIL = 20;
const SETUP_TIMEOUT_MS = 15 * 60 * 1000;

type Setup = { child?: ChildProcess; stop?: () => void; cancelled: boolean; closed: Promise<void>; started_at: string; out: string; shown: string; watchers: Set<(d: string) => void> };
const setups = new Map<number, Setup>();

export class SetupCancelled extends Error {}

export const settingUp = (ticketId: number) => setups.get(ticketId)?.cancelled === false;

/** How many of the setup command's last output lines the `setting up` badge shows while it runs. */
const SETUP_LIVE = 3;

/** A running setup for GET /api/runner: when it started and its last few output lines, so a long `npm ci` does not look hung. */
export const setupProgress = (ticketId: number) => {
  const s = setups.get(ticketId)!;
  return { ticket_id: ticketId, started_at: s.started_at, output: lastLines(s.out, SETUP_LIVE).join('\n') };
};

export function watchSetup(ticketId: number, on: (d: string) => void) {
  const s = setups.get(ticketId);
  if (!s) return undefined;
  s.watchers.add(on);
  return { text: s.shown, closed: s.closed, off: () => s.watchers.delete(on) };
}

export function cancelSetup(ticketId: number): Promise<void> {
  const s = setups.get(ticketId);
  if (!s) return Promise.resolve();
  if (!s.cancelled) {
    s.cancelled = true;
    if (s.child) void killTree(s.child);
    s.stop?.();
  }
  return s.closed;
}

/**
 * Creates the ticket's worktree and runs the repo's `worktree_setup` command in it once (`npm ci` for this repo), in the same
 * environment an agent gets. Null when there is nothing to run: no command, or it already succeeded in this worktree (a
 * marker in the worktree's git dir, gone with the worktree). Asynchronous so a minute of `npm ci` does not stall the daemon.
 * Rejects with the command and its last output lines, or SetupCancelled. A setup still running for the ticket is cancelled
 * and this one waits for its shell to close, so two never run in one worktree.
 */
export function prepareWorktree(repo: string, ticketId: number, command?: string, timeoutMs = SETUP_TIMEOUT_MS, base?: string, shared: string[] = []): Promise<void> | null {
  const prev = setups.get(ticketId);
  const first = prev || !command ? undefined : setupDone(repo, ticketId, command, base);
  if (!prev && (!command || first!.done)) return null;
  const me: Setup = { cancelled: false, closed: Promise.resolve(), started_at: new Date().toISOString(), out: '', shown: '', watchers: new Set() };
  const run = (prev ? cancelSetup(ticketId) : Promise.resolve()).then(() => {
    if (me.cancelled) throw new SetupCancelled('worktree_setup was cancelled');
    const { done, marker, path } = first ?? setupDone(repo, ticketId, command, base);
    if (done || !command) return;
    return shared.length ? sharedSetup(me, command, path, marker, timeoutMs, repo, ticketId, shared) : runSetup(me, command, path, marker, timeoutMs, repo, ticketId);
  });
  me.closed = run.then(() => {}, () => {}).finally(() => {
    if (setups.get(ticketId) === me) setups.delete(ticketId);
  });
  setups.set(ticketId, me);
  return run;
}

function setupDone(repo: string, ticketId: number, command?: string, base?: string) {
  const wt = createWorktree(repo, ticketId, base);
  const marker = resolve(wt.path, git(wt.path, 'rev-parse', '--git-path', 'kanban95-setup-done'));
  return { done: !command || existsSync(marker), marker, path: wt.path };
}

const sharedTurns = new Map<string, Promise<void>>();

const setupKey = (dir: string, command: string, files: string[]) =>
  files.reduce((h, f) => h.update('\0').update(existsSync(join(dir, f)) ? readFileSync(join(dir, f)) : ''), createHash('sha256').update(command)).digest('hex');

async function sharedSetup(me: Setup, command: string, cwd: string, marker: string, timeoutMs: number, repo: string, ticketId: number, files: string[]) {
  const root = dirname(cwd);
  const stamp = join(root, '.kanban95-setup');
  const have = () => (existsSync(stamp) ? readFileSync(stamp, 'utf8') : '');
  const turn = (sharedTurns.get(root) ?? Promise.resolve()).then(() => {
    if (me.cancelled) throw new SetupCancelled('worktree_setup was cancelled');
    const want = setupKey(repo, command, files);
    if (have() === want || (have() && [...sessions.values()].some((s) => dirname(s.cwd) === root))) return;
    rmSync(stamp, { force: true });
    for (const f of files) {
      if (!existsSync(join(repo, f))) continue;
      mkdirSync(dirname(join(root, f)), { recursive: true });
      copyFileSync(join(repo, f), join(root, f));
    }
    return runSetup(me, command, root, stamp, timeoutMs, repo, ticketId, want);
  });
  sharedTurns.set(root, turn.catch(() => {}));
  await Promise.race([turn, new Promise<never>((_, fail) => (me.stop = () => fail(new SetupCancelled('worktree_setup was cancelled'))))]);
  if (setupKey(cwd, command, files) !== have()) return runSetup(me, command, cwd, marker, timeoutMs, repo, ticketId);
  writeFileSync(marker, command);
}

function runSetup(me: Setup, command: string, cwd: string, marker: string, timeoutMs: number, repo: string, ticketId: number, mark = command) {
  const tmp = makeTemp(repo, `setup-${ticketId}`);
  return new Promise<void>((ok, fail) => {
    // Detached on POSIX so the shell leads its own process group, which killTree ends whole.
    const child = spawn(command, { cwd, env: childEnv({ KANBAN95_AGENT: '1', ...tmp.env }), shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    me.child = child;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void killTree(child);
    }, timeoutMs);
    const show = (d: string) => {
      const t = d.replace(/\r?\n/g, '\r\n');
      me.shown = (me.shown + t).slice(-65536);
      for (const w of me.watchers) w(t);
    };
    show(`> ${command}\n`);
    const take = (d: Buffer) => {
      me.out = (me.out + d).slice(-65536);
      show(String(d));
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (e) => {
      clearTimeout(timer);
      fail(new Error(`worktree_setup "${command}" did not start: ${e.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (me.cancelled) return fail(new SetupCancelled('worktree_setup was cancelled'));
      if (code === 0 && !timedOut) {
        writeFileSync(marker, mark);
        return ok();
      }
      const tail = me.out.split(/\r?\n/).filter((l) => l.trim()).slice(-SETUP_TAIL).join('\n');
      fail(new Error(`worktree_setup "${command}" failed (${timedOut ? `timed out after ${timeoutMs / 1000} s` : code ?? signal}) in ${cwd}; last output:\n${tail || '(none)'}`));
    });
  }).finally(() => removeTempDir(repo, tmp.dir));
}

/**
 * Claude Code keeps each conversation in `<config>/projects/<cwd, mangled>/<id>.jsonl`. Every project dir is searched rather than
 * the mangling copied: the id is a UUID, so a match anywhere is this session's.
 */
function claudeTranscript(id: string): string | undefined {
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
  try {
    return readdirSync(projects).map((p) => join(projects, p, `${id}.jsonl`)).find((f) => existsSync(f));
  } catch {
    return undefined;
  }
}
const hasTranscript = (id: string) => claudeTranscript(id) !== undefined;

const samePath = (a: string, b: string) => (process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));
/** Codex's `session_meta` line names the cwd near its start, before the long instructions. */
const ROLLOUT_HEAD = 4096;

/**
 * Codex keeps each conversation in `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<local time>-<id>.jsonl` (local date) and the board
 * does not learn the id. The session's file is the newest one written since it started whose `session_meta` cwd is its worktree;
 * a retry in the same worktree starts after the previous file's last write.
 * ponytail: scans the start's and today's date dirs; upgrade is to record the id Codex prints (launch's resume ponytail).
 */
function codexRollout(cwd: string, started: number): string | undefined {
  const root = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
  const day = (t: number) => { const d = new Date(t); return join(String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')); };
  const files = [...new Set([day(started), day(Date.now())])].flatMap((d) => {
    try {
      return readdirSync(join(root, d)).filter((f) => f.startsWith('rollout-') && f.endsWith('.jsonl')).map((f) => join(root, d, f));
    } catch {
      return [];
    }
  }).sort().reverse(); // the name starts with the time it was created: newest first
  for (const f of files) {
    try {
      if (statSync(f).mtimeMs < started - 1000) continue;
      const fd = openSync(f, 'r');
      const buf = Buffer.alloc(ROLLOUT_HEAD);
      const n = readSync(fd, buf, 0, ROLLOUT_HEAD, 0);
      closeSync(fd);
      const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(buf.toString('utf8', 0, n));
      if (m && samePath(JSON.parse(m[1]), cwd)) return f;
    } catch { /* gone or unreadable: not this session's */ }
  }
  return undefined;
}

/** The session's transcript (Claude Code) or rollout (Codex), while there is one. */
export function transcriptFile(s: Pick<Session, 'cli' | 'cwd' | 'sessionId' | 'started'>): string | undefined {
  return s.cli === 'claude' ? s.sessionId && claudeTranscript(s.sessionId) || undefined : codexRollout(s.cwd, s.started);
}

/** The size in bytes of the session's transcript (Claude Code) or rollout (Codex), or -1 while there is none. Silence watch (lifecycle). */
export function transcriptSize(s: Pick<Session, 'cli' | 'cwd' | 'sessionId' | 'started'>): number {
  const f = transcriptFile(s);
  try {
    return f ? statSync(f).size : -1;
  } catch {
    return -1;
  }
}

/**
 * The Claude Code session to continue for `ticketId` in `phase`: the latest run's, when that run was Claude in the same phase,
 * ended without reporting (killed by a restart, a crash or the operator's X) and its transcript is still on disk.
 */
function resumable(db: DatabaseSync, ticketId: number, phase: string): string | undefined {
  // A run whose process never started (`unstarted`) is skipped: its relaunch continues what that run was resuming.
  const r = db.prepare("SELECT phase, cli, outcome, session_id FROM runs WHERE ticket_id = ? AND outcome IS NOT 'unstarted' ORDER BY id DESC LIMIT 1").get(ticketId) as
    { phase: string; cli: string; outcome: string | null; session_id: string | null } | undefined;
  if (r?.phase !== phase || r.cli !== 'claude' || !r.session_id || !['exit', 'lost', 'closed'].includes(r.outcome ?? '')) return undefined;
  return hasTranscript(r.session_id) ? r.session_id : undefined;
}

/** `resume`: continue the phase's killed Claude Code conversation when there is one (`resumable`); otherwise a fresh session. */
export function launch(d: Daemon, o: { ticketId: number; template: TicketTemplate; resume?: boolean; base?: string } & RunSettings): Session {
  const { role, phase } = TEMPLATES[o.template];
  const wt = createWorktree(d.repo, o.ticketId, o.base);
  // ponytail: Codex always starts fresh with the failure notes in its brief; upgrade is to record the session id Codex prints
  // and launch `codex resume <id>` (docs/CLIS.md → Resuming a killed session).
  const prior = o.resume && o.cli === 'claude' ? resumable(d.db, o.ticketId, phase) : undefined;
  const sessionId = o.cli === 'claude' ? prior ?? randomUUID() : undefined;
  const run = startRun(d.db, d.repo, { ...o, worktree: wt.path, base: wt.base, sessionId, global: d.brain, port: d.port });
  return spawnSession(d, { ...o, sessionId, resume: prior !== undefined }, { runId: run.id, ticketId: o.ticketId, role, phase, cwd: wt.path, prompt: run.prompt });
}

/**
 * A session in the repo root with no ticket, so no worktree and no run row: a brainstorm (planner, optionally seeded with the
 * operator's text) or an operator terminal (the operator's typed mission). Its grant has no ticket and is revoked when the pty exits.
 */
export function launchRoot(d: Daemon, o: RunSettings & { template: 'brainstorm' | 'operator'; mission?: string; ready?: string }): Session {
  const { role } = TEMPLATES[o.template];
  const text = loadTemplate(d.repo, o.template);
  // A repo copy older than the {{mission}} slot would drop the operator's text without a word.
  if (o.mission && !/\{\{\s*mission\s*\}\}/.test(text)) throw new BadConfig(`${o.template}.md has no {{mission}}: reset it in Settings → Prompts`);
  const prompt = (grantId: number) => {
    const ctx = buildContext(d.db, d.repo, null, role, { session: grantId });
    if (o.mission) ctx.mission = o.mission;
    if (o.ready) ctx.ready = o.ready;
    return fill(text, ctx);
  };
  return spawnSession(d, o, { runId: null, ticketId: null, role, phase: o.template, cwd: d.repo, prompt });
}

function spawnSession(d: Daemon, o: RunSettings & { sessionId?: string; resume?: boolean }, r: { runId: number | null; ticketId: number | null; role: Role; phase: string; cwd: string; prompt: string | ((grantId: number) => string) }): Session {
  const { db, repo } = d;
  const grant = mint(db, { ticket: r.ticketId, role: r.role, ttlMs: GRANT_TTL_MS });
  const key = r.runId ?? -grant.id;
  const dir = sessionDir(repo, key);
  let tmp: string | undefined;
  const teardown = (scrollback: string | null) => {
    try {
      if (r.runId !== null) db.prepare("UPDATE runs SET ended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(r.runId);
      revoke(db, grant.id);
      if (r.runId !== null && scrollback !== null) saveOutput(repo, r.runId, scrollback);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (tmp) void removeTempDir(repo, tmp);
    }
  };

  try {
    const mcpUrl = `http://127.0.0.1:${d.port}/mcp`;
    // Owner-only when the dir holds a bearer (Claude Code's mcp.json). A Codex session keeps its token in the pty env and
    // its dir holds only prompt.md, which its read-only sandbox (another Windows account) must be able to read.
    if (o.cli === 'claude') privateDir(dir);
    else mkdirSync(dir, { recursive: true });
    const promptPath = join(dir, 'prompt.md');
    const mcpConfigPath = join(dir, 'mcp.json');
    const settingsPath = join(dir, 'settings.json');
    writeFileSync(promptPath, typeof r.prompt === 'string' ? r.prompt : r.prompt(grant.id), { mode: o.cli === 'claude' ? 0o600 : 0o644 });
    if (o.cli === 'claude') {
      const extra = operatorMcpServers(readConfig('settings', repo).mcp_servers, r.cwd, repo);
      const cfg = { mcpServers: { ...extra, kanban95: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${grant.token}` } } } };
      writeFileSync(mcpConfigPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      writeFileSync(join(dir, 'auth.header'), `Authorization: Bearer ${grant.token}\n`, { mode: 0o600 });
      // No commit or PR trailer (CLAUDE.md), held by the board now that the operator's own attribution setting is not loaded.
      writeFileSync(settingsPath, JSON.stringify(claudeSettings(r.role)), { mode: 0o600 });
    }
    const wtRoot = r.ticketId === null ? worktreesRoot(repo) : dirname(worktreePath(repo, r.ticketId));
    const [cmd, ...args] = buildArgv({ ...o, role: r.role, repo: resolve(repo), wtRoot, promptPath, mcpConfigPath, settingsPath, mcpUrl, cwd: r.cwd });
    if (o.cli === 'claude') preTrustClaude(db, r.ticketId, r.ticketId === null ? repo : wtRoot);
    const temp = makeTemp(repo, String(key));
    tmp = temp.dir;
    // KANBAN95_AGENT makes `npm run dev` and the shell binary refuse to start: an agent must not open the board on the operator's desktop.
    // A 5 min cache TTL writes at 1.25x instead of the subscription's 1 h at 2x; an unattended session rarely idles 5 min
    // (8 of 2,161 measured call gaps). Interactive sessions keep the 1 h TTL, since they wait on the operator.
    const env = childEnv({
      KANBAN95_AGENT: '1',
      ...temp.env,
      ...(o.cli === 'codex' ? { [TOKEN_ENV]: grant.token } : {}),
      ...(o.cli === 'claude' && unattended(r.role) ? { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' } : {}),
    });
    const started = Date.now(); // before the spawn: reapOrphans takes it as the earliest the CLI can have been created
    const { pty, scrollback } = spawnPty(o.path || cmd, args, { cwd: r.cwd, env });

    let finished!: () => void;
    const s: Session = {
      key, runId: r.runId, grantId: grant.id, ticketId: r.ticketId, role: r.role, phase: r.phase, model: o.model, dir, pty, scrollback,
      cli: o.cli, cwd: r.cwd, sessionId: o.sessionId, started,
      done: new Promise((ok) => (finished = ok)),
    };
    sessions.set(key, s);
    mark('launch', who(s), r.phase);
    pty.onExit(({ exitCode }) => {
      s.exitCode = exitCode;
      sessions.delete(key);
      try {
        teardown(scrollback());
        d.onExit?.(s);
      } catch (e) {
        console.error('[launcher]', e); // an exit handler that throws must not leave `done` pending
      } finally {
        void Promise.resolve(s.reaped).finally(finished);
      }
    });
    return s;
  } catch (e) {
    teardown(null);
    throw e;
  }
}

/** Tree kills still running (Windows): killAll waits for these too, so nothing an agent started outlives the daemon's close. */
const killing = new Set<Promise<void>>();

/**
 * Ends a process and everything it started; every session the board ends, and a worktree_setup that overruns, comes here.
 * `pty.kill()` alone is not enough: on Windows it ends the cmd.exe that spawnPty wraps around the CLI and the processes still
 * attached to its console, and a grandchild with no console (headless Edge, a detached vitest worker or MCP server) keeps
 * running. Windows: `taskkill /T /F` on the pid walks the tree by parent pid, so it starts while the root is still alive; it
 * runs asynchronously so a slow taskkill under load does not stall the daemon. POSIX: node-pty starts the child with setsid
 * (forkpty on Linux, POSIX_SPAWN_SETSID on macOS), so its pid is a process group, killed whole. Then `kill()` itself, so
 * node-pty still reports the exit (it ignores a process already gone). On Windows `kill()` follows only a taskkill that timed
 * out, while the root is still alive: once the root is dead node-pty reports that exit by itself, and its `kill()` lists the
 * console of the root's pid in a helper it forks after releasing the process, then kills every process on that console. By
 * then the pid may belong to another process, and on that one's console are its siblings. It killed vitest, and, with the suite
 * run from an agent's terminal, the agent itself, even behind a check that the pid was still alive: a reused pid is alive
 * (node-pty 1.1.0, 2026-10-11).
 */
export function killTree(p: { pid?: number; kill(): unknown }): Promise<void> {
  if (!p.pid) return (p.kill(), Promise.resolve());
  if (process.platform === 'win32') {
    const done = new Promise<void>((ok) => execFile('taskkill', ['/T', '/F', '/PID', String(p.pid)], { windowsHide: true, timeout: 10_000 }, (e) => {
      if (e?.killed) p.kill();
      ok();
    }))
      .finally(() => killing.delete(done));
    killing.add(done);
    return done;
  }
  try {
    process.kill(-p.pid, 'SIGKILL');
  } catch { /* already gone, or not a group leader: kill() below still ends the root */ }
  p.kill();
  return Promise.resolve();
}

/**
 * Ends a session: its process tree (killTree), then on Windows, if the CLI had not printed yet, anything the tree walk missed.
 * A kill that lands while cmd.exe is still starting the CLI can miss it: taskkill /T walks a snapshot, and the CLI created
 * after it runs on, orphaned, holding its worktree (6 of 150 kills in the first 120 ms under load, with or without taskkill;
 * node-pty 1.1.0, Windows 11, 2026-10-11). Once the CLI has printed visible text it was in that snapshot (cmd.exe /c prints
 * none of its own), so only an earlier kill pays for the sweep, 1-5 s of PowerShell.
 */
export function killSession(s: Session) {
  mark('kill', who(s), s.phase);
  if (process.platform === 'win32' && lastLines(s.scrollback(), 1).length === 0) s.reaped ??= reapOrphans(s.pty, s.started);
  killTree(s.pty);
}

/**
 * An orphan keeps its dead parent's pid as ParentProcessId, so once the root is gone it can no longer start anything, and every
 * process it started while it lived is found and its tree killed. The creation window skips children of another process that
 * held that pid; one that holds it now (a reused pid) ends the window where it was created, so its own children are left alone.
 * The sweep waits for node-pty to report the root's exit, however late. Under load each taskkill /T takes seconds and several
 * queue up, which is when the CLI most often starts after the snapshot; an earlier 5 s cap on that wait skipped the sweep
 * exactly then. Never rejects: `done` waits for it.
 */
const REAP_PS = `$from = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:K95_FROM).LocalDateTime
$to = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:K95_TO).LocalDateTime
$owner = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$env:K95_PID)"
if ($owner -and $owner.CreationDate -lt $to) { $to = $owner.CreationDate }
Get-CimInstance Win32_Process -Filter "ParentProcessId=$([int]$env:K95_PID)" | Where-Object { $_.CreationDate -ge $from -and $_.CreationDate -le $to } |
  ForEach-Object { taskkill /T /F /PID $_.ProcessId *> $null }`;
async function reapOrphans(pty: IPty, since: number) {
  const pid = pty.pid;
  await new Promise<void>((ok) => pty.onExit(() => ok()));
  const env = { ...process.env, K95_PID: String(pid), K95_FROM: String(since), K95_TO: String(Date.now()) };
  await new Promise((ok) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', REAP_PS], { env, windowsHide: true, timeout: 60_000 }, ok));
}

/** Revoking a grant ends its session: the process tree is killed and its exit handler tears the rest down. */
export function killGrantSession(grantId: number) {
  for (const s of sessions.values()) if (s.grantId === grantId) killSession(s);
}

/**
 * Daemon shutdown: kill every session's and every worktree_setup's process tree and wait until each session has written its run
 * row and removed its dir, and each setup's shell has closed.
 */
export async function killAll() {
  const live = [...sessions.values()];
  for (const s of live) killSession(s);
  const setup = [...setups.keys()].map(cancelSetup);
  await Promise.all([...live.map((s) => s.done), ...setup, ...killing]); // a pty reports its exit before taskkill is done with the rest of its tree
}
