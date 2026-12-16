import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { mint } from '../src/grants.ts';
import { sessions, type Session } from '../src/launcher.ts';
import { PROMPT_ASK, TYPED } from '../src/lifecycle.ts';
import { start } from '../src/server.ts';

let repo: string;
let srv: Awaited<ReturnType<typeof start>>;
const clients: Client[] = [];
const UNHEARD = 'this ticket is tagged feedback and the operator has not answered a question on it yet';

const ticket = (tags = '') => Number(srv.db.prepare("INSERT INTO tickets (title, status, tags) VALUES ('mockup', 'in_progress', ?)").run(tags).lastInsertRowid);
const row = (id: number) => srv.db.prepare('SELECT status, agent_level, read_all, needs_human FROM tickets WHERE id = ?').get(id) as Record<string, unknown>;
const lastNote = (id: number) => srv.db.prepare('SELECT kind, body FROM notes WHERE ticket_id = ? ORDER BY id DESC LIMIT 1').get(id);
const audits = () => (srv.db.prepare('SELECT tool, args_summary FROM audit').all() as { tool: string; args_summary: string }[]).map((r) => `${r.tool} ${r.args_summary}`).join('\n');

async function agent(ticketId: number) {
  const { token } = mint(srv.db, { ticket: ticketId, role: 'worker', ttlMs: 60_000 });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(client);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { denied: r.isError === true, text: r.content[0].text };
  };
}

async function terminal(ticketId: number) {
  const s = { key: -2000 - ticketId, runId: null, grantId: 0, ticketId, role: 'worker', phase: 'execute', started: Date.now(),
    pty: { pid: 0, kill: () => {}, write: () => {}, onData: () => ({ dispose: () => {} }), onExit: () => ({ dispose: () => {} }) },
    scrollback: () => '' } as unknown as Session;
  sessions.set(s.key, s);
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/pty/${s.key}`, { origin: `http://127.0.0.1:${srv.port}`, headers: { cookie: `k95=${srv.secret}` } });
  await new Promise((r) => ws.on('open', r));
  const type = async (...chunks: string[]) => {
    const before = JSON.stringify(lastNote(ticketId));
    for (const data of chunks) ws.send(JSON.stringify({ data }));
    for (let i = 0; i < 50 && JSON.stringify(lastNote(ticketId)) === before; i++) await new Promise((r) => setTimeout(r, 20));
  };
  return { type, end: () => { ws.close(); sessions.delete(s.key); } };
}

async function asked(tags = '') {
  const id = ticket(tags);
  const call = await agent(id);
  const t = await terminal(id);
  expect((await call('ask_operator', { question: 'open the mockup in the inbox folder and say what you think' })).denied).toBe(false);
  return { id, call, t };
}

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'k95-'));
  srv = await start({ repo });
});
afterAll(async () => {
  for (const c of clients) await c.close();
  await srv.close();
  rmSync(repo, { recursive: true, force: true, maxRetries: 8, retryDelay: 400 });
});

describe('an answer typed in the agent\x27s terminal', () => {
  it('keeps the words with the source, and lets a feedback ticket close', async () => {
    const { id, call, t } = await asked('feedback');
    await t.type('go', 'od', '\r');
    t.end();
    expect(lastNote(id)).toEqual({ kind: 'answer', body: `good (${TYPED})` });
    expect((await call('move_ticket', { status: 'done' })).denied).toBe(false);
    expect(row(id).status).toBe('done');
    expect(audits()).not.toContain('good');
  });

  it('Enter on an empty line closes the question but does not count on a feedback ticket', async () => {
    const { id, call, t } = await asked('feedback');
    await t.type('  ', '\x1b[B', '\r');
    t.end();
    expect(lastNote(id)).toEqual({ kind: 'answer', body: TYPED });
    const r = await call('move_ticket', { status: 'done' });
    expect(r.denied).toBe(true);
    expect(r.text).toContain(UNHEARD);
    expect(row(id).status).toBe('in_progress');
  });

  it('terminal reports xterm sends on its own are not the answer', async () => {
    const reports = ['\x1b[<0;10;5M\x1b[<0;10;5m', '\x1b[<64;10;5M', '\x1b[M #%', '\x1b[>0;276;0c', '\x1b]11;rgb:0000/0000/0000\x1b\\', '\x1b]10;rgb:ffff/ffff/ffff\x07', '\x1bP>|xterm.js(5.5.0)\x1b\\', '\x1b[I', '\x1b[O'];
    const { id, call, t } = await asked('feedback');
    await t.type(...reports, '\r');
    t.end();
    expect(lastNote(id)).toEqual({ kind: 'answer', body: TYPED });
    const r = await call('move_ticket', { status: 'done' });
    expect(r.denied).toBe(true);
    expect(r.text).toContain(UNHEARD);
    const words = await asked('feedback');
    await words.t.type(reports[0], 'go', reports[4], 'od', reports[1], '\r');
    words.t.end();
    expect(lastNote(words.id)).toEqual({ kind: 'answer', body: `good (${TYPED})` });
  });

  it('stores pasted lines joined by spaces, without paste markers or escape codes', async () => {
    const { id, t } = await asked();
    await t.type('\x1b[200~layout: grid\r\nthumbs:\tlarge\x1b[201~', '\x1bOA', ' ok', '\r');
    t.end();
    expect(lastNote(id)).toEqual({ kind: 'answer', body: `layout: grid thumbs: large ok (${TYPED})` });
  });

  it('a line typed to a Claude Code prompt is not feedback', async () => {
    const id = ticket('feedback');
    const call = await agent(id);
    const t = await terminal(id);
    srv.db.prepare("INSERT INTO notes (ticket_id, role, kind, body) VALUES (?, 'worker', 'question', ?)").run(id, `${PROMPT_ASK}\n1. Yes`);
    srv.db.prepare('UPDATE tickets SET needs_human = 1 WHERE id = ?').run(id);
    await t.type('2', '\r');
    t.end();
    expect(lastNote(id)).toEqual({ kind: 'answer', body: TYPED });
    expect((await call('move_ticket', { status: 'done' })).text).toContain(UNHEARD);
    expect(row(id).status).toBe('in_progress');
  });

  it('other text under a permission request grants nothing and keeps no words', async () => {
    const id = ticket();
    const call = await agent(id);
    const t = await terminal(id);
    try {
      expect((await call('request_permission', { level: 2, read_all: true, reason: 'x' })).denied).toBe(false);
      await t.type('sure thing later\r');
      expect(lastNote(id)).toEqual({ kind: 'answer', body: TYPED });
      expect(row(id)).toMatchObject({ agent_level: 0, read_all: 0, needs_human: 0 });
      expect(audits()).not.toContain('sure thing');
    } finally {
      t.end();
    }
  });
});
