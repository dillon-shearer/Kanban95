import { describe, expect, it } from 'vitest';
import { turnState } from '../src/lifecycle.ts';
import { agent, ended, jsonl, kinds, result, says, shell } from './background-rows.ts';

describe('turnState', () => {
  it.each(kinds)('%s holds the turn until it reports, is killed, crashes or is stopped', (_, start) => {
    expect(turnState(jsonl(start, says('waiting')))).toBe('waiting');
    for (const status of ['completed', 'killed', 'failed']) expect(turnState(jsonl(start, says('waiting'), ended('toolu_1', status), says('back')))).toBe('stopped');
    expect(turnState(jsonl(start, result('toolu_2', '{"message":"Successfully stopped task: b1 (sleep 9)","task_id":"b1"}'), says('stopped it')))).toBe('stopped');
  });

  it('a subagent resumed after it reported or was stopped holds the turn again until the resumed run ends', () => {
    const resumed = result('toolu_3', '{"success":true,"message":"Resuming agent b1","resumedAgentId":"b1"}', { success: true, resumedAgentId: 'b1' });
    const stop = (id: string) => result(id, '{"message":"Successfully stopped task: b1 (review)","task_id":"b1"}');
    for (const first of [ended('toolu_1', 'completed'), stop('toolu_2')]) {
      const quiet = [agent, first, resumed, says('waiting')];
      expect(turnState(jsonl(...quiet))).toBe('waiting');
      expect(turnState(jsonl(...quiet, first, says('compacted')))).toBe('waiting');
      for (const status of ['completed', 'killed', 'failed']) expect(turnState(jsonl(...quiet, ended('toolu_3', status), says('back')))).toBe('stopped');
      expect(turnState(jsonl(...quiet, stop('toolu_4'), says('stopped it')))).toBe('stopped');
      expect(turnState(jsonl(...quiet, stop('toolu_4'), agent, resumed, says('compacted')))).toBe('stopped');
    }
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
