import { describe, expect, it } from 'vitest';
import { turnState } from '../src/lifecycle.ts';
import { ended, jsonl, kinds, result, says, shell } from './background-rows.ts';

describe('turnState', () => {
  it.each(kinds)('%s holds the turn until it reports, is killed, crashes or is stopped', (_, start) => {
    expect(turnState(jsonl(start, says('waiting')))).toBe('waiting');
    for (const status of ['completed', 'killed', 'failed']) expect(turnState(jsonl(start, says('waiting'), ended('toolu_1', status), says('back')))).toBe('stopped');
    expect(turnState(jsonl(start, result('toolu_2', '{"message":"Successfully stopped task: b1 (sleep 9)","task_id":"b1"}'), says('stopped it')))).toBe('stopped');
  });

  it('one of two still running holds it', () => {
    const second = result('toolu_2', 'Command running in background with ID: b2.', { backgroundTaskId: 'b2' });
    expect(turnState(jsonl(shell, second, ended('toolu_1', 'completed'), says('one left')))).toBe('waiting');
    expect(turnState(jsonl(shell, second, result('toolu_3', '{"message":"Successfully stopped task: b1 (x)"}'), says('one left')))).toBe('waiting');
  });

  it('work started before the session was spawned died with the earlier process', () => {
    const start = result('toolu_1', 'Command running in background with ID: b1.', { backgroundTaskId: 'b1' }, 1000);
    expect(turnState(jsonl(start, says('resumed')), 2000)).toBe('stopped');
    expect(turnState(jsonl(start, says('waiting')), 500)).toBe('waiting');
  });

  it('a command whose output only quotes the words starts nothing', () => {
    expect(turnState(jsonl(result('toolu_1', 'log:\nCommand running in background with ID: b9.\nAsync agent launched'), says('read it')))).toBe('stopped');
  });

  it('a turn still in progress is busy, background work or not', () => {
    expect(turnState(jsonl(says('hi'), shell))).toBe('busy');
  });
});
