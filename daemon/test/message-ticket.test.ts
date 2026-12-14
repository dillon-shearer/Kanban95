import './home.ts';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { entryPath, running } from '../src/boards.ts';
import { buildContext } from '../src/context.ts';
import { openDb } from '../src/db.ts';
import { mint } from '../src/grants.ts';
import { sessions, type Session } from '../src/launcher.ts';
import { start } from '../src/server.ts';
import { addProject, same } from '../src/settings.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const temps: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};
let a: Awaited<ReturnType<typeof start>>;
let b: ChildProcess;
let bPort: number;
let bDb: DatabaseSync;
let planner: Client, worker: Client;
let plannerGrant: number;
let repoA: string, repoB: string;
const clients: Client[] = [];

async function connect(token: string) {
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${a.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}
async function send(c: Client, args: Record<string, unknown>) {
  const r = (await c.callTool({ name: 'message_ticket', arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { error: r.isError === true, text: r.content[0].text };
}
const notes = (db: DatabaseSync, id: number) => db.prepare("SELECT role, body FROM notes WHERE ticket_id = ? AND kind = 'message' ORDER BY id").all(id);
const post = (headers: Record<string, string>, body: unknown) =>
  fetch(`http://127.0.0.1:${bPort}/api/boards/message`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

function fakeSession(ticketId: number, key: number) {
  const writes: string[] = [];
  const s = { key, runId: null, grantId: 0, ticketId, role: 'worker', pty: { write: (t: string) => writes.push(t) } } as unknown as Session;
  sessions.set(key, s);
  return { s, writes };
}

beforeAll(async () => {
  execSync('npm run build', { cwd: ROOT, stdio: 'ignore' });
  repoA = temp('k95-ma-');
  repoB = temp('k95-mb-');
  a = await start({ repo: repoA });
  const { KANBAN95_SHELL: _, ...env } = process.env;
  b = spawn(process.execPath, [join(ROOT, 'daemon/dist/server.js'), repoB], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...env, KANBAN95_SECRET: 'c'.repeat(64) } });
  const [chunk] = await once(b.stdout!, 'data');
  bPort = Number(/port=(\d+)/.exec(String(chunk))![1]);
  bDb = new DatabaseSync(join(repoB, '.kanban95', 'board.db'));
  bDb.exec('PRAGMA busy_timeout = 5000');
  bDb.prepare("INSERT INTO tickets (title, status) VALUES ('b one', 'backlog')").run();
  a.db.prepare("INSERT INTO tickets (title, status) VALUES ('own', 'in_progress'), ('other', 'in_progress')").run();
  const p = mint(a.db, { ticket: null, role: 'planner', ttlMs: 60_000 });
  plannerGrant = p.id;
  planner = await connect(p.token);
  worker = await connect(mint(a.db, { ticket: 1, role: 'worker', ttlMs: 60_000 }).token);
}, 60_000);
afterAll(async () => {
  for (const c of clients) await c.close();
  bDb?.close();
  if (b && b.exitCode === null) {
    const exited = once(b, 'exit');
    b.stdin!.end();
    await exited;
  }
  await a?.close();
  for (const d of temps) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
}, 30_000);

it('a planner on board A messages a ticket on running board B: a message note naming A and the session, audited on both boards', async () => {
  const r = await send(planner, { project: basename(repoB), ticket_id: 1, text: 'the schema is\nin DWD/docs' });
  expect(r.error, r.text).toBe(false);
  expect(JSON.parse(r.text)).toMatchObject({ project: basename(repoB), started: false, typed: 0 });
  const from = `${basename(repoA)} planner session ${plannerGrant}`;
  expect(notes(bDb, 1)).toEqual([{ role: 'planner', body: `From ${from}:\n\nthe schema is\nin DWD/docs` }]);
  expect(a.db.prepare("SELECT grant_id, outcome FROM audit WHERE tool = 'message_ticket'").all()).toEqual([{ grant_id: plannerGrant, outcome: 'ok' }]);
  expect(bDb.prepare("SELECT grant_id, ticket_id, outcome FROM audit WHERE tool = 'boards.message'").all()).toEqual([{ grant_id: null, ticket_id: 1, outcome: 'ok' }]);
});

it('a message to a ticket on a board that is not running is kept as a note and leaves the board not running', async () => {
  const idle = temp('k95-mc-');
  const db = openDb(idle);
  db.prepare("INSERT INTO tickets (title) VALUES ('c one')").run();
  db.close();
  addProject(idle);
  const r = await send(planner, { project: basename(idle), ticket_id: 1, text: 'hello C' });
  expect(r.error, r.text).toBe(false);
  expect(JSON.parse(r.text)).toMatchObject({ started: true, typed: 0 });
  const cDb = new DatabaseSync(join(idle, '.kanban95', 'board.db'));
  try {
    expect(notes(cDb, 1)).toEqual([{ role: 'planner', body: `From ${basename(repoA)} planner session ${plannerGrant}:\n\nhello C` }]);
    expect(cDb.prepare("SELECT grant_id, outcome FROM audit WHERE tool = 'boards.message'").all()).toEqual([{ grant_id: null, outcome: 'ok' }]);
  } finally {
    cDb.close();
  }
  expect(running().some((e) => same(e.repo, idle))).toBe(false);
});

it('on its own board a planner message is typed as one line into every live session of the ticket, without control characters', async () => {
  const live = fakeSession(2, 9001);
  const ended = fakeSession(2, 9002);
  ended.s.outcome = 'submit';
  const elsewhere = fakeSession(1, 9003);
  try {
    const r = await send(planner, { project: basename(repoA), ticket_id: 2, text: 'line one\nline two\x03\x1b[2J' });
    expect(r.error, r.text).toBe(false);
    expect(JSON.parse(r.text)).toMatchObject({ started: false, typed: 1 });
    await new Promise((ok) => setTimeout(ok, 400));
    expect(live.writes).toEqual([`[message from ${basename(repoA)} planner session ${plannerGrant}] line one line two  [2J`, '\r']);
    expect(ended.writes).toEqual([]);
    expect(elsewhere.writes).toEqual([]);
    expect(notes(a.db, 2)).toHaveLength(1);
  } finally {
    for (const k of [9001, 9002, 9003]) sessions.delete(k);
  }
});

it('a worker may message its own ticket but not another ticket on its board or any ticket on another board', async () => {
  const before = [(bDb.prepare("SELECT count(*) AS n FROM notes").get() as { n: number }).n, notes(a.db, 2).length];
  const other = await send(worker, { project: basename(repoA), ticket_id: 2, text: 'x' });
  expect(other.error).toBe(true);
  expect(other.text).toContain('scoped to ticket 1');
  const away = await send(worker, { project: basename(repoB), ticket_id: 1, text: 'x' });
  expect(away.error).toBe(true);
  expect(away.text).toContain('only to its own ticket on its own board');
  expect([(bDb.prepare("SELECT count(*) AS n FROM notes").get() as { n: number }).n, notes(a.db, 2).length]).toEqual(before);
  const mine = await send(worker, { project: basename(repoA), text: 'note to self' });
  expect(mine.error, mine.text).toBe(false);
  expect(notes(a.db, 1).at(-1)).toMatchObject({ role: 'worker' });
});

it('a message left with no live session reaches the next run prompt of the ticket', () => {
  const ctx = buildContext(bDb, repoB, 1, 'worker');
  expect(ctx.notes).toContain(`[planner message] From ${basename(repoA)} planner session ${plannerGrant}:`);
  expect(ctx.notes).toContain('in DWD/docs');
});

it('a message to a missing ticket fails and the route refuses a wrong key, writing no note', async () => {
  const r = await send(planner, { project: basename(repoB), ticket_id: 99, text: 'x' });
  expect(r.error).toBe(true);
  expect(r.text).toContain('no ticket 99');
  const key = JSON.parse(readFileSync(entryPath(b.pid!), 'utf8')).key as string;
  const body = { from: 'x', role: 'planner', ticket_id: 1, text: 't' };
  const before = notes(bDb, 1).length;
  expect((await post({}, body)).status).toBe(401);
  expect((await post({ 'x-k95-key': 'f'.repeat(64) }, body)).status).toBe(401);
  expect((await post({ 'x-k95-key': key }, { ...body, role: 'root' })).status).toBe(400);
  expect(notes(bDb, 1).length).toBe(before);
});
