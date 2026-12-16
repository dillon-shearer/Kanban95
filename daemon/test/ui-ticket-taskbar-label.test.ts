import './home.ts';
import { expect, it } from 'vitest';
import { until } from './cdp.ts';
import { base, page, ticket } from './ui.ts';

const task = (wid: string) => `(() => { const b = document.querySelector('[data-task="${wid}"]'); return b && [b.lastChild.textContent, b.title, b.getAttribute('aria-label')]; })()`;

it('a ticket window\'s taskbar button starts with its number; the title bar and tooltip keep the full title; a new ticket keeps "New ticket"', { timeout: 60_000 }, async () => {
  const id = ticket('Find improvements');
  const full = `Ticket #${id} — Find improvements`;
  await page.goto(base);
  await until(() => page.evaluate(`!!document.querySelector('.card[data-id="${id}"]')`), 'the card', 30_000);
  await page.evaluate(`document.querySelector('.card[data-id="${id}"]').dispatchEvent(new MouseEvent('dblclick'))`);
  await until(async () => (await page.evaluate(task(`ticket-${id}`)) as string[] | null)?.[1] === full, 'the full title', 30_000);
  expect(await page.evaluate(task(`ticket-${id}`))).toEqual([`#${id} Find improvements`, full, full]);
  expect(await page.evaluate(`document.querySelector('[data-win="ticket-${id}"] .title-bar-text').textContent`)).toBe(full);
  await page.evaluate(`document.querySelector('[data-pin="New ticket"]').click()`);
  await until(() => page.evaluate(`!!document.querySelector('[data-task="ticket-new"]')`), 'the new ticket button', 30_000);
  expect(await page.evaluate(task('ticket-new'))).toEqual(['New ticket', 'New ticket', 'New ticket']);
});
