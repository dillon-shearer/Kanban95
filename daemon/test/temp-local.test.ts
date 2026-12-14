import './home.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { worktreePath } from '../src/git.ts';
import { sweep } from '../src/janitor.ts';
import { killTree, tempRoot, type Session } from '../src/launcher.ts';
import { start } from '../src/server.ts';
import { localHome, pointerPath, repoKey } from '../src/settings.ts';
import { fakeCli } from './fake-cli.ts';
import { removeTemp } from './home.ts';

const bin = mkdtempSync(join(tmpdir(), 'k95-bin-'));
const FAKE = `
import { writeFileSync } from 'node:fs';
writeFileSync('fake-out.json', JSON.stringify({ env: process.env }));
console.log('FAKE UP');
setInterval(() => {}, 1000);
`;
const PATH0 = process.env.PATH;

let parent: string;
let repo: string;
let data: string;
let srv: Awaited<ReturnType<typeof start>>;
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' }).trim();
const waitFor = async (f: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};
const envOf = (env: Record<string, string>, name: string) => env[Object.keys(env).find((k) => k.toUpperCase() === name)!];

beforeAll(() => {
  writeFileSync(join(bin, 'fake.mjs'), FAKE);
  fakeCli(bin, 'codex', 'fake.mjs');
  process.env.PATH = bin + delimiter + PATH0;
});
afterAll(() => {
  process.env.PATH = PATH0;
  rmSync(bin, { recursive: true, force: true });
});

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'k95-'));
  repo = join(parent, 'Home Board');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'init');
  data = mkdtempSync(join(tmpdir(), 'k95-data-'));
  mkdirSync(localHome(), { recursive: true });
  writeFileSync(pointerPath(), data + '\n');
});
afterEach(async () => {
  await srv.close();
  rmSync(pointerPath(), { force: true });
  removeTemp(parent);
  removeTemp(data);
});

describe('session temp folder on the local disk', () => {
  it('for a repo folder named "Home Board" the temp path under the local home has no space', async () => {
    srv = await start({ repo });
    srv.db.prepare("INSERT INTO tickets (id, title, body, criteria) VALUES (7, 'T', 'b', 'c')").run();
    const s: Session = srv.launch({ ticketId: 7, template: 'execute', cli: 'codex', model: 'hang', effort: 'high' });
    await waitFor(() => s.scrollback().includes('FAKE UP'));
    const out = JSON.parse(readFileSync(join(worktreePath(repo, 7), 'fake-out.json'), 'utf8'));
    expect(repoKey(repo)).toContain(' ');
    for (const k of ['TEMP', 'TMP', 'TMPDIR']) {
      const added = relative(localHome(), envOf(out.env, k));
      expect(added.startsWith('..')).toBe(false);
      expect(added).not.toContain(' ');
    }
    killTree(s.pty);
    await s.done;
  });

  it('the janitor removes a leftover in the new temp root and the old <data folder>/tmp/<repo key>', async () => {
    srv = await start({ repo });
    const leftover = join(tempRoot(repo), '999');
    const old = join(data, 'tmp', repoKey(repo));
    mkdirSync(leftover, { recursive: true });
    mkdirSync(join(old, '555', 'sub'), { recursive: true });
    writeFileSync(join(old, '555', 'sub', 'f.txt'), 'x');
    await sweep({ db: srv.db, repo });
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(old)).toBe(false);
    const rows = srv.db.prepare("SELECT args_summary FROM audit WHERE tool = 'janitor.tmp' AND outcome = 'ok'").all() as { args_summary: string }[];
    expect(rows).toHaveLength(2);
  });
});
