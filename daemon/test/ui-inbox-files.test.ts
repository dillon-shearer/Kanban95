import './home.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { until } from './cdp.ts';
import { postDeliverable } from '../src/deliverables.ts';
import { changed } from '../src/lifecycle.ts';
import { db, page, base, ticket, click } from './ui.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const data = mkdtempSync(join(tmpdir(), 'k95-files-'));
afterAll(() => rmSync(data, { recursive: true, force: true }));

const post = (id: number, name: string, bytes: string | Buffer = 'x') => {
  const file = join(data, name);
  writeFileSync(file, bytes);
  postDeliverable(db, file, id, name);
  changed(null);
  return file;
};
const sel = (s: string) => JSON.stringify(s);
const buttons = (row: string) => page.evaluate<string[]>(`[...document.querySelectorAll(${sel(`${row} button`)})].map((b) => b.textContent)`);

describe('ui-inbox-files', { timeout: 60_000 }, () => {
  it('shows a posted picture inside the open question, hides its own entry until the answer, and keeps typed text', async () => {
    const id = ticket('Pick a tone', { status: 'in_progress', needs_human: 1 });
    db.prepare("INSERT INTO notes (ticket_id, role, kind, body) VALUES (?, 'worker', 'question', 'Which tone?')").run(id);
    const png = post(id, 'tones.png', PNG);
    try {
      await page.goto(base);
      await click('#inbox-count');
      const box = `.k95-question[data-ticket="${id}"]`;
      const row = `${box} .k95-file[data-folder=${sel(png)}]`;
      await until(() => page.evaluate(`!!document.querySelector(${sel(`${row} img`)})?.naturalWidth`), 'the thumbnail to load');
      expect(await page.evaluate(`document.querySelector(${sel(`${row} b`)}).textContent`)).toBe('tones.png');
      expect(await page.evaluate(`document.querySelector(${sel(`${row} b`)}).title`)).toBe(png);
      expect(await buttons(row)).toEqual(['Open file', 'Open folder']);
      expect(await page.evaluate(`!!document.querySelector(${sel(`${box} .k95-file + .k95-md`)})`)).toBe(true);
      expect(await page.evaluate(`!!document.querySelector(${sel(`.k95-deliverable[data-folder=${sel(png)}]`)})`)).toBe(false);

      await page.evaluate(`document.querySelector(${sel(`${box} textarea`)}).value = 'Tone C'`);
      const exe = post(id, 'tool.exe');
      const dir = join(data, 'out');
      mkdirSync(dir, { recursive: true });
      postDeliverable(db, dir, id, 'out');
      changed(null);
      await until(() => page.evaluate(`document.querySelectorAll(${sel(`${box} .k95-file`)}).length === 3`), 'the new files in the question');
      expect(await page.evaluate(`document.querySelector(${sel(`${box} textarea`)}).value`)).toBe('Tone C');
      for (const f of [exe, dir]) expect(await buttons(`${box} .k95-file[data-folder=${sel(f)}]`), f).toEqual(['Open folder']);
      expect(await page.evaluate(`[...document.querySelectorAll(${sel(`${box} .k95-file b`)})].map((b) => b.textContent)`)).toEqual(['out', 'tool.exe', 'tones.png']);

      await page.evaluate(`document.querySelector(${sel(`${box} > button`)}).click()`);
      const entry = `.k95-deliverable[data-folder=${sel(png)}]`;
      await until(() => page.evaluate(`!!document.querySelector(${sel(entry)})`), 'the file entry back after the answer', 10_000);
      expect(await page.evaluate(`document.querySelector(${sel(`${entry} legend`)}).textContent`)).toBe('tones.png');
      expect(await buttons(entry)).toEqual(['Open file', 'Open folder', 'Dismiss']);
    } finally {
      db.prepare('UPDATE tickets SET needs_human = 0 WHERE id = ?').run(id);
      db.prepare('DELETE FROM deliverables WHERE ticket_id = ?').run(id);
    }
  });

  it('a posted file that was removed shows its name and no open buttons', async () => {
    const id = ticket('Gone file', { status: 'in_progress' });
    const file = post(id, 'gone.png', PNG);
    rmSync(file);
    try {
      await page.goto(base);
      await click('#inbox-count');
      const entry = `.k95-deliverable[data-folder=${sel(file)}]`;
      await until(() => page.evaluate(`!!document.querySelector(${sel(entry)})`), 'the entry');
      expect(await page.evaluate(`document.querySelector(${sel(`${entry} .k95-file`)}).textContent`)).toBe('gone.pngno longer exists');
      expect(await page.evaluate(`!!document.querySelector(${sel(`${entry} img`)})`)).toBe(false);
      expect(await buttons(entry)).toEqual(['Dismiss']);
    } finally {
      db.prepare('DELETE FROM deliverables WHERE ticket_id = ?').run(id);
    }
  });
});
