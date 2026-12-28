import './home.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sessions, sessionsOf, type Session } from '../src/launcher.ts';
import { models, post, repo, t, ticket, until } from './board.ts';

const settings = (s: Session) => JSON.parse(readFileSync(join(s.dir, 'settings.json'), 'utf8'));
const board = { attribution: { commit: '', pr: '' }, skipDangerousModePermissionPrompt: true, autoMemoryEnabled: false, outputStyle: 'Concise' };

describe('the Concise output style', { timeout: 60_000 }, () => {
  it('a worker and a tester get the board settings plus the style, in the session dir', async () => {
    models({ test: 'stops' });
    const w = ticket('Styled', { model: 'stops' });
    await post(`/api/tickets/${w}/launch`);
    await until(() => sessionsOf(w)[0], 'the worker');
    const ws = sessionsOf(w)[0];
    expect(ws.role).toBe('worker');
    expect(ws.dir.startsWith(join(repo, '.kanban95', 'sessions'))).toBe(true);
    expect(settings(ws)).toEqual(board);

    const id = ticket('Tested');
    await post(`/api/tickets/${id}/launch`);
    await until(() => t(id).status === 'testing' && sessionsOf(id)[0]?.role === 'tester', 'the tester');
    expect(settings(sessionsOf(id)[0])).toEqual(board);
  });

  it('a brainstorm and an operator terminal get a settings file with only the style', async () => {
    writeFileSync(join(process.env.USERPROFILE!, '.kanban95', 'models.json'), JSON.stringify({ cli: 'claude', claude: { plan: { model: 'stops', effort: 'low' }, operator: { model: 'stops', effort: 'low' } } }));
    const b = await (await post('/api/brainstorm')).json();
    const o = await (await post('/api/operator', { mission: 'go' })).json();
    for (const k of [b.id, o.id]) {
      await until(() => sessions.get(k), 'the session');
      expect(settings(sessions.get(k)!)).toEqual({ outputStyle: 'Concise' });
    }
  });
});
