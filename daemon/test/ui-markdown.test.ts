import './home.ts';
import { describe, expect, it } from 'vitest';
import { until } from './cdp.ts';
import { base, click, db, page, ticket } from './ui.ts';

const render = <T>(text: string, read: string) =>
  page.evaluate<T>(`import('/markdown.js').then(({ markdown }) => { const md = markdown(${JSON.stringify(text)}); document.body.append(md); try { return (${read})(md); } finally { md.remove(); } })`);

const NOTE = [
  '## Summary',
  'Changed **two** files and `ui/app.js`.',
  '- first',
  '- second',
  '1. one',
  '2. two',
  '```',
  'const  x = 1;',
  '  indented',
  '```',
].join('\n');

describe('ui-markdown', { timeout: 60_000 }, () => {
  it('formats a heading, bold, both lists, inline code and a code block, leaving no marks', async () => {
    await page.goto(base);
    const r = await render<Record<string, unknown>>(NOTE, `(md) => ({
      heading: md.querySelector('.k95-md-h')?.textContent,
      bold: md.querySelector('p b')?.textContent,
      code: md.querySelector('p code')?.textContent,
      bullets: [...md.querySelectorAll('ul > li')].map((li) => li.textContent),
      numbers: [...md.querySelectorAll('ol > li')].map((li) => li.textContent),
      block: md.querySelector('pre')?.textContent,
      blockFont: getComputedStyle(md.querySelector('pre')).fontFamily,
      textFont: getComputedStyle(md.querySelector('p')).fontFamily,
      text: md.textContent })`);
    expect(r).toMatchObject({ heading: 'Summary', bold: 'two', code: 'ui/app.js', bullets: ['first', 'second'], numbers: ['one', 'two'], block: 'const  x = 1;\n  indented' });
    expect(r.text).not.toMatch(/##|\*\*|`/);
    expect(r.blockFont).toMatch(/Consolas/);
    expect(r.textFont).not.toMatch(/Consolas/);
  });

  it('shows HTML and markdown links and images as typed and creates no element for them', async () => {
    const text = 'See <img src=x onerror="window.k95Pwned=1"> and <script>window.k95Pwned=1</script>\n[the docs](https://example.com) ![pic](x.png)';
    const r = await render<{ text: string; tags: string[] }>(text, `(md) => ({ text: md.textContent, tags: [...md.querySelectorAll('*')].map((e) => e.tagName) })`);
    expect(r.text).toBe(text);
    expect(r.tags).toEqual(['P']);
    expect(await page.evaluate('window.k95Pwned ?? null')).toBe(null);
  });

  it('keeps single line breaks, a table and 4-space lines as typed, and an unpaired mark as typed', async () => {
    const r = await render<{ p: string; pre: string[]; tags: string[] }>(
      'Pick one:\nA) red\nB) blue **bold\n| a  | b |\n|----|---|\n    four  spaces\nan ` alone',
      `(md) => ({ p: md.querySelector('p').textContent, pre: [...md.querySelectorAll('pre')].map((e) => e.textContent), tags: [...md.querySelectorAll('*')].map((e) => e.tagName) })`);
    expect(r.p).toBe('Pick one:\nA) red\nB) blue **bold');
    expect(r.pre).toEqual(['| a  | b |\n|----|---|\n    four  spaces']);
    expect(r.tags).toEqual(['P', 'PRE', 'P']);
  });

  it('uses the formatter in the Notes tab and for an Inbox question', async () => {
    const id = ticket('Formatted', { status: 'in_progress', needs_human: 1 });
    db.prepare("INSERT INTO notes (ticket_id, role, kind, body) VALUES (?, 'worker', 'question', ?)").run(id, '## Which colour?\n- **red**\n- `blue`');
    try {
      await page.goto(base);
      await click('#inbox-count');
      const box = `.k95-question[data-ticket="${id}"]`;
      await until(() => page.evaluate(`!!document.querySelector('${box} .k95-md li b')`), 'the formatted question in the Inbox');
      expect(await page.evaluate(`document.querySelector('${box} .k95-md-h').textContent`)).toBe('Which colour?');

      await page.evaluate(`document.querySelector('.card[data-id="${id}"]').dispatchEvent(new MouseEvent('dblclick'))`);
      await until(() => page.evaluate(`!!document.querySelector('[data-win="ticket-${id}"]')`), 'the ticket window');
      await page.evaluate(`[...document.querySelectorAll('[data-win="ticket-${id}"] [role=tab] a')].find((t) => t.textContent === 'Notes').click()`);
      const note = `[data-win="ticket-${id}"] .k95-notes .k95-md`;
      await until(() => page.evaluate(`!!document.querySelector('${note} li code')`), 'the formatted note');
      expect(await page.evaluate(`document.querySelector('${note}').textContent`)).toBe('Which colour?redblue');
    } finally {
      db.prepare('UPDATE tickets SET needs_human = 0 WHERE id = ?').run(id);
    }
  });
});

describe('ui-markdown edges', { timeout: 60_000 }, () => {
  it('keeps the typed list numbers and shows an unclosed fence as typed', async () => {
    await page.goto(base);
    const r = await render<{ starts: number[]; text: string; pre: number }>('3. three\n\n7. seven\n```\nno end', `(md) => ({
      starts: [...md.querySelectorAll('ol')].map((e) => e.start),
      text: md.querySelector('p').textContent,
      pre: md.querySelectorAll('pre').length })`);
    expect(r).toEqual({ starts: [3, 7], text: '```\nno end', pre: 0 });
  });
});
