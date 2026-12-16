import './home.ts';
import { afterEach, expect, it } from 'vitest';
import { until } from './cdp.ts';
import { base, db, page, ticket } from './ui.ts';

const card = (id: number) => page.evaluate<{ badges: string[]; rows: number; title: string } | null>(`(() => {
  const c = document.querySelector('.card[data-id="${id}"]');
  return c && { badges: [...c.querySelectorAll('.badge')].map((b) => b.textContent), rows: c.querySelectorAll('.badges').length, title: c.title };
})()`);
const ready = (id: number) => until(async () => (await card(id))?.title.includes('CLI claude') ?? false, 'the card with models loaded', 30_000);

afterEach(() => { db.exec('DELETE FROM tickets'); });

it('a card on the defaults shows no model, effort or CLI badge and no empty badge row, and its tooltip names the inherited values', { timeout: 60_000 }, async () => {
  const id = ticket('All defaults');
  await page.goto(base);
  await ready(id);
  expect(await card(id)).toEqual({ badges: [], rows: 0, title: 'Model work, effort low, CLI claude' });
});

it('a card with its own effort shows only that badge of the three, before the other badges in order', { timeout: 60_000 }, async () => {
  const id = ticket('Own effort', { effort: 'high', tags: 'ui', retry: 2, agent_level: 1 });
  await page.goto(base);
  await ready(id);
  expect(await card(id)).toEqual({ badges: ['high', 'ui', 'retry 2', 'L1'], rows: 1, title: 'Model work, effort high, CLI claude' });
});

it('a card whose CLI has no model configured still shows "no model"', { timeout: 60_000 }, async () => {
  const id = ticket('Codex has none', { cli: 'codex' });
  await page.goto(base);
  await until(async () => (await card(id))?.title.includes('CLI codex') ?? false, 'the card', 30_000);
  expect(await card(id)).toEqual({ badges: ['no model', 'codex'], rows: 1, title: 'Model none, effort medium, CLI codex' });
});
