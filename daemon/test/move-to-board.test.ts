import './home.ts';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { openDb } from '../src/db.ts';
import { mint } from '../src/grants.ts';
import { start } from '../src/server.ts';
import { addProject } from '../src/settings.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const temps: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};
let a: Awaited<ReturnType<typeof start>>;
let b: ChildProcess;
let bDb: DatabaseSync;
let planner: Client, worker: Client;
let repoA: string, repoB: string, repoC: string;

async function connect(token: string) {
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${a.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
async function call(c: Client, name: string, args: Record<string, unknown>) {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { error: r.isError === true, text: r.content[0].text };
}
const ticket = (db: DatabaseSync, title: string, status = 'backlog') =>
  Number(db.prepare('INSERT INTO tickets (title, body, criteria, tags, status, model, effort) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(title, `${title} body`, `${title} criteria`, 'alpha beta', status, 'm1', 'high').lastInsertRowid);
const link = (db: DatabaseSync, id: number, on: number) => db.prepare('INSERT INTO ticket_deps (ticket_id, depends_on_id) VALUES (?, ?)').run(id, on);
const deps = (db: DatabaseSync, id: number) => (db.prepare('SELECT depends_on_id AS d FROM ticket_deps WHERE ticket_id = ?').all(id) as { d: number }[]).map((r) => r.d);
const count = (db: DatabaseSync) => (db.prepare('SELECT count(*) AS n FROM tickets').get() as { n: number }).n;

beforeAll(async () => {
  execSync('npm run build', { cwd: ROOT, stdio: 'ignore' });
  repoA = temp('k95-ma-');
  repoB = temp('k95-mb-');
  repoC = temp('k95-mc-');
  openDb(repoC).close();
  addProject(repoC);
  a = await start({ repo: repoA });
  const { KANBAN95_SHELL: _, ...env } = process.env;
  b = spawn(process.execPath, [join(ROOT, 'daemon/dist/server.js'), repoB], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...env, KANBAN95_SECRET: 'c'.repeat(64) } });
  await once(b.stdout!, 'data');
  bDb = new DatabaseSync(join(repoB, '.kanban95', 'board.db'));
  const own = ticket(a.db, 'own', 'in_progress');
  planner = await connect(mint(a.db, { ticket: null, role: 'planner', ttlMs: 60_000 }).token);
  worker = await connect(mint(a.db, { ticket: own, role: 'worker', ttlMs: 60_000 }).token);
}, 60_000);
afterAll(async () => {
  await planner?.close();
  await worker?.close();
  bDb?.close();
  if (b && b.exitCode === null) {
    const exited = once(b, 'exit');
    b.stdin!.end();
    await exited;
  }
  await a?.close();
  for (const d of temps) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
}, 30_000);

it('a planner moves a linked Backlog pair to running board B: same fields, notes as context, link kept, a link to a ticket left behind dropped, originals gone', async () => {
  const done = ticket(a.db, 'done one', 'done');
  const first = ticket(a.db, 'first');
  const second = ticket(a.db, 'second');
  link(a.db, second, first);
  link(a.db, first, done);
  a.db.prepare("INSERT INTO notes (ticket_id, role, kind, body) VALUES (?, 'planner', 'decision', 'keep it small')").run(second);
  const r = await call(planner, 'move_to_board', { ticket_ids: [second, first], project: basename(repoB) });
  expect(r.error, r.text).toBe(false);
  const out = JSON.parse(r.text);
  expect(out.moved.map((m: { from: number }) => m.from)).toEqual([first, second]);
  expect(out.dropped).toEqual([{ ticket_id: first, depends_on: done }]);
  const [n1, n2] = out.moved.map((m: { ticket: { id: number } }) => m.ticket.id);
  const t2 = bDb.prepare('SELECT * FROM tickets WHERE id = ?').get(n2) as Record<string, string>;
  expect(t2).toMatchObject({ title: 'second', status: 'backlog', criteria: 'second criteria', tags: 'alpha beta', model: 'm1', effort: 'high' });
  expect(t2.body.startsWith(`Moved from ${basename(repoA)} #${second}\n\nsecond body\n\n## Notes from ${basename(repoA)} #${second}`)).toBe(true);
  expect(t2.body).toContain('keep it small');
  expect(deps(bDb, n2)).toEqual([n1]);
  expect(deps(bDb, n1)).toEqual([]);
  expect(a.db.prepare('SELECT id FROM tickets WHERE id IN (?, ?)').all(first, second)).toEqual([]);
});

it('moving a ticket not in Backlog, or one a ticket left behind depends on, is refused and moves nothing', async () => {
  const running = ticket(a.db, 'running', 'in_progress');
  const base = ticket(a.db, 'base');
  link(a.db, ticket(a.db, 'needs base'), base);
  const before = [count(a.db), count(bDb)];
  for (const [ids, says] of [[[running], 'only a Backlog ticket can be moved'], [[base], 'depends on']] as const) {
    const r = await call(planner, 'move_to_board', { ticket_ids: ids, project: basename(repoB) });
    expect(r.error).toBe(true);
    expect(r.text).toContain(says);
  }
  expect([count(a.db), count(bDb)]).toEqual(before);
  expect((await call(worker, 'move_to_board', { ticket_ids: [base], project: basename(repoB) })).error).toBe(true);
});

it('file_on_board links to target ids and sets model, effort and feedback for a planner, on a board that is not running', async () => {
  const c = new DatabaseSync(join(repoC, '.kanban95', 'board.db'));
  try {
    const on = ticket(c, 'on c');
    const r = await call(planner, 'file_on_board', { project: basename(repoC), title: 'linked', depends_on: [on], model: 'm2', effort: 'low', feedback: true });
    expect(r.error, r.text).toBe(false);
    const id = JSON.parse(r.text).ticket.id;
    expect(c.prepare('SELECT model, effort, tags FROM tickets WHERE id = ?').get(id)).toEqual({ model: 'm2', effort: 'low', tags: 'feedback' });
    expect(deps(c, id)).toEqual([on]);
    const before = count(c);
    const bad = await call(planner, 'file_on_board', { project: basename(repoC), title: 'x', depends_on: [9999] });
    expect(bad.error).toBe(true);
    expect(bad.text).toContain('depends_on 9999 is not a ticket');
    expect(count(c)).toBe(before);
  } finally {
    c.close();
  }
});

it('a worker files on running board B with depends_on and feedback but not model or effort', async () => {
  const on = ticket(bDb, 'on b');
  const r = await call(worker, 'file_on_board', { project: basename(repoB), title: 'from worker', depends_on: [on], feedback: true });
  expect(r.error, r.text).toBe(false);
  const t = JSON.parse(r.text).ticket;
  expect(t).toMatchObject({ model: null, effort: null, tags: 'feedback', depends_on: [on] });
  const before = count(bDb);
  for (const extra of [{ model: 'm1' }, { effort: 'high' }]) {
    const no = await call(worker, 'file_on_board', { project: basename(repoB), title: 'x', ...extra });
    expect(no.error).toBe(true);
    expect(no.text).toContain('may not set model or effort');
  }
  expect(count(bDb)).toBe(before);
});
