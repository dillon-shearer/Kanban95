import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { github } from '../src/board-requests.ts';
import { mint } from '../src/grants.ts';
import { sessions, type Session } from '../src/launcher.ts';
import { start } from '../src/server.ts';
import { readProjects, registerProject, same } from '../src/settings.ts';

const temps: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'k95-rb-'));
  temps.push(d);
  return d;
};
let srv: Awaited<ReturnType<typeof start>>;
let repo: string;
let planner: Client;
let grantId: number;
const typed: string[] = [];
const created: { repo: string; name: string; visibility: string }[] = [];
const realCreate = github.create;
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

async function call(name: string, args: Record<string, unknown>) {
  const r = (await planner.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { error: r.isError === true, text: r.content[0].text };
}
const rest = (method: string, path: string, body?: unknown) =>
  fetch(`http://127.0.0.1:${srv.port}/api${path}`, { method, headers: { cookie: `k95=${srv.secret}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const listed = (path: string) => readProjects().find((p) => same(p.path, path));

beforeAll(async () => {
  Object.assign(process.env, IDENTITY);
  repo = temp();
  srv = await start({ repo });
  const g = mint(srv.db, { ticket: null, role: 'planner', ttlMs: 60_000 });
  grantId = g.id;
  planner = new Client({ name: 'test', version: '0' });
  await planner.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${g.token}` } } }));
  const s = { key: -grantId, runId: null, grantId, ticketId: null, role: 'planner', phase: 'brainstorm', started: Date.now(),
    pty: { pid: 0, kill: () => {}, write: (d: string) => typed.push(d), onData: () => ({ dispose: () => {} }), onExit: () => ({ dispose: () => {} }) },
    scrollback: () => '' } as unknown as Session;
  sessions.set(s.key, s);
  github.create = async (repo, name, visibility) => {
    created.push({ repo, name, visibility });
    const url = `https://github.com/op/${name}`;
    execFileSync('git', ['remote', 'add', 'origin', url], { cwd: repo });
    return url;
  };
}, 60_000);
afterAll(async () => {
  for (const k of Object.keys(IDENTITY)) delete process.env[k];
  github.create = realCreate;
  sessions.delete(-grantId);
  await planner?.close();
  await srv?.close();
  for (const d of temps) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
}, 30_000);

it('a request creates nothing and waits in the Inbox with its path, colour and repo', async () => {
  const path = join(temp(), 'skin-kit');
  const r = await call('request_board', { path, colour: '#123456', repo: { name: 'skin-kit' }, reason: 'the operator asked for it' });
  expect(r.error, r.text).toBe(false);
  const id = JSON.parse(r.text).id;
  expect(JSON.parse(r.text)).toMatchObject({ status: 'pending', colour: '#123456', repo_name: 'skin-kit', repo_public: false });
  expect(existsSync(path)).toBe(false);
  expect(listed(path)).toBeUndefined();
  expect(created).toEqual([]);
  const inbox = await (await rest('GET', '/board-requests')).json();
  expect(inbox).toEqual([expect.objectContaining({ id, path, colour: '#123456', repo_name: 'skin-kit', repo_public: false, reason: 'the operator asked for it' })]);
  const again = await call('request_board', { path, colour: '#123457', reason: 'twice' });
  expect(again).toMatchObject({ error: true, text: expect.stringContaining(`request ${id}`) });

  const ok = await rest('POST', `/board-requests/${id}/approve`);
  expect(ok.status).toBe(200);
  const done = await ok.json();
  expect(done.status, done.result).toBe('approved');
  expect(execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: path, encoding: 'utf8' }).trim()).toBe('true');
  expect(listed(path)?.colour).toBe('#123456');
  expect(created).toEqual([{ repo: path, name: 'skin-kit', visibility: 'private' }]);
  expect(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: path, encoding: 'utf8' }).trim()).toBe('https://github.com/op/skin-kit');
  expect(typed.join('')).toContain(`[request_board ${id} approved: board skin-kit at ${path}`);
  expect(typed.join('')).toContain('https://github.com/op/skin-kit');
  expect(await (await rest('GET', '/board-requests')).json()).toEqual([]);
  expect((await rest('POST', `/board-requests/${id}/refuse`)).status).toBe(409);

  const filed = await call('file_on_board', { project: 'skin-kit', title: 'first ticket' });
  expect(filed.error, filed.text).toBe(false);
  expect(JSON.parse(filed.text).ticket.title).toBe('first ticket');
}, 30_000);

it('a refused request leaves no folder, no projects.json entry and no repo, and tells the agent', async () => {
  const path = join(temp(), 'refused');
  const before = readProjects().length;
  const id = JSON.parse((await call('request_board', { path, colour: 200, repo: { name: 'refused', public: true }, reason: 'try' })).text).id;
  const r = await rest('POST', `/board-requests/${id}/refuse`, { reason: 'not now' });
  expect((await r.json()).status).toBe('refused');
  expect(existsSync(path)).toBe(false);
  expect(readProjects().length).toBe(before);
  expect(created.some((c) => c.name === 'refused')).toBe(false);
  expect(typed.join('')).toContain(`[request_board ${id} refused: the operator refused it: not now. Nothing was created]`);
  expect((await rest('POST', `/board-requests/${id}/approve`)).status).toBe(409);
});

it('a colour another board uses is refused and names that board, in either spelling', async () => {
  const own = basename(repo);
  for (const colour of ['#008080', '#008080'.toUpperCase()]) {
    const r = await call('request_board', { path: join(temp(), 'clash'), colour, reason: 'clash' });
    expect(r).toMatchObject({ error: true, text: expect.stringContaining(`used by the board ${own}`) });
  }
  const short = await call('request_board', { path: join(temp(), 'clash'), colour: '#123', reason: 'clash' });
  expect(short.error).toBe(false);
  const long = await call('request_board', { path: join(temp(), 'clash2'), colour: '#112233', reason: 'clash' });
  expect(long.error).toBe(false);
  const first = await (await rest('POST', `/board-requests/${JSON.parse(short.text).id}/approve`)).json();
  expect(first.status, first.result).toBe('approved');
  const second = await (await rest('POST', `/board-requests/${JSON.parse(long.text).id}/approve`)).json();
  expect(second.status).toBe('failed');
  expect(second.result).toContain('used by the board clash');
});

it('a failure after gh made the repo names the repo in the result', async () => {
  const path = join(temp(), 'late');
  const id = JSON.parse((await call('request_board', { path, colour: '#0a0b0c', repo: { name: 'late' }, reason: 'race' })).text).id;
  const stub = github.create;
  github.create = async (repo, name, visibility) => {
    registerProject(temp(), '#0a0b0c');
    return stub(repo, name, visibility);
  };
  try {
    const done = await (await rest('POST', `/board-requests/${id}/approve`)).json();
    expect(done.status).toBe('failed');
    expect(done.result).toContain('the GitHub repo https://github.com/op/late was created');
    expect(listed(path)).toBeUndefined();
  } finally {
    github.create = stub;
  }
});

it('a relative path and an existing board are refused at the request', async () => {
  expect(await call('request_board', { path: 'rel/dir', colour: '#abcdef', reason: 'x' })).toMatchObject({ error: true, text: 'path must be absolute' });
  expect(await call('request_board', { path: repo, colour: '#abcdef', reason: 'x' })).toMatchObject({ error: true, text: expect.stringContaining('already a board') });
});
