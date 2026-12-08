import './home.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelSetup, killTree, prepareWorktree, settingUp, tempRoot } from '../src/launcher.ts';
import { start } from '../src/server.ts';
import { fakeCli } from './fake-cli.ts';
import { removeTemp } from './home.ts';

vi.mock('node:fs/promises', async (real) => {
  const m = await real<typeof import('node:fs/promises')>();
  return { ...m, rm: (p: string, o: object) => (String(p).includes('stuck') ? Promise.reject(new Error('EBUSY: resource busy or locked')) : m.rm(p, o)) };
});

const bin = mkdtempSync(join(tmpdir(), 'k95-bin-'));
const PATH0 = process.env.PATH;
const FILES = 4000;

let repo: string;
let srv: Awaited<ReturnType<typeof start>>;
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' }).trim();
const waitFor = async (f: () => boolean, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};
const fill = (dir: string) => {
  for (let d = 0; d < 40; d++) {
    mkdirSync(join(dir, `d${d}`), { recursive: true });
    for (let f = 0; f < FILES / 40; f++) writeFileSync(join(dir, `d${d}`, `f${f}.txt`), 'x');
  }
};
const still = (dir: string) => existsSync(dirname(dir)) && readdirSync(dirname(dir)).some((n) => n === basename(dir) || n.startsWith(`${basename(dir)}.del-`));
const answeredWhile = async (dir: string) => {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/tickets`, { headers: { cookie: `k95=${srv.secret}` } });
  const there = still(dir);
  expect(r.status).toBe(200);
  return there;
};
const tmpRows = () => srv.db.prepare("SELECT outcome, args_summary FROM audit WHERE tool = 'janitor.tmp' ORDER BY id").all() as { outcome: string; args_summary: string }[];

beforeAll(() => {
  writeFileSync(join(bin, 'fake.mjs'), "console.log('FAKE UP');\nsetInterval(() => {}, 1000);\n");
  fakeCli(bin, 'codex', 'fake.mjs');
  process.env.PATH = bin + delimiter + PATH0;
});
afterAll(() => {
  process.env.PATH = PATH0;
  rmSync(bin, { recursive: true, force: true });
});
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'k95-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'init');
});
afterEach(async () => {
  await srv.close();
  removeTemp(tempRoot(repo));
  removeTemp(repo);
});

describe('temp folder delete does not block the daemon', () => {
  it('a session that ends with thousands of files in its temp folder: done after the run row and grant, HTTP served while the folder goes', async () => {
    srv = await start({ repo });
    srv.db.prepare("INSERT INTO tickets (id, title, body, criteria) VALUES (7, 'T', 'b', 'c')").run();
    const s = srv.launch({ ticketId: 7, template: 'execute', cli: 'codex', model: 'hang', effort: 'high' });
    await waitFor(() => s.scrollback().includes('FAKE UP'));
    const dir = join(tempRoot(repo), String(s.key));
    fill(dir);
    let ticks = 0;
    const timer = setInterval(() => still(dir) && ticks++, 1);
    killTree(s.pty);
    await s.done;
    expect(srv.db.prepare('SELECT ended_at FROM runs WHERE id = ?').get(s.runId)).toMatchObject({ ended_at: expect.any(String) });
    expect(srv.db.prepare('SELECT revoked_at FROM grants WHERE id = ?').get(s.grantId)).toMatchObject({ revoked_at: expect.any(String) });
    expect(await answeredWhile(dir)).toBe(true);
    await waitFor(() => !still(dir));
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
  });

  it('the daemon answers HTTP on start before the janitor has deleted a leftover temp folder, and the folder is gone afterwards', async () => {
    const left = join(tempRoot(repo), '555');
    fill(left);
    srv = await start({ repo });
    expect(await answeredWhile(left)).toBe(true);
    await waitFor(() => !still(left));
    await waitFor(() => tmpRows().length > 0);
    expect(tmpRows()).toEqual([{ outcome: 'ok', args_summary: expect.stringContaining('555') }]);
  });

  it('a temp folder delete that fails is logged as a janitor.tmp error row with its message', async () => {
    const stuck = join(tempRoot(repo), 'stuck');
    mkdirSync(stuck, { recursive: true });
    srv = await start({ repo });
    await waitFor(() => tmpRows().length > 0);
    expect(tmpRows()).toEqual([{ outcome: 'error', args_summary: expect.stringContaining('EBUSY: resource busy or locked') }]);
    expect(still(stuck)).toBe(true);
  });

  it('a setup that starts while the janitor is still deleting leftovers keeps its own setup-<id> temp folder', async () => {
    fill(join(tempRoot(repo), '555'));
    mkdirSync(join(tempRoot(repo), 'setup-7'), { recursive: true });
    srv = await start({ repo });
    srv.db.prepare("INSERT INTO tickets (id, title, body, criteria) VALUES (7, 'T', 'b', 'c')").run();
    const run = prepareWorktree(repo, 7, 'node -e "setTimeout(() => {}, 60000)"')!.catch(() => {});
    await waitFor(() => tmpRows().length === 2);
    expect(settingUp(7)).toBe(true);
    expect(existsSync(join(tempRoot(repo), 'setup-7'))).toBe(true);
    expect(still(join(tempRoot(repo), '555'))).toBe(false);
    await cancelSetup(7);
    await run;
  });
});
