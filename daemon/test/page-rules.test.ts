import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildContext } from '../src/context.ts';
import { openDb } from '../src/db.ts';
import { initTemplates, render } from '../src/templates.ts';

const APPROVED = `When you make a page for the operator to choose from or review:
- Open with one line: what to decide, and what it holds up.
- Ask 5 things or fewer, biggest first. Decide the small ones yourself and list them at the end.
- One block per decision: a number, a one-line question, 2 to 4 options lettered A to D.
- Each option: a name, a picture if it can be seen, one line on what you gain and lose.
- Pictures side by side, same size, same content. Only the choice differs.
- Mark one option "Recommended" with a short reason. Do not select it for them.
- Always allow "something else" in their own words.
- End with a reply line that fills in as they pick, like "1B 2A 3 smaller", and a Copy button. It must also be short enough to type by hand.
- Text 16px or larger, dark on light. No other controls unless the operator asks for them.`;

let repo: string;
let db: DatabaseSync;
const ticket = (tags: string) => Number(db.prepare("INSERT INTO tickets (title, tags) VALUES ('mockup', ?)").run(tags).lastInsertRowid);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'k95-'));
  db = openDb(repo);
  initTemplates(repo);
});
afterEach(() => {
  db.close();
  rmSync(repo, { recursive: true, force: true });
});

describe('page rules', () => {
  it('are in the worker prompt of a feedback ticket, after the feedback line, and not in one without the tag', () => {
    const out = render(repo, 'execute', buildContext(db, repo, ticket('ui feedback'), 'worker'));
    expect(out).toContain(APPROVED);
    expect(out.indexOf(APPROVED)).toBeGreaterThan(out.indexOf('Tagged feedback'));
    expect(render(repo, 'execute', buildContext(db, repo, ticket('ui'), 'worker'))).not.toContain(APPROVED.split('\n')[0]);
  });

  it('are in the brainstorm prompt and not in the operator terminal', () => {
    expect(render(repo, 'brainstorm', buildContext(db, repo, null, 'planner'))).toContain(APPROVED);
    expect(render(repo, 'operator', buildContext(db, repo, null, 'operator'))).not.toContain(APPROVED.split('\n')[0]);
  });

  it('are not in the tester prompt of a feedback ticket', () => {
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
    const out = render(repo, 'test', buildContext(db, repo, ticket('feedback'), 'tester', { worktree: repo, base: 'main' }));
    expect(out).toContain('Tagged feedback');
    expect(out).not.toContain(APPROVED.split('\n')[0]);
  });
});
