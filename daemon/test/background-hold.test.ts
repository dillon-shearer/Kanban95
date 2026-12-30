import './home.ts';
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sessionsOf, transcriptFile } from '../src/launcher.ts';
import { NUDGE, NUDGE_LINE, SILENCE } from '../src/lifecycle.ts';
import { ended, jsonl, kinds, says, shell, type Row } from './background-rows.ts';
import { notes, post, t, ticket, until } from './board.ts';

describe('the silence watch with background work', { timeout: 60_000 }, () => {
  const silence0 = { ...SILENCE };
  const nudge0 = { ...NUDGE };
  const settings = (idle_minutes: number) => writeFileSync(join(process.env.USERPROFILE!, '.kanban95', 'settings.json'), JSON.stringify({ idle_minutes }));
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const typed = (id: number) => sessionsOf(id)[0].scrollback().includes('TYPED ');
  beforeAll(() => Object.assign(SILENCE, { every: 50, minute: 800 }));
  beforeEach(() => {
    settings(600);
    Object.assign(NUDGE, { quiet: 600_000 });
  });
  afterEach(() => rmSync(join(process.env.USERPROFILE!, '.kanban95', 'settings.json'), { force: true }));
  afterAll(() => Object.assign(SILENCE, silence0) && Object.assign(NUDGE, nudge0));
  const quietWith = async (...rows: Row[]) => {
    const id = ticket('Waits', { model: 'stops' });
    await post(`/api/tickets/${id}/launch`);
    await until(() => sessionsOf(id)[0]?.scrollback().includes('FAKE stops'), 'the fake agent to start', 20_000);
    const f = transcriptFile(sessionsOf(id)[0])!;
    await until(() => /progress report/.test(readFileSync(f, 'utf8')), 'its first report');
    appendFileSync(f, jsonl(...rows));
    return { id, f };
  };

  it.each(kinds.filter(([name]) => !name.includes('moved')))('%s running: no silence flag and no line typed, past both limits', async (_, start) => {
    const { id } = await quietWith(start, says('waiting for it'));
    settings(1);
    Object.assign(NUDGE, { quiet: 200 });
    await pause(2500);
    expect(t(id).flags.needs_human).toBe(false);
    expect(notes(id, 'failure')).toEqual([]);
    expect(typed(id)).toBe(false);
  });

  it('killed work starts the silence minutes again from its end, then the ticket is flagged', async () => {
    const { id, f } = await quietWith(shell, says('waiting for it'));
    settings(1);
    await pause(1500);
    expect(t(id).flags.needs_human).toBe(false);
    const at = Date.now();
    appendFileSync(f, jsonl(ended('toolu_1', 'killed'), says('it ended')));
    await until(() => t(id).flags.needs_human, 'the silence flag', 10_000);
    expect(Date.now() - at).toBeGreaterThanOrEqual(800);
    expect(notes(id, 'failure')[0]).toMatch(/^agent silent for 1 min/);
  });

  it('the line is typed a full quiet period after the work ends, not at once', async () => {
    const { id, f } = await quietWith(shell, says('waiting for it'));
    Object.assign(NUDGE, { quiet: 800 });
    await pause(1500);
    expect(typed(id)).toBe(false);
    const at = Date.now();
    appendFileSync(f, jsonl(ended('toolu_1', 'killed'), says('it was killed')));
    await until(() => typed(id), 'the line', 10_000);
    expect(Date.now() - at).toBeGreaterThanOrEqual(800);
    expect(sessionsOf(id)[0].scrollback()).toContain(`TYPED ${NUDGE_LINE.worker}`);
  });

  it('with no background work the quiet agent is still flagged', async () => {
    const { id } = await quietWith(says('nothing running'));
    settings(1);
    await until(() => t(id).flags.needs_human, 'the silence flag', 10_000);
  });
});
