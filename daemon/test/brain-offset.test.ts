// brain_search `offset` pages the newest-first listing of both brains, and each housekeeping ticket names the page its brain review starts at.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mint } from '../src/grants.ts';
import { housekeeping } from '../src/lifecycle.ts';
import { start } from '../src/server.ts';

type Row = { scope: string; id: number; title: string; created_at: string };
let srv: Awaited<ReturnType<typeof start>>;
let repo: string;
let worker: Client;

const list = async (args: Record<string, unknown> = {}): Promise<Row[]> => {
  const r = (await worker.callTool({ name: 'brain_search', arguments: args })) as { isError?: boolean; content: { text: string }[] };
  expect(r.isError).not.toBe(true);
  return JSON.parse(r.content[0].text);
};
const key = (r: Row) => `${r.scope}#${r.id}`;
const stamp = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
const add = (db: DatabaseSync, title: string, minute: number) =>
  db.prepare('INSERT INTO brain (title, body, tags, created_at) VALUES (?, ?, ?, ?)').run(title, 'pagination body', 'page', stamp(minute));
const offsetOf = (body: string) => /^Brain review: start at offset (\d+)\.$/m.exec(body)?.[1];
const nextOffset = () => offsetOf(housekeeping(srv.board, 'Follow the housekeeping brief.', false).body);

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'k95-offset-'));
  srv = await start({ repo });
  srv.db.prepare("INSERT INTO tickets (title) VALUES ('one')").run();
  const { token } = mint(srv.db, { ticket: 1, role: 'worker', ttlMs: 60_000 });
  worker = new Client({ name: 'test', version: '0' });
  await worker.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
});
afterAll(async () => {
  await worker.close();
  await srv.close();
  rmSync(repo, { recursive: true, force: true });
});

describe('brain review offset on a small brain', () => {
  it('is 0 for every housekeeping ticket while the brains hold 50 rows or fewer, and 0 with no rows at all', () => {
    expect(nextOffset()).toBe('0');
    for (let i = 0; i < 30; i++) add(srv.db, `small project ${i}`, i);
    for (let i = 0; i < 20; i++) add(srv.board.brain, `small global ${i}`, i);
    expect(nextOffset()).toBe('0');
    expect(nextOffset()).toBe('0');
    srv.db.prepare("DELETE FROM tickets WHERE template = 'housekeeping'").run();
  });
});

describe('brain_search offset', () => {
  // 130 rows: 70 project, 60 global. Many share a created_at across the brains and inside one brain, so only a total order pages cleanly.
  beforeAll(() => {
    for (let i = 30; i < 70; i++) add(srv.db, `project ${i}`, Math.floor(i / 3));
    for (let i = 20; i < 60; i++) add(srv.board.brain, `global ${i}`, Math.floor(i / 3));
  });

  it('offset 0 is the listing with no offset: newest first, project before global on a tie, then the higher id', async () => {
    const plain = await list({ limit: 50 });
    expect(await list({ limit: 50, offset: 0 })).toEqual(plain);
    expect(plain).toHaveLength(50);
    const sorted = [...plain].sort((x, y) => y.created_at.localeCompare(x.created_at) || y.scope.localeCompare(x.scope) || y.id - x.id);
    expect(plain.map(key)).toEqual(sorted.map(key));
    expect(new Set(plain.map((r) => r.scope))).toEqual(new Set(['project', 'global']));
  });

  it('offset 50 returns the next rows and shares none with offset 0; the pages together are every row once', async () => {
    const pages = [await list({ limit: 50 }), await list({ limit: 50, offset: 50 }), await list({ limit: 50, offset: 100 })];
    expect(pages.map((p) => p.length)).toEqual([50, 50, 30]);
    const first = new Set(pages[0].map(key));
    expect(pages[1].filter((r) => first.has(key(r)))).toEqual([]);
    expect(new Set(pages.flat().map(key)).size).toBe(130);
    const oldestOfFirst = pages[0].at(-1)!.created_at;
    expect(pages[1].every((r) => r.created_at <= oldestOfFirst)).toBe(true);
  });

  it('an offset inside a page continues the same order', async () => {
    const all = [...await list({ limit: 50 }), ...await list({ limit: 50, offset: 50 })];
    expect((await list({ limit: 10, offset: 45 })).map(key)).toEqual(all.slice(45, 55).map(key));
  });

  it('an offset at or past the last row returns an empty list', async () => {
    expect(await list({ limit: 50, offset: 130 })).toEqual([]);
    expect(await list({ limit: 50, offset: 5000 })).toEqual([]);
  });

  it('a search and an id fetch ignore the offset; a negative or fractional one is refused', async () => {
    expect(await list({ query: 'pagination', limit: 5, offset: 50 })).toEqual(await list({ query: 'pagination', limit: 5 }));
    expect((await list({ id: 1, offset: 50 })).map(key)).toEqual(['project#1']);
    for (const offset of [-1, 1.5]) {
      const r = (await worker.callTool({ name: 'brain_search', arguments: { offset } })) as { isError?: boolean };
      expect(r.isError).toBe(true);
    }
  });
});

describe('brain review offset on 130 rows', () => {
  it('the first housekeeping ticket starts at 0, the second at 50, the third at 100, and the fourth wraps to 0', () => {
    const t = housekeeping(srv.board, 'Scheduled after 10 tickets reached Done. Follow the housekeeping brief.', false);
    expect(t.body).toBe('Scheduled after 10 tickets reached Done. Follow the housekeeping brief.\n\nBrain review: start at offset 0.');
    expect(nextOffset()).toBe('50');
    expect(nextOffset()).toBe('100');
    expect(nextOffset()).toBe('0');
    expect(nextOffset()).toBe('50');
  });
});
