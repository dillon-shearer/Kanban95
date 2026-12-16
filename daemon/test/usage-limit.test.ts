import './home.ts';
import { appendFileSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sessionsOf, transcriptFile } from '../src/launcher.ts';
import { apiStop, LIMIT, NUDGE, SILENCE } from '../src/lifecycle.ts';
import { notes, post, t, ticket, until } from './board.ts';

const entry = (error: string, text: string, resetsAt?: number) => ({
  type: 'assistant',
  timestamp: new Date().toISOString(),
  error,
  isApiErrorMessage: true,
  ...(resetsAt === undefined ? {} : { quotaLimits: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' } }),
  message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'stop_sequence' },
});

describe('usage limits and logins', { timeout: 60_000 }, () => {
  const saved = { silence: { ...SILENCE }, nudge: { ...NUDGE }, limit: { ...LIMIT } };
  beforeAll(() => Object.assign(SILENCE, { every: 50 }) && Object.assign(NUDGE, { quiet: 60_000 }));
  afterAll(() => Object.assign(SILENCE, saved.silence) && Object.assign(NUDGE, saved.nudge) && Object.assign(LIMIT, saved.limit));
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const typed = (id: number) => (sessionsOf(id)[0]?.scrollback() ?? '').split(/\r?\n/).filter((l) => l.includes('TYPED ')).length;
  const stopped = async (line: object) => {
    const id = ticket('Limited', { model: 'stops' });
    await post(`/api/tickets/${id}/launch`);
    await until(() => sessionsOf(id)[0]?.scrollback().includes('FAKE stops'), 'the fake agent to start', 20_000);
    const f = transcriptFile(sessionsOf(id)[0]);
    await until(() => f && /progress report/.test(readFileSync(f, 'utf8')), 'its first report');
    appendFileSync(f!, JSON.stringify(line) + '\n');
    NUDGE.quiet = 200;
    return id;
  };

  it('a rate limit gets no nudge and no flag before its reset plus the grace, then is flagged', async () => {
    Object.assign(LIMIT, { grace: 1500 });
    const resets = Math.ceil(Date.now() / 1000) + 2;
    const id = await stopped(entry('rate_limit', "You've hit your 5-hour limit · resets 5:10pm (America/New_York)", resets));
    while (Date.now() < resets * 1000 + 1200) {
      expect(t(id).flags.needs_human).toBe(false);
      await pause(100);
    }
    expect(typed(id)).toBe(0);
    await until(() => t(id).flags.needs_human, 'the flag once the grace passed', 5_000);
    expect(typed(id)).toBe(0);
    const [note] = notes(id, 'failure');
    expect(note).toMatch(/^agent silent after a usage limit: .* after its reset at /);
    expect(note).toContain(new Date(resets * 1000).toISOString());
  });

  it('a limit that resets more than 24 hours away is flagged at once with its reset time', async () => {
    Object.assign(LIMIT, { grace: 30 * 60_000 });
    const resets = Math.floor(Date.now() / 1000) + 3 * 24 * 3600;
    const id = await stopped(entry('rate_limit', "You've hit your weekly limit · resets Dec 19, 5pm", resets));
    await until(() => t(id).flags.needs_human, 'the flag', 5_000);
    expect(typed(id)).toBe(0);
    expect(notes(id, 'failure')[0]).toContain(`resets ${new Date(resets * 1000).toISOString()}, more than 24 hours away`);
  });

  it('an expired login is flagged at once without a nudge, and the note names /login', async () => {
    const id = await stopped(entry('authentication_failed', 'Login reached its time limit · Please run /login'));
    await until(() => t(id).flags.needs_human, 'the flag', 5_000);
    expect(typed(id)).toBe(0);
    expect(notes(id, 'failure')[0]).toMatch(/^Claude Code's login expired .*Run \/login in a normal Claude Code terminal, then restart the ticket\./);
    await pause(800);
    expect(typed(id)).toBe(0);
  });

  it('a limit with no reset time to read is flagged once LIMIT.unknown has passed', async () => {
    Object.assign(LIMIT, { unknown: 2500 });
    const started = Date.now();
    const id = await stopped(entry('rate_limit', 'limit reached'));
    await until(() => t(id).flags.needs_human, 'the flag', 10_000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2500);
    expect(typed(id)).toBe(0);
    expect(notes(id, 'failure')[0]).toContain('with no reset time to read');
  });

  it('with no reset time in the entry, the time shown is read, else the wait is LIMIT.unknown from the error', () => {
    const at = new Date(2026, 11, 14, 14, 30).getTime();
    const line = (text: string) => JSON.stringify({ ...entry('rate_limit', text), timestamp: new Date(at).toISOString() });
    expect(apiStop(line('limit reached · resets 5:10pm'))?.resets).toBe(new Date(2026, 11, 14, 17, 10).getTime());
    expect(apiStop(line('limit reached · resets 2am'))?.resets).toBe(new Date(2026, 11, 15, 2, 0).getTime());
    expect(apiStop(line('limit reached'), 'Usage limit reached - set to continue automatically at 5:10pm')?.resets).toBe(new Date(2026, 11, 14, 17, 10).getTime());
    expect(apiStop(line('limit reached'))?.resets).toBeUndefined();
    expect(apiStop(line('limit reached'))?.at).toBe(at);
    expect(apiStop(line('x') + '\n' + JSON.stringify({ type: 'user', message: { role: 'user', content: 'go on' } }))).toBeUndefined();
  });
});
