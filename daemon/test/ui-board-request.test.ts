import './home.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { until } from './cdp.ts';
import { srv, db, page, base, repo, click } from './ui.ts';

describe('ui-board-request', { timeout: 60_000 }, () => {
  it('shows a pending board request with its folder, colour and repo, counts it, and Refuse creates nothing', async () => {
    const path = join(repo, '..', 'k95-ui-requested-board');
    const id = Number(db.prepare("INSERT INTO board_requests (path, colour, repo_name, repo_public, reason, role) VALUES (?, '#123456', 'skin-kit', 1, 'split the skins out', 'planner')")
      .run(path).lastInsertRowid);
    await page.goto(base);
    await until(async () => (await page.evaluate<string>(`document.getElementById('inbox-count').textContent`)).startsWith('Inbox'), 'the taskbar');
    await until(() => page.evaluate(`document.getElementById('inbox-count').classList.contains('flag')`), 'the flagged Inbox count');
    await click('#inbox-count');
    const box = `.k95-board-request[data-request="${id}"]`;
    await until(() => page.evaluate(`!!document.querySelector('${box}')`), 'the request in the Inbox');
    expect(await page.evaluate(`document.querySelector('${box} pre').textContent`))
      .toBe(`Folder: ${path}\nColour: #123456\nRepo: GitHub repo skin-kit (public) as origin\nWhy: split the skins out`);
    expect(await page.evaluate(`[...document.querySelectorAll('${box} button')].map((b) => b.textContent)`)).toEqual(['Approve', 'Refuse']);
    await click(`${box} button:last-child`);
    await until(() => (db.prepare('SELECT status FROM board_requests WHERE id = ?').get(id) as { status: string }).status === 'refused', 'the refusal');
    await until(() => page.evaluate(`!document.querySelector('${box}')`), 'the request to leave the Inbox');
    expect(existsSync(path)).toBe(false);
    expect((await (await fetch(`${base}api/board-requests`, { headers: { cookie: `k95=${srv.secret}` } })).json())).toEqual([]);
  });
});
