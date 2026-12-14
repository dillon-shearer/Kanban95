// Removes what the board created once nothing needs it. Every deletion writes an audit row (tool `janitor.*`, no grant).
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { git, oldWorktreesRoot, removeWorktree, unlinkLinks, worktreePath, worktreesRoot } from './git.js';
import { audit, revoke } from './grants.js';
import { outputDir, outputPath, saveOutput } from './output.js';
import { deletingTemp, killTree, removeTempDir, sessions, settingUp, tempRoot } from './launcher.js';
import { dataHome, missingHome, readProjects, repoKey } from './settings.js';

const SCROLLBACK_DAYS = 30;
export const SWEEP_MS = 24 * 60 * 60 * 1000;

type Board = { db: DatabaseSync; repo: string };
const log = (db: DatabaseSync, ticket: number | null, tool: string, args: unknown, outcome: 'ok' | 'error' = 'ok') =>
  audit(db, { grant_id: null, ticket_id: ticket, tool, args, outcome });
const landed = (db: DatabaseSync, id: number) => {
  const t = db.prepare('SELECT status, merged_at FROM tickets WHERE id = ?').get(id) as { status: string; merged_at: string | null } | undefined;
  return t?.status === 'done' ? t.merged_at : null;
};
const message = (e: unknown) => ((e as { stderr?: string }).stderr || (e as Error).message).trim();
// A directory something still holds open (a running exe, an editor, OneDrive) is left for the next sweep, never fatal.
// Links inside are unlinked first, so the delete never reaches through a junction into the main checkout.
const remove = (repo: string, path: string): string | undefined => {
  try {
    unlinkLinks(repo, path);
    rmSync(path, { recursive: true, force: true });
  } catch (e) {
    return message(e);
  }
};

/**
 * After a ticket's branch has landed: its worktree (forced, the committed work is on the base now; what is left is build
 * output and test leftovers) and its branch. Windows keeps a directory locked for a moment after the agent that sat in it
 * exits, longer on a loaded machine (over 2 s seen in a full test run beside other agents), so the removal is retried for about
 * ten seconds before it is given up and audited as an error. Every try first checks the ticket is still done with the same
 * merged_at, so a rejection during the retries keeps the new cycle's worktree.
 */
export async function cleanTicket(b: Board, id: number, base?: string): Promise<void> {
  const path = worktreePath(b.repo, id);
  const cycle = landed(b.db, id);
  for (let attempt = 1; ; attempt++) {
    if (!cycle || landed(b.db, id) !== cycle) return log(b.db, id, 'janitor.worktree', { path, skipped: 'reopened' });
    try {
      const { branchDeleted } = removeWorktree(b.repo, id, true, undefined, base);
      log(b.db, id, 'janitor.worktree', { path, branchDeleted });
      return;
    } catch (e) {
      if (attempt === 25) return log(b.db, id, 'janitor.worktree', { path, error: message(e) }, 'error');
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

/**
 * On daemon start and once a day. Orphans only: a worktree whose ticket is gone or done and merged, a session dir or grant with no live
 * session, an unfinished run with no live session. A worktree of an unmerged or reopened ticket is never touched: it may hold the only copy of work.
 */
export function sweep(b: Board): Promise<void> {
  const { db, repo } = b;
  const live = [...sessions.values()];
  const processes = sweepProcesses(b).catch(() => {});

  const wtRoot = worktreesRoot(repo);
  const oldRoot = oldWorktreesRoot(repo);
  const legacy = join(repo, '.worktrees'); // the old layout's worktrees, under the repo: removed once, then the empty directory
  const roots = [...new Set([wtRoot, oldRoot, legacy])];
  if (roots.some((r) => existsSync(r))) {
    // Forget registrations whose directory is already gone. A failure here (git itself refused to start with EPERM once, in a
    // loaded full test run) is audited and the sweep goes on: inside start() a throw left the daemon never listening.
    try { git(repo, 'worktree', 'prune'); } catch (e) { log(db, null, 'janitor.worktree', { prune: true, error: message(e) }, 'error'); }
  }
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root)) {
      const id = Number(/^t-(\d+)$/.exec(name)?.[1]);
      if (!id || live.some((s) => s.ticketId === id)) continue;
      const t = db.prepare('SELECT 1 FROM tickets WHERE id = ?').get(id);
      // An unmerged or reopened ticket's worktree stays wherever it is; one under the repo is moved out by its next launch (createWorktree).
      if (t && landed(db, id) === null) continue;
      const ticket = t ? id : null;
      const path = join(root, name);
      try {
        // A deleted ticket's worktree is removed only if clean; its branch stays unless merged, so commits are never lost.
        const { branchDeleted } = removeWorktree(repo, id, t !== undefined, path);
        log(db, ticket, 'janitor.worktree', { path, branchDeleted });
      } catch (e) {
        if (!/is not a working tree/.test(message(e))) {
          log(db, ticket, 'janitor.worktree', { path, error: message(e) }, 'error');
          continue;
        }
        const error = remove(repo, path); // a directory git does not know: left over, not a worktree
        log(db, ticket, 'janitor.worktree', { path, registered: false, error }, error ? 'error' : 'ok');
      }
    }
  }
  for (const root of roots.filter((r) => r !== wtRoot)) {
    if (!existsSync(root) || readdirSync(root).length > 0) continue;
    const error = remove(repo, root); // OneDrive may still hold it: left for the next sweep
    log(db, null, 'janitor.worktree', { path: root, error }, error ? 'error' : 'ok');
  }
  for (const all of new Set([dirname(wtRoot), dirname(oldRoot)])) sweepRoots(b, all);

  const sessRoot = join(repo, '.kanban95', 'sessions');
  if (existsSync(sessRoot)) {
    for (const name of readdirSync(sessRoot)) {
      if (sessions.has(Number(name))) continue;
      const error = remove(repo, join(sessRoot, name));
      log(db, null, 'janitor.session', { dir: join(sessRoot, name), error }, error ? 'error' : 'ok');
    }
  }

  const tmpRoot = tempRoot(repo);
  const stale = existsSync(tmpRoot) ? readdirSync(tmpRoot).filter((name) => {
    const setup = Number(/^setup-(\d+)$/.exec(name)?.[1]);
    return !deletingTemp.has(join(tmpRoot, name)) && !(setup ? settingUp(setup) : sessions.has(Number(name)));
  }).map((name) => join(tmpRoot, name)) : [];
  const oldTmp = missingHome() ? undefined : join(dataHome(), 'tmp', repoKey(repo));
  if (oldTmp && oldTmp !== tmpRoot && existsSync(oldTmp) && !deletingTemp.has(oldTmp)) stale.push(oldTmp);
  const temps = Promise.all(stale.map((dir) => removeTempDir(repo, dir).then((error) => {
    log(db, null, 'janitor.tmp', { dir, error }, error ? 'error' : 'ok');
  }))).catch(() => {});

  const now = new Date().toISOString();
  const liveGrants = new Set(live.map((s) => s.grantId));
  for (const g of db.prepare('SELECT id, ticket_id FROM grants WHERE revoked_at IS NULL AND expires_at > ?').all(now) as { id: number; ticket_id: number | null }[]) {
    if (liveGrants.has(g.id)) continue;
    revoke(db, g.id);
    log(db, g.ticket_id, 'janitor.grant', { grant: g.id });
  }
  const liveRuns = new Set(live.map((s) => s.runId));
  for (const r of db.prepare('SELECT id, ticket_id FROM runs WHERE ended_at IS NULL').all() as { id: number; ticket_id: number }[]) {
    if (liveRuns.has(r.id)) continue;
    db.prepare("UPDATE runs SET ended_at = ?, outcome = coalesce(outcome, 'lost') WHERE id = ?").run(now, r.id);
    log(db, r.ticket_id, 'janitor.run', { run: r.id });
  }

  const cutoff = new Date(Date.now() - SCROLLBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const inDb = db.prepare('SELECT id, coalesce(ended_at >= ?, 1) AS keep FROM runs WHERE scrollback IS NOT NULL').all(cutoff) as { id: number; keep: number }[];
  if (inDb.length) {
    const read = db.prepare('SELECT scrollback FROM runs WHERE id = ?');
    for (const r of inDb) if (r.keep) saveOutput(repo, r.id, (read.get(r.id) as { scrollback: string }).scrollback);
    db.exec('UPDATE runs SET scrollback = NULL WHERE scrollback IS NOT NULL');
    log(db, null, 'janitor.scrollback', { moved: inDb.filter((r) => r.keep).length, dropped: inDb.filter((r) => !r.keep).length, before: cutoff });
  }
  if (existsSync(outputDir(repo))) {
    const ended = db.prepare('SELECT ended_at FROM runs WHERE id = ?');
    let removed = 0;
    for (const name of readdirSync(outputDir(repo))) {
      const id = Number(/^(\d+)\.txt\.gz$/.exec(name)?.[1]);
      if (!id) continue;
      const run = ended.get(id) as { ended_at: string | null } | undefined;
      if (run && (run.ended_at === null || run.ended_at >= cutoff)) continue;
      rmSync(outputPath(repo, id), { force: true });
      removed++;
    }
    if (removed) log(db, null, 'janitor.scrollback', { files: removed, before: cutoff });
  }
  const { page_count: pages, freelist_count: free } = db.prepare('SELECT * FROM pragma_page_count(), pragma_freelist_count()').get() as { page_count: number; freelist_count: number };
  if (free * 4 > pages) db.exec('VACUUM');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return Promise.all([processes, temps]).then(() => {});
}

/**
 * Worktree roots of repo paths no registered project has any more (a repo moved or renamed changes its key): a root whose
 * folders all lack a `.git` entry holds no worktree and is removed whole. A root with one real worktree, or of any project in
 * projects.json, is left alone; an unreadable projects.json skips this step.
 */
function sweepRoots({ db, repo }: Board, all: string) {
  if (!existsSync(all)) return;
  const fold = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
  let keys: Set<string>;
  try {
    keys = new Set([repo, ...readProjects().map((p) => p.path)].map((p) => fold(repoKey(p))));
  } catch (e) {
    return log(db, null, 'janitor.worktree', { root: all, error: message(e) }, 'error');
  }
  for (const d of readdirSync(all, { withFileTypes: true })) {
    if (!d.isDirectory() || !/-[0-9a-f]{8}$/.test(d.name) || keys.has(fold(d.name))) continue;
    const root = join(all, d.name);
    if (readdirSync(root, { withFileTypes: true }).some((w) => w.isDirectory() && existsSync(join(root, w.name, '.git')))) continue;
    const error = remove(repo, root);
    log(db, null, 'janitor.worktree', { path: root, unregistered: true, error }, error ? 'error' : 'ok');
  }
}

const PS_LIST ='Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)" }';
const listProcesses = () => new Promise<{ pid: number; ppid: number; args: string }[]>((ok, fail) => {
  const [cmd, argv] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_LIST]]
    : ['ps', ['-eo', 'pid=,ppid=,args=']];
  execFile(cmd, argv, { windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }, (e, out) => {
    if (e) return fail(e);
    ok(out.split(/\r?\n/).flatMap((line) => {
      const m = /^\s*(\d+)\s+(\d+)\s?(.*)$/.exec(line);
      return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] }] : [];
    }));
  });
});

/**
 * Agent processes that outlived their session (a daemon crash, a hard reset, a kill that raced a process still starting): a
 * process whose command line names `<repo>/.kanban95/sessions/<key>/prompt.md` (buildArgv's brief) for a key not in `sessions`.
 * The path, never a process name, so another board's agents and the operator's own CLI are left alone. A match whose parent also
 * matches (the CLI under its cmd.exe) is part of that root's tree. One process listing per sweep. The listing can outlast the
 * daemon (tests stop it within a second), so nothing is killed or audited once the db is closed, and a failed audit is dropped.
 */
async function sweepProcesses({ db, repo }: Board): Promise<void> {
  const safeLog = (args: unknown, outcome?: 'ok' | 'error') => {
    if (!db.isOpen) return;
    try { log(db, null, 'janitor.process', args, outcome); } catch { /* db closed under us */ }
  };
  const win = process.platform === 'win32';
  const norm = (s: string) => (win ? s.replaceAll('\\', '/').toLowerCase() : s);
  const dir = norm(join(repo, '.kanban95', 'sessions')) + '/';
  let list;
  try {
    list = await listProcesses();
  } catch (e) {
    return safeLog({ error: message(e) }, 'error');
  }
  if (!db.isOpen) return;
  const orphans = new Map<number, number>();
  for (const p of list) {
    if (p.pid === process.pid) continue;
    const args = norm(p.args);
    for (let i = args.indexOf(dir); i >= 0; i = args.indexOf(dir, i + 1)) {
      const key = /^(-?\d+)\/prompt\.md/.exec(args.slice(i + dir.length))?.[1];
      if (key !== undefined && !sessions.has(Number(key))) orphans.set(p.pid, Number(key));
    }
  }
  // ponytail: a grandchild whose parent already died names no session dir, so it is not found; upgrade by also matching the
  // ticket's worktree path (worktreesRoot in git.ts) on the command line.
  for (const p of list) {
    const key = orphans.get(p.pid);
    if (key === undefined || orphans.has(p.ppid)) continue;
    killTree({ pid: p.pid, kill: () => { try { process.kill(p.pid, 'SIGKILL'); } catch { /* already gone */ } } });
    safeLog({ pid: p.pid, key });
  }
}
