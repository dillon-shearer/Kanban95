import './home.ts';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { postDeliverable } from '../src/deliverables.ts';
import { start } from '../src/server.ts';

vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>();
  return { ...real, spawn: vi.fn(() => ({ once() { return this; }, unref() {} })) };
});

let repo: string;
let data: string;
let srv: Awaited<ReturnType<typeof start>>;
const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
const win = process.platform === 'win32';
const spawned = (target: string) => [cmd, [win ? `"${target}"` : target], { detached: true, stdio: 'ignore', ...(win && { windowsVerbatimArguments: true }) }];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const req = (method: string, path: string, body?: unknown, cookie = true) =>
  fetch(`http://127.0.0.1:${srv.port}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie && { cookie: `k95=${srv.secret}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const openFile = (folder: string) => req('POST', '/deliverables/open', { folder, file: true });
const thumb = (folder: string, cookie = true) => req('GET', `/deliverables/thumb?folder=${encodeURIComponent(folder)}`, undefined, cookie);
const listed = async (folder: string) => ((await (await req('GET', '/deliverables')).json()) as { folder: string }[]).find((d) => d.folder === folder);
const post = (name: string, bytes: string | Buffer = 'x') => {
  const file = join(data, name);
  writeFileSync(file, bytes);
  postDeliverable(srv.db, file, 1, name);
  return file;
};

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'k95-'));
  data = mkdtempSync(join(tmpdir(), 'k95-data-'));
  srv = await start({ repo });
  srv.db.prepare("INSERT INTO tickets (title, status) VALUES ('one', 'in_progress')").run();
});
afterAll(async () => {
  await srv.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

describe('Open file on a posted deliverable', () => {
  it('opens a listed type itself, without a shell, and the list says it is a picture', async () => {
    const file = post('shot.PNG', PNG);
    expect(await listed(file)).toMatchObject({ name: 'shot.PNG', exists: true, openable: true, image: true });
    expect((await openFile(file)).status).toBe(204);
    expect(vi.mocked(spawn)).toHaveBeenLastCalledWith(...spawned(file));
  });

  it('passes a name with a comma and no space to the opener as one quoted path, for Open file and Open folder', async () => {
    const file = post('report,final.png', PNG);
    expect((await openFile(file)).status).toBe(204);
    expect(vi.mocked(spawn)).toHaveBeenLastCalledWith(...spawned(file));
    const dir = join(data, 'a,b');
    mkdirSync(dir);
    postDeliverable(srv.db, dir, 1, 'a,b');
    expect((await req('POST', '/deliverables/open', { folder: dir })).status).toBe(204);
    expect(vi.mocked(spawn)).toHaveBeenLastCalledWith(...spawned(dir));
  });

  it('refuses a program, a script and a folder, also when the request is sent directly; Open folder still works', async () => {
    const dir = join(data, 'out');
    mkdirSync(dir);
    postDeliverable(srv.db, dir, 1, 'out');
    for (const folder of [post('tool.exe'), post('run.ps1'), post('go.cmd'), dir]) {
      expect(await listed(folder), folder).toMatchObject({ openable: false, image: false });
      const before = vi.mocked(spawn).mock.calls.length;
      const res = await openFile(folder);
      expect(res.status, folder).toBe(404);
      expect(await res.text()).toContain('is not a type Open file may open');
      expect(vi.mocked(spawn).mock.calls.length).toBe(before);
      expect((await req('POST', '/deliverables/open', { folder })).status).toBe(204);
    }
  });

  it('refuses a link named .png that points at a program or a folder', async () => {
    const exe = post('real.exe');
    const links: string[] = [];
    try {
      symlinkSync(exe, join(data, 'fake.png'), 'file');
      links.push(join(data, 'fake.png'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    }
    mkdirSync(join(data, 'tools'));
    symlinkSync(join(data, 'tools'), join(data, 'dir.png'), 'junction');
    links.push(join(data, 'dir.png'));
    for (const link of links) {
      postDeliverable(srv.db, link, 1, 'link');
      expect(await listed(link), link).toMatchObject({ openable: false, image: false });
      const before = vi.mocked(spawn).mock.calls.length;
      expect((await openFile(link)).status, link).toBe(404);
      expect(vi.mocked(spawn).mock.calls.length).toBe(before);
      expect((await thumb(link)).status, link).toBe(404);
    }
  });

  it('a removed file is listed as gone and Open file reports it', async () => {
    const file = post('gone.png', PNG);
    rmSync(file);
    expect(await listed(file)).toMatchObject({ exists: false, openable: false, image: false });
    const res = await openFile(file);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('no longer exists');
  });
});

describe('thumbnail route', () => {
  it('serves a posted picture with its type', async () => {
    const file = post('pic.png', PNG);
    const res = await thumb(file);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);
  });

  it('returns 404 for a picture with no Inbox entry and for a posted file that is not a picture', async () => {
    const stray = join(data, 'stray.png');
    writeFileSync(stray, PNG);
    expect((await thumb(stray)).status).toBe(404);
    expect((await thumb(post('notes.txt'))).status).toBe(404);
    expect((await thumb('')).status).toBe(404);
  });

  it('refuses a request without the login cookie', async () => {
    const file = post('locked.png', PNG);
    expect((await thumb(file, false)).status).toBe(401);
  });
});
