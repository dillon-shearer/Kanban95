import { execFile } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { git, initRepo } from './git.js';
import type { Grant } from './grants.js';
import { sessions } from './launcher.js';
import { changed, events, Refused, typeLine, type Board } from './lifecycle.js';
import { colourOwner, normal, readProjects, registerProject, same, type Project } from './settings.js';

const REPO_NAME = /^(?:[A-Za-z0-9-]+\/)?[A-Za-z0-9._-]{1,100}$/;

export interface BoardRequest {
  id: number;
  path: string;
  colour: Project['colour'];
  repo_name: string | null;
  repo_public: boolean;
  reason: string;
  role: string;
  ticket_id: number | null;
  status: 'pending' | 'approved' | 'refused' | 'failed';
  result: string | null;
  created_at: string;
  decided_at: string | null;
}

type Row = Omit<BoardRequest, 'colour' | 'repo_public'> & { colour: string; repo_public: number; grant_id: number | null };
const view = ({ grant_id: _, ...r }: Row): BoardRequest => ({ ...r, colour: r.colour.startsWith('#') ? r.colour : Number(r.colour), repo_public: r.repo_public === 1 });
const row = (db: DatabaseSync, id: number) => db.prepare('SELECT * FROM board_requests WHERE id = ?').get(id) as Row | undefined;

function check(path: string, colour: Project['colour']) {
  const list = readProjects();
  if (list.some((p) => same(p.path, path))) throw new Refused(`${path} is already a board in projects.json; file_on_board with project "${basename(path)}"`);
  const owner = colourOwner(colour, list);
  if (owner) throw new Refused(`colour ${colour} is used by the board ${basename(owner)} (${owner}); pick another colour`);
  const st = statSync(path, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) throw new Refused(`${path} exists and is not a folder`);
}

export function requestBoard(db: DatabaseSync, grant: Grant, a: { path: string; colour: Project['colour']; repo?: { name: string; public: boolean }; reason: string }): BoardRequest {
  if (!isAbsolute(a.path)) throw new Refused('path must be absolute');
  const path = normal(a.path);
  check(path, a.colour);
  if (a.repo && !REPO_NAME.test(a.repo.name)) throw new Refused('repo name must be <name> or <owner>/<name>, letters, digits, . _ -');
  const open = db.prepare("SELECT id, path FROM board_requests WHERE status = 'pending'").all() as { id: number; path: string }[];
  const dup = open.find((r) => same(r.path, path));
  if (dup) throw new Refused(`request ${dup.id} for ${path} is still waiting for the operator in the Inbox; wait for the answer`);
  const r = db.prepare('INSERT INTO board_requests (path, colour, repo_name, repo_public, reason, grant_id, role, ticket_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(path, String(a.colour), a.repo?.name ?? null, a.repo?.public ? 1 : 0, a.reason, grant.id, grant.role, grant.ticket_id);
  changed(null);
  events.emit('event', { sound: 'chord', ticket: null });
  return view(row(db, Number(r.lastInsertRowid))!);
}

export const pendingRequests = (db: DatabaseSync) =>
  (db.prepare("SELECT * FROM board_requests WHERE status = 'pending' ORDER BY id").all() as Row[]).map(view);

export const github = {
  create: (repo: string, name: string, visibility: 'public' | 'private') =>
    new Promise<string>((ok, fail) => {
      execFile('gh', ['repo', 'create', name, `--${visibility}`, '--source', repo, '--remote', 'origin'], { windowsHide: true, timeout: 60_000 }, (e, out, err) => {
        if (e) return fail(new Error(`gh repo create failed: ${String(err || e.message).trim()}`));
        const url = /https:\/\/\S+/.exec(String(out))?.[0];
        ok(url ?? git(repo, 'remote', 'get-url', 'origin').trim());
      });
    }),
};

function decide(b: Board, r: Row, status: BoardRequest['status'], result: string) {
  b.db.prepare("UPDATE board_requests SET status = ?, result = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(status, result, r.id);
  for (const s of sessions.values()) if (r.grant_id !== null && s.grantId === r.grant_id && !s.outcome) typeLine(s, `[request_board ${r.id} ${status}: ${result}]`);
  changed(null);
  return view(row(b.db, r.id)!);
}

function pending(b: Board, id: number): Row {
  const r = row(b.db, id);
  if (!r) throw new Refused(`no board request ${id}`);
  if (r.status !== 'pending') throw new Refused(`board request ${id} is already ${r.status}`);
  return r;
}

export function refuseRequest(b: Board, id: number, why = ''): BoardRequest {
  const r = pending(b, id);
  return decide(b, r, 'refused', `the operator refused it${why.trim() ? `: ${why.trim()}` : ''}. Nothing was created`);
}

export async function approveRequest(b: Board, id: number): Promise<BoardRequest> {
  const r = pending(b, id);
  const colour = view(r).colour;
  b.db.prepare("UPDATE board_requests SET status = 'approved' WHERE id = ?").run(id);
  let url: string | null = null;
  try {
    check(r.path, colour);
    mkdirSync(r.path, { recursive: true });
    initRepo(r.path);
    url = r.repo_name ? await github.create(r.path, r.repo_name, r.repo_public ? 'public' : 'private') : null;
    registerProject(r.path, colour);
    const name = basename(r.path);
    return decide(b, r, 'approved', `board ${name} at ${r.path}, colour ${colour}${url ? `, repo ${url} (origin)` : ''}. file_on_board with project "${name}" works now`);
  } catch (e) {
    return decide(b, r, 'failed', `approved, but ${(e as Error).message}. The folder may exist now${url ? ` and the GitHub repo ${url} was created, so ask again without a repo or with another name` : ''}; it was not added to projects.json, so ask again once the cause is fixed`);
  }
}
