// Agent-facing MCP at /mcp. A bearer grant picks the role; TOOLS below is both the enforcement table and the source of docs/MCP.md.
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod';
import { brainAdd, brainDelete, brainGet, brains, brainSearch, brainUpdate, deleteTicket, FEEDBACK, feedbackTags, fileTicket, normaliseTags, PERMISSION, permissionOf, readTicket, setDeps, setTargets, targetsOf, transaction } from './api.js';
import { requestBoard } from './board-requests.js';
import { bootstrap } from './bootstrap.js';
import { BRAIN_BODY_MAX, openDb, SCOPES } from './db.js';
import { attachments } from './attachments.js';
import { fileOn, registeredBoard, type Filing } from './boards.js';
import { postDeliverable } from './deliverables.js';
import { sessionsOf } from './launcher.js';
import { MAX_OFFICE_FILE, MAX_OFFICE_TEXT, OFFICE_EXTS, readOffice } from './office.js';
import { addFeedback, FAILURE_MODES, FEEDBACK_DETAILS_MAX, FEEDBACK_TYPES, TASK_CATEGORIES, type Report } from './feedback.js';
import { audit, live, verify, type Grant, type Role } from './grants.js';
import { answer, apply, changed, deliverMessage, openQuestion, OPERATOR_TERMINAL, PROMPT_ASK, Refused, tick, type Board } from './lifecycle.js';
import { colourSchema, EFFORT, readConfig, same, uncatalogued } from './settings.js';

const STATUS = ['backlog', 'in_progress', 'testing', 'done'] as const;
/** Where each role may move a ticket: its own, or for the operator any. The planner never moves anything. */
const MOVE_TARGETS: Record<Role, readonly (typeof STATUS)[number][]> = {
  planner: [],
  worker: ['testing'],
  tester: ['done', 'in_progress'],
  operator: ['backlog', 'in_progress', 'testing', 'done'],
};
const LEVEL_MOVES: readonly (typeof STATUS)[number][][] = [
  [],
  ['backlog', 'in_progress'],
  ['backlog', 'in_progress', 'done'],
  ['backlog', 'in_progress', 'done'],
  ['backlog', 'in_progress', 'testing', 'done'],
];
const MAX_LEVEL = LEVEL_MOVES.length - 1;
/** Grants without a ticket: they see the whole board and name the ticket on every ticket tool. */
const unbound = (r: Role) => r === 'planner' || r === 'operator';
const an = (r: Role) => `${r === 'operator' ? 'an' : 'a'} ${r}`;
/** The only ticket columns a worker may edit on its own ticket. */
const WORKER_FIELDS = ['body', 'criteria'] as const;
/** What a worker may edit on a follow-up a worker of its ticket created, while it is in Backlog. */
const FOLLOWUP_FIELDS = ['title', 'body', 'criteria', 'tags', 'depends_on'] as const;
const BRAIN_SEARCH_MAX = 50;
const MESSAGE_MAX = 16_000;
const VERSION: string = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf8')).version;
/** An id is per brain file, so a row is `scope` + `id`. */
const scope = z.enum(SCOPES).default('project')
  .describe('project (default): this repo\x27s brain, facts about this codebase. global: the brain every board shares, facts that hold in any repo (a tool, the OS, a CLI).');

/** A refusal. Audited as `denied`; anything else thrown is `error`. */
class Deny extends Error {}

type Call = { board: Board; db: DatabaseSync; grant: Grant; ticket: number | null; as: Role; level: number; readAll: boolean; need?: number };
/** A role present in `access` may call the tool; the text is the matrix cell in docs/MCP.md. */
type Access = Partial<Record<Role, string>>;
interface Tool<S extends z.ZodRawShape> {
  description: string;
  access: Access;
  level?: number;
  input: S;
  run: (c: Call, args: z.output<z.ZodObject<S>>) => unknown;
}
const tool = <S extends z.ZodRawShape>(t: Tool<S>) => t as unknown as Tool<z.ZodRawShape>;

const ticketId = z.number().int().positive().optional()
  .describe('Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator must give it.');

export const PENDING = 'an earlier request_permission on this ticket is still unanswered; the operator answers it with Approve or Deny in the Inbox or on the Ticket tab of the ticket\x27s window, or by typing yes or no in this terminal. Wait for the answer; do not ask again';
const RAISE = /\b(?:raise|bump|increase|lift|grant|give|set|approve)\b[^\n]{0,80}?\b(?:agent[ _-]?level|level\s*[1-4]\b|read[ _-]?all)/i;
export const RAISE_ASK = 'an ask_operator answer never changes the ticket\x27s agent level or read all, so this question is refused; call request_permission with the level or read_all and a reason, and the operator gets Approve and Deny in the Inbox';
const REOPENED = 'reopened from Done with move_ticket; read the earlier notes with get_ticket and carry on from the work already done';
export { OPERATOR_TERMINAL };
const ask = (need: number | undefined) => (need === undefined ? '' : `; ask for level ${need} with request_permission`);

/** Resolves the ticket a call is about. In a worker/tester cell: its own, a foreign id is a scope denial. In an operator cell: the id given, else its own. */
function own(c: Call, id: number | undefined): number {
  if (unbound(c.as)) {
    id ??= c.grant.ticket_id ?? undefined;
    if (id === undefined) throw new Error(`ticket_id is required for ${an(c.grant.role)} grant`);
    return id;
  }
  if (id !== undefined && id !== c.grant.ticket_id) throw new Deny(`this grant is scoped to ticket ${c.grant.ticket_id}${ask(c.need)}`);
  return c.grant.ticket_id!;
}

function reach(board: Board, grant: Grant, t: Tool<z.ZodRawShape>): Pick<Call, 'as' | 'level' | 'readAll' | 'need'> {
  if (unbound(grant.role)) return { as: grant.role, level: 0, readAll: true };
  const row = board.db.prepare('SELECT agent_level, read_all FROM tickets WHERE id = ?').get(grant.ticket_id) as { agent_level: number; read_all: number } | undefined;
  const level = row?.agent_level ?? 0;
  let all = false;
  try {
    all = readConfig('settings', board.repo).workers_read === 'all';
  } catch {}
  const from = t.level ?? MAX_LEVEL;
  const widens = 'operator' in t.access;
  return { as: widens && level >= from ? 'operator' : grant.role, level, readAll: row?.read_all === 1 || all, need: widens && level < from ? from : undefined };
}
const manualChecks = z.array(z.string().min(1)).default([])
  .describe('Checks an agent cannot make itself (a device, DNS, a phone, an account): one string per check. Refused until the operator has answered an ask_operator question on the ticket confirming them.');
function confirmed(db: DatabaseSync, id: number, checks: string[]) {
  if (!checks.length) return;
  const answered = db.prepare(`SELECT 1 FROM notes q WHERE q.ticket_id = ? AND q.kind = 'question' AND q.body NOT LIKE '${PERMISSION}%' AND q.body NOT LIKE ?
    AND EXISTS (SELECT 1 FROM notes a WHERE a.ticket_id = q.ticket_id AND a.kind = 'answer' AND a.role = 'operator' AND a.body NOT LIKE ? AND a.id > q.id)`).get(id, `${PROMPT_ASK}%`, `${OPERATOR_TERMINAL}%`);
  if (!answered) throw new Refused(`no operator confirmation of the manual checks on this ticket: ${checks.join('; ')}. Ask the operator to make them with ask_operator, wait for the answer, then call again`);
}
const exists = (db: DatabaseSync, id: number) => db.prepare('SELECT 1 FROM tickets WHERE id = ?').get(id) !== undefined;
const followUpsOf = (db: DatabaseSync, ticket: number) =>
  (db.prepare("SELECT t.id FROM tickets t JOIN grants g ON g.id = t.created_by_grant WHERE g.ticket_id = ? AND g.role = 'worker' AND t.id != ? ORDER BY t.id")
    .all(ticket, ticket) as { id: number }[]).map((r) => r.id);
/** A Backlog follow-up of this grant's ticket: the only kind a worker may edit beyond its own, or delete. */
const followUp = (db: DatabaseSync, grant: Grant, id: number) =>
  followUpsOf(db, grant.ticket_id!).includes(id) && db.prepare("SELECT 1 FROM tickets WHERE id = ? AND status = 'backlog'").get(id) !== undefined;
const depsOf = (db: DatabaseSync, id: number) =>
  (db.prepare('SELECT depends_on_id FROM ticket_deps WHERE ticket_id = ?').all(id) as { depends_on_id: number }[]).map((r) => r.depends_on_id);
/** What a worker or tester grant reads without read_all: its own ticket, its dependencies, its targets and its follow-ups. */
const readable = (db: DatabaseSync, id: number) => [...new Set([id, ...depsOf(db, id), ...targetsOf(db, id).map((t) => t.id), ...followUpsOf(db, id)])];
/** A target the grant's ticket lists with edit: its worker may update the target's body and criteria. */
const editTarget = (db: DatabaseSync, grant: Grant, id: number) => targetsOf(db, grant.ticket_id!).some((t) => t.id === id && t.edit);
const targets = z.array(z.object({
  id: z.number().int().positive(),
  edit: z.boolean().default(false).describe('true also lets the worker update_ticket the target\x27s body and criteria.'),
})).describe('Tickets this ticket\x27s worker and tester may get_ticket and list_tickets, separate from depends_on: a target never blocks or orders anything. Set before the worker launches.');
function addNote(c: Call, ticket: number, kind: string, body: string): { note_id: number } {
  const r = c.db.prepare('INSERT INTO notes (ticket_id, role, kind, body) VALUES (?, ?, ?, ?)').run(ticket, c.grant.role, kind, body);
  return { note_id: Number(r.lastInsertRowid) };
}
const update = (db: DatabaseSync, id: number, cols: Record<string, unknown>) => {
  const keys = Object.keys(cols);
  db.prepare(`UPDATE tickets SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...(Object.values(cols) as never[]), id);
};

/** Runs `fn` with a filer for another board: over its REST route when it is running, else on its db opened for the call and closed again. */
async function onBoard<T>(t: ReturnType<typeof registeredBoard>, fn: (file: (f: Filing) => Promise<{ id: number }>) => Promise<T>): Promise<{ started: boolean; out: T }> {
  if (t.entry) {
    const entry = t.entry;
    return { started: false, out: await fn(async (f) => (await fileOn(entry, t.name, f)) as { id: number }) };
  }
  let db: DatabaseSync;
  try {
    db = openDb(t.repo);
  } catch (e) {
    throw new Error(`${t.name} could not be started: ${(e as Error).message}. Registered boards: ${t.names}`);
  }
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return { started: true, out: await fn(async (f) => readTicket(db, fileTicket(db, f)) as unknown as { id: number }) };
  } finally {
    db.close();
  }
}

export const TOOLS: Record<string, Tool<z.ZodRawShape>> = {
  create_ticket: tool({
    description:
      'Create a ticket in the backlog. Give it a title, a body that says what to build and why, and acceptance criteria a tester can check one by one (a test passes once, never "N runs in a row"). ' +
      'List depends_on ids when this work must wait for other tickets. Tags (lowercase a-z, 0-9, -) group related tickets on the board. Set model and effort only when the work clearly warrants it: trivial work gets effort low, hard work gets high. ' +
      'List targets when the work must read other tickets without waiting on them, with edit: true when it must rewrite their body or criteria. ' +
      'A worker files a follow-up or a manual touch it found this way instead of widening its own scope: it lands in Backlog, its body starts with "Filed by #<your ticket>", ' +
      'it runs on the operator\x27s default model and effort, and the worker may fix or delete it while it is still in Backlog. ' +
      'Set feedback: true when the ticket\x27s output is for the operator to review (a mockup, a choice sheet, a draft): it is tagged feedback and held until the operator answers. Omitted, a body asking the operator to pick choices or paste them back tags it too; false never tags it. Returns the ticket.',
    access: { planner: 'yes', worker: 'yes, Backlog follow-up, no model/effort/targets', operator: 'yes' },
    input: {
      title: z.string().min(1).describe('Short imperative title.'),
      body: z.string().default('').describe('What to build and why, markdown.'),
      criteria: z.string().default('').describe('Acceptance criteria, one checkable statement per line.'),
      depends_on: z.array(z.number().int().positive()).default([]).describe('Ticket ids that must be done before this one starts.'),
      targets: targets.optional(),
      tags: z.array(z.string()).optional().describe('Grouping tags, each lowercase a-z, 0-9 and - only, e.g. ["ui", "daemon"].'),
      model: z.string().min(1).optional().describe('Model override; omit for the phase default.'),
      effort: z.enum(EFFORT).optional().describe('Effort override; omit for the phase default.'),
      feedback: z.boolean().optional().describe('true: the output is for the operator to review, so the ticket waits on their answer. false: never tagged feedback. Omitted: found from the body.'),
    },
    run(c, a) {
      const worker = c.as === 'worker';
      if (worker && (a.model !== undefined || a.effort !== undefined)) throw new Deny('a worker may not set model or effort; the follow-up runs on the operator\x27s defaults');
      if (worker && a.targets?.length) throw new Deny('a worker may not set targets; they widen another grant, so the planner or operator sets them');
      const bad = a.model && uncatalogued(a.model, null, c.board.repo);
      if (bad) throw new Error(bad);
      const body = c.grant.ticket_id !== null ? `Filed by #${c.grant.ticket_id}\n\n${a.body}` : a.body;
      const tags = feedbackTags(normaliseTags(a.tags ?? []), `${a.title}\n${a.body}\n${a.criteria}`, a.feedback);
      const id = transaction(c.db, () => {
        const r = c.db
          .prepare('INSERT INTO tickets (title, body, criteria, tags, model, effort, created_by_grant) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(a.title, body, a.criteria, tags, a.model ?? null, a.effort ?? null, c.grant.id);
        const id = Number(r.lastInsertRowid);
        setDeps(c.db, id, a.depends_on);
        if (a.targets) setTargets(c.db, id, a.targets);
        return id;
      });
      c.ticket = id;
      tick(c.board);
      return readTicket(c.db, id);
    },
  }),

  bootstrap_board: tool({
    description:
      'Create the starter ticket set for a new board from .kanban95/templates/bootstrap.md: one Backlog ticket per section, in order, each depending on the one before, tagged setup. ' +
      'Call it when you create a board or are told to set one up. Refused once the board has a ticket tagged setup, so it runs once. Returns the tickets.',
    access: { planner: 'once per board', operator: 'once per board' },
    input: {},
    run(c) {
      const list = bootstrap(c.board, c.grant.id);
      c.ticket = list.at(-1)!.id;
      return list;
    },
  }),

  file_on_board: tool({
    description:
      'File a ticket on another Kanban95 board registered on this machine, for a bug or gap in that project you hit and cannot fix here. ' +
      'project is the folder name or absolute path as listed in projects.json. The ticket lands in the Backlog of that board, ' +
      'its body starting "Filed from <this repo folder> #<your ticket>". depends_on lists ticket ids on the target board, so a set of ordered tickets arrives linked; ' +
      'model, effort and feedback work as in create_ticket, with the same limits for your role (a worker or tester may not set model or effort). ' +
      'A board that is not running is opened for the call and closed again; a running board stays running. ' +
      'An unregistered name or a board whose folder is gone fails and names the registered boards. Filing on your own board is create_ticket with the limits of your role. ' +
      'Returns the board name, started (true when the board was not running and was opened and closed for this call) and the new ticket.',
    access: { planner: 'yes', worker: 'yes, no model/effort; own board as create_ticket', tester: 'other boards only, no model/effort', operator: 'yes' },
    input: {
      project: z.string().min(1).describe('Folder name or absolute path of the target project, as in projects.json.'),
      title: z.string().min(1).describe('Short imperative title.'),
      body: z.string().default('').describe('What is wrong or missing and how you hit it, markdown.'),
      criteria: z.string().default('').describe('Acceptance criteria, one checkable statement per line.'),
      tags: z.array(z.string()).optional().describe('Grouping tags, each lowercase a-z, 0-9 and - only.'),
      depends_on: z.array(z.number().int().positive()).default([]).describe('Ticket ids on the target board that must be done before this one starts.'),
      model: z.string().min(1).optional().describe('Model override; omit for the phase default.'),
      effort: z.enum(EFFORT).optional().describe('Effort override; omit for the phase default.'),
      feedback: z.boolean().optional().describe('true: the output is for the operator to review, so the ticket waits on their answer. false: never tagged feedback. Omitted: as create_ticket on your own board, never tagged on another.'),
    },
    async run(c, a) {
      const target = registeredBoard(a.project);
      const fields = { title: a.title, body: a.body, criteria: a.criteria, tags: a.tags, depends_on: a.depends_on, model: a.model, effort: a.effort, feedback: a.feedback };
      if (same(target.repo, c.board.repo)) {
        if (!(c.as in TOOLS.create_ticket.access)) throw new Deny(`${an(c.grant.role)} may not create a ticket on its own board${ask(c.need)}`);
        return { project: target.name, started: false, ticket: TOOLS.create_ticket.run(c, fields) };
      }
      if (!unbound(c.as) && (a.model !== undefined || a.effort !== undefined)) throw new Deny(`${an(c.grant.role)} may not set model or effort; the ticket runs on the target board\x27s defaults`);
      const bad = a.model && uncatalogued(a.model, null, target.repo);
      if (bad) throw new Error(bad);
      const ref = c.grant.ticket_id ?? (c.grant.role === 'operator' ? 'operator' : 'brainstorm');
      const f = { ...fields, from: `${basename(c.board.repo)} #${ref}`, tags: a.tags ?? [] };
      const { started, out } = await onBoard(target, (file) => file(f));
      return { project: target.name, started, ticket: out };
    },
  }),

  move_to_board: tool({
    description:
      'Move Backlog tickets of this board to the Backlog of another registered board, for work that belongs to that project. ' +
      'Each new ticket keeps the title, criteria, tags, model and effort; its body starts "Moved from <this repo folder> #<id>", then the old body, then the old ticket\x27s notes as context. ' +
      'Give several ids to move an ordered set: their links to each other are kept on the target board. A link to a ticket left behind is dropped and listed in dropped. ' +
      'Once every ticket is filed, the originals are deleted from this board. Refused, with nothing moved, when a ticket is not in Backlog or has attachments, when a ticket left behind depends on one being moved, or when the target is this board. ' +
      'project is as in file_on_board. Returns the board name, started, moved (old id and new ticket, in filing order) and dropped.',
    access: { planner: 'Backlog tickets', operator: 'Backlog tickets' },
    level: 3,
    input: {
      ticket_ids: z.array(z.number().int().positive()).min(1).describe('Backlog tickets on this board to move.'),
      project: z.string().min(1).describe('Folder name or absolute path of the target project, as in projects.json.'),
    },
    async run(c, a) {
      const ids = [...new Set(a.ticket_ids)];
      c.ticket = ids[0];
      const target = registeredBoard(a.project);
      if (same(target.repo, c.board.repo)) throw new Deny('the target is this board; move_to_board moves tickets to another board');
      for (const id of ids) {
        const t = readTicket(c.db, id);
        if (t.status !== 'backlog') throw new Deny(`ticket ${id} is in ${t.status}; only a Backlog ticket can be moved`);
        if (attachments(c.board.repo, id).length) throw new Deny(`ticket ${id} has attachments; the operator moves it from the board`);
        const left = (c.db.prepare('SELECT ticket_id FROM ticket_deps WHERE depends_on_id = ? ORDER BY ticket_id').all(id) as { ticket_id: number }[])
          .map((d) => d.ticket_id).filter((d) => !ids.includes(d));
        if (left.length) throw new Deny(`${left.map((d) => `#${d}`).join(', ')} on this board depend${left.length === 1 ? 's' : ''} on #${id}; move ${left.length === 1 ? 'it' : 'them'} too or remove #${id} from their depends on list first`);
      }
      const order: number[] = [];
      const visit = (id: number) => {
        if (order.includes(id)) return;
        for (const d of depsOf(c.db, id)) if (ids.includes(d)) visit(d);
        order.push(id);
      };
      ids.forEach(visit);
      const dropped = order.flatMap((id) => depsOf(c.db, id).filter((d) => !ids.includes(d)).map((d) => ({ ticket_id: id, depends_on: d })));
      const here = basename(c.board.repo);
      const filed = new Map<number, { id: number }>();
      const { started } = await onBoard(target, async (file) => {
        for (const id of order) {
          const t = readTicket(c.db, id) as unknown as { title: string; body: string; criteria: string; tags: string; model: string | null; effort: string | null };
          const notes = c.db.prepare('SELECT role, kind, body, created_at FROM notes WHERE ticket_id = ? ORDER BY id').all(id) as { role: string; kind: string; body: string; created_at: string }[];
          const context = notes.length
            ? `\n\n## Notes from ${here} #${id}\n\n${notes.map((n) => `### ${n.kind} (${n.role}, ${n.created_at.slice(0, 10)})\n\n${n.body}`).join('\n\n')}`
            : '';
          try {
            filed.set(id, await file({
              from: `${here} #${id}`, moved: true, title: t.title, body: `${t.body}${context}`, criteria: t.criteria, tags: t.tags,
              depends_on: depsOf(c.db, id).filter((d) => ids.includes(d)).map((d) => filed.get(d)!.id),
              model: t.model ?? undefined, effort: t.effort ?? undefined,
            }));
          } catch (e) {
            const done = [...filed].map(([from, t]) => `#${from} as #${t.id}`).join(', ');
            throw new Error(`${(e as Error).message}. Moving #${id} failed; nothing was deleted here${done ? `; already filed on ${target.name}: ${done}` : ''}`);
          }
        }
      });
      for (const id of [...order].reverse()) deleteTicket(c.board, id);
      return { project: target.name, started, moved: order.map((id) => ({ from: id, ticket: filed.get(id) })), dropped };
    },
  }),

  request_board: tool({
    description:
      'Ask the operator to create a new board: a folder, a git repository in it, its entry in projects.json with a wallpaper colour, and optionally a new GitHub repo set as its origin remote. ' +
      'Call it only when the operator told you to make a new project or board. Nothing is created by the call: the request waits in the operator\x27s Inbox with Approve and Refuse, and the answer is typed into your session as one line starting "[request_board <id> approved|refused|failed: ...]". ' +
      'On approval the folder is made if missing, git init runs if it is not a repo (with a first commit), the GitHub repo is created with the operator\x27s own gh login when asked, and the board is listed; then file_on_board with the new folder name works. ' +
      'Refused when path is not absolute, is a file, or is already a board, when the colour is used by another board (the refusal names it), and while an earlier request for the same path waits. Returns the request with its id and status pending.',
    access: { planner: 'yes', worker: 'yes', operator: 'yes' },
    input: {
      path: z.string().min(1).describe('Absolute path of the new project folder; it may exist already.'),
      colour: colourSchema.describe('Wallpaper colour: "#rgb" or "#rrggbb", or a hue 0 to 360. Must differ from every other board\x27s.'),
      repo: z.object({
        name: z.string().min(1).describe('GitHub repo name, or owner/name for an organisation.'),
        public: z.boolean().default(false).describe('true for a public repo; private by default.'),
      }).optional().describe('Also create this GitHub repo and set it as the origin remote. Omit for a local-only board.'),
      reason: z.string().min(1).describe('What the board is for and that the operator asked for it, one line.'),
    },
    run(c, a) {
      return requestBoard(c.db, c.grant, a);
    },
  }),

  send_feedback: tool({
    description:
      'Report a problem with Kanban95, the CLI or your own handling of the work to the operator\x27s Feedback inbox. File it yourself at a high-signal moment: ' +
      'the operator is frustrated with how you or the board handled something; a tool or board failure you can reproduce was just resolved or abandoned; a missing capability blocked a reasonable request; ' +
      'or you notice your own behaviour went wrong (a confident answer you had to retract, stopping short and handing work back, scope beyond the ask, too many questions or subagents, wrong tone). ' +
      'It never interrupts the session: do not announce it, ask about it or wait on it, and carry on. File at most one report per distinct issue per session. Nothing is acted on until the operator incorporates it into a ticket. ' +
      'details are labelled bullets in this order, one to three lines each, no narrative: "- What happened:" (observed vs expected, exact short error text), ' +
      '"- What the operator said:" (their exact words quoted, never paraphrased into something stronger, or "Operator did not comment; observed by the agent."), ' +
      '"- Repro:" (minimal steps), "- Evidence:" (ticket ids, run ids, file paths relative to the repo, times; leave out when there are none), ' +
      'and "- Cause:" only for a root cause you verified. Everything comes from the session: invent nothing, leave unknowns out rather than guess. ' +
      'No secrets, tokens or keys, no paths under the home folder, and no names: refer to people by role (the operator, a teammate). ' +
      'failure_mode only when the report is about agent behaviour; omit it for a pure product bug. ' +
      'The source board and ticket are added for you. It goes to the board named by feedback_board in settings.json (default Kanban95), or to this board when that one is not registered. ' +
      'An open report with the same title is grouped with it and its count goes up. Returns the board, the item id, its count and whether it was grouped.',
    access: { planner: 'yes', worker: 'yes', tester: 'yes', operator: 'yes' },
    input: {
      type: z.enum(FEEDBACK_TYPES).describe('bug, idea or missing_capability.'),
      title: z.string().min(1).max(200).describe('Short, specific one-line summary. Reuse the wording of an earlier report on the same issue so they group.'),
      area: z.string().max(100).default('').describe('The part of Kanban95 or the CLI it is about (a tool, window, template, the merge queue), or empty when unclear.'),
      failure_mode: z.enum(FAILURE_MODES).optional().describe('For agent behaviour only: the closest mode, or other.'),
      task_category: z.enum(TASK_CATEGORIES).optional().describe('What kind of task the session was doing, or other.'),
      details: z.string().min(1).max(FEEDBACK_DETAILS_MAX).refine((d) => /what happened:/i.test(d), 'details must hold the "- What happened:" bullet')
        .describe('Labelled bullets in the order above: What happened, What the operator said, Repro, Evidence, Cause (only if verified).'),
    },
    async run(c, a) {
      const ref = c.grant.ticket_id ?? (c.grant.role === 'operator' ? 'operator' : 'brainstorm');
      const r: Report = {
        from: `${basename(c.board.repo)} #${ref} (${c.grant.role})`,
        type: a.type, title: a.title.trim(), area: a.area.trim(), failure_mode: a.failure_mode ?? '', task_category: a.task_category ?? '', details: a.details.trim(),
      };
      let target: ReturnType<typeof registeredBoard> | null = null;
      let fallback: string | undefined;
      try {
        target = registeredBoard(readConfig('settings', c.board.repo).feedback_board);
      } catch (e) {
        fallback = `${(e as Error).message}; kept on this board`;
      }
      if (!target || same(target.repo, c.board.repo)) {
        const out = transaction(c.db, () => addFeedback(c.db, r));
        changed(null);
        return { project: basename(c.board.repo), ...out, ...(fallback && { note: fallback }) };
      }
      const { repo, name, entry, names } = target;
      if (entry) return { project: name, ...(await fileOn(entry, name, r, 'feedback') as object) };
      let db: DatabaseSync;
      try {
        db = openDb(repo);
      } catch (e) {
        throw new Error(`${name} could not be started: ${(e as Error).message}. Registered boards: ${names}`);
      }
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        const out = transaction(db, () => addFeedback(db, r));
        audit(db, { grant_id: null, ticket_id: null, tool: 'boards.feedback', args: { from: r.from, title: r.title, feedback: out.id }, outcome: 'ok' });
        return { project: name, ...out };
      } finally {
        db.close();
      }
    },
  }),

  update_ticket: tool({
    description:
      'Edit a ticket\'s title, body, criteria, dependencies or targets. A worker may only refine the body and criteria of its own ticket, for example to record a clarified scope, ' +
      'rewrite the body and criteria of a ticket its own ticket lists as a target with edit: true, ' +
      'and fix any of these fields but targets on a Backlog follow-up it or an earlier worker session of its ticket created with create_ticket; use add_note for progress and decisions instead. Omitted fields are left unchanged. Returns the ticket.',
    access: {
      planner: 'any ticket',
      worker: `own and its edit targets, ${WORKER_FIELDS.join('/')} only; its Backlog follow-ups, ${FOLLOWUP_FIELDS.join('/')}`,
      operator: 'any ticket',
    },
    level: 3,
    input: {
      ticket_id: ticketId,
      title: z.string().min(1).optional(),
      body: z.string().optional(),
      criteria: z.string().optional(),
      tags: z.array(z.string()).optional().describe('Replaces the full tag list; [] clears it.'),
      depends_on: z.array(z.number().int().positive()).optional().describe('Replaces the full dependency list.'),
      targets: targets.optional().describe('Replaces the full target list; [] clears it. Tickets this ticket\x27s worker and tester may read, and with edit: true its worker may rewrite, separate from depends_on.'),
    },
    run(c, { ticket_id, depends_on, targets, tags, ...rest }) {
      const cols: Record<string, unknown> = { ...rest, tags: tags && normaliseTags(tags) };
      // A worker's Backlog follow-up and its ticket's edit targets are the foreign ids it may name; any other goes through own() and its scope denial.
      const foreign = c.as === 'worker' && ticket_id !== undefined && ticket_id !== c.grant.ticket_id;
      const mine = foreign && followUp(c.db, c.grant, ticket_id);
      const target = foreign && !mine && editTarget(c.db, c.grant, ticket_id);
      const id = (c.ticket = mine || target ? ticket_id : own(c, ticket_id));
      const given = Object.keys(cols).filter((k) => cols[k] !== undefined);
      if (depends_on) given.push('depends_on');
      if (targets) given.push('targets');
      if (given.length === 0) throw new Error('nothing to update');
      if (c.as === 'worker') {
        const fields: readonly string[] = mine ? FOLLOWUP_FIELDS : WORKER_FIELDS;
        const bad = given.filter((k) => !fields.includes(k));
        if (bad.length) throw new Deny(`a worker may only update ${fields.join(', ')}${mine ? ' on a follow-up' : ''}; not ${bad.join(', ')}${ask(c.need)}`);
      }
      readTicket(c.db, id);
      transaction(c.db, () => {
        const set = Object.fromEntries(Object.entries(cols).filter(([, v]) => v !== undefined));
        if (Object.keys(set).length) update(c.db, id, set);
        if (depends_on) setDeps(c.db, id, depends_on);
        if (targets) setTargets(c.db, id, targets);
      });
      return readTicket(c.db, id);
    },
  }),

  delete_ticket: tool({
    description:
      'Delete a Backlog ticket made by mistake, with its attachments, exactly as the operator\x27s delete does. A planner may delete a Backlog ticket that has no notes and no runs; ' +
      'a worker may delete only a Backlog follow-up a worker session of its own ticket created with create_ticket. Anything else is refused with the reason. Returns the deleted id.',
    access: { planner: 'Backlog, no notes or runs', worker: 'its Backlog follow-ups', operator: 'Backlog, no notes or runs' },
    level: 3,
    input: { ticket_id: z.number().int().positive() },
    run(c, a) {
      const id = (c.ticket = a.ticket_id);
      const t = readTicket(c.db, id);
      const mine = c.grant.role === 'worker' && followUpsOf(c.db, c.grant.ticket_id!).includes(id);
      if (c.as === 'worker' && !mine) throw new Deny(`a worker may only delete a ticket a worker of its own ticket created; ticket ${id} is not one${ask(c.need)}`);
      if (t.status !== 'backlog') throw new Deny(`ticket ${id} is in ${t.status}; only a Backlog ticket can be deleted here`);
      if (!mine) {
        const count = (table: 'notes' | 'runs') => (c.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ticket_id = ?`).get(id) as { n: number }).n;
        if (count('notes')) throw new Deny(`ticket ${id} has notes; only the operator can delete it, from the board`);
        if (count('runs')) throw new Deny(`ticket ${id} has runs; only the operator can delete it, from the board`);
      }
      deleteTicket(c.board, id);
      return { id };
    },
  }),

  set_model: tool({
    description:
      'Change the model and/or effort a ticket runs with; give either or both. Lower effort for trivial work and raise it for hard work, do not only escalate. ' +
      'The ticket\x27s model and effort apply to all its execute runs, retries included. Returns the ticket.',
    access: { planner: 'any', operator: 'any' },
    level: 3,
    input: {
      ticket_id: ticketId,
      model: z.string().min(1).optional().describe('Model id as listed in the board\'s model catalog.'),
      effort: z.enum(EFFORT).optional(),
    },
    run(c, a) {
      const id = (c.ticket = own(c, a.ticket_id));
      if (a.model === undefined && a.effort === undefined) throw new Error('give model and/or effort');
      const t = readTicket(c.db, id);
      const bad = a.model !== undefined && uncatalogued(a.model, t.cli, c.board.repo);
      if (bad) throw new Error(bad);
      const set: Record<string, unknown> = {};
      if (a.model !== undefined) set.model = a.model;
      if (a.effort !== undefined) set.effort = a.effort;
      update(c.db, id, set);
      return readTicket(c.db, id);
    },
  }),

  move_ticket: tool({
    description:
      'Move a ticket to another column. A worker moves its ticket to testing when the work is committed in the worktree and ready to be checked. ' +
      'On a ticket tagged feedback (its output is for the operator to review) the move is refused until the operator has answered an ask_operator question on it; then the worker moves it to done, which merges the branch with no tester run, or to testing when it also built something to test. ' +
      'A tester does not need it: report_test moves the ticket (to done or back to in_progress) and ends the session. ' +
      'A move to the column the ticket is already in returns the ticket unchanged. ' +
      'Once the move is accepted your session is over: the board ends it and starts the next agent. ' +
      'An operator grant may move any ticket the same ways, which ends that ticket\x27s agent, not its own session, may launch a backlog ticket by moving it to in_progress, may reopen a done ticket by moving it to in_progress, as Reject does (a fresh worker, retry 0; it gets a note saying the ticket was reopened and every failure note added since its last run, so add_note what to change first), and may park any ticket by moving it to backlog, as Reset to Backlog does; ' +
      'it still cannot finish a ticket the tester has not passed. ' +
      'Give manual_checks when a criterion needs something you cannot reach (a device, DNS, a phone, an account): merged code and passing tests do not prove it, and the move is refused until the operator has confirmed the checks through ask_operator. Returns the ticket.',
    access: {
      worker: `own → ${MOVE_TARGETS.worker.join(' / ')}`,
      tester: `own → ${MOVE_TARGETS.tester.join(' / ')}`,
      operator: `any → ${MOVE_TARGETS.operator.join(' / ')}`,
    },
    level: 1,
    input: { ticket_id: ticketId, status: z.enum(STATUS), manual_checks: manualChecks },
    run(c, a) {
      const { role } = c.grant;
      const id = (c.ticket = own(c, a.ticket_id));
      const mine = id === c.grant.ticket_id;
      const allowed = unbound(role) ? MOVE_TARGETS[role] : [...new Set([...(mine ? MOVE_TARGETS[role] : []), ...(mine && role === 'worker' && readTicket(c.db, id).tags.split(' ').includes(FEEDBACK) ? ['done' as const] : []), ...LEVEL_MOVES[c.level]])];
      if (!allowed.includes(a.status)) {
        const need = unbound(role) ? -1 : LEVEL_MOVES.findIndex((m) => m.includes(a.status));
        throw new Deny(`${an(role)} may only move ${unbound(role) ? 'a' : mine ? 'its' : 'another'} ticket to: ${allowed.join(', ')}${ask(need > 0 ? need : undefined)}`);
      }
      // Into in_progress: from backlog it is a launch, from testing a failed test, from done a reopen (the operator's Reject).
      const from = readTicket(c.db, id).status;
      // Already there (a tester whose report_test moved it, then followed the old two-step script): nothing to do.
      if (from === a.status) return readTicket(c.db, id);
      if (a.status === 'testing' || a.status === 'done') confirmed(c.db, id, a.manual_checks);
      if (a.status === 'backlog') return apply(c.board, id, 'reset').ticket;
      if (a.status === 'in_progress' && from === 'done') return apply(c.board, id, 'reject', { note: { role, kind: 'failure', body: REOPENED } }).ticket;
      if (a.status !== 'done') return apply(c.board, id, a.status === 'testing' ? 'submit' : from === 'backlog' ? 'launch' : 'fail').ticket;
      try {
        return apply(c.board, id, from === 'in_progress' ? 'settle' : 'pass').ticket;
      } catch (e) {
        if (!(e instanceof Refused) || unbound(role) || !LEVEL_MOVES[c.level].includes('done')) throw e;
        return apply(c.board, id, 'close').ticket;
      }
    },
  }),

  add_note: tool({
    description:
      'Attach a note to a ticket. Kinds: plan (how you intend to do the work, post it before starting), decision (a choice made and why), ' +
      'failure (what went wrong, for the next attempt), summary (what was done, post it when finished). Notes are shown to the operator and injected into later runs of this ticket. ' +
      'Write for someone who has not seen your work. Result first, then what is left or broken. Use plain words and short full sentences. Name the real file, number or error. Do not use a label you made up while working. No closing recap. Returns the note id.',
    access: { planner: 'any', worker: 'own', tester: 'own', operator: 'any' },
    level: 3,
    input: {
      ticket_id: ticketId,
      kind: z.enum(['plan', 'decision', 'failure', 'summary']),
      body: z.string().min(1).describe('Markdown.'),
    },
    run(c, a) {
      const id = (c.ticket = own(c, a.ticket_id));
      readTicket(c.db, id);
      return addNote(c, id, a.kind, a.body);
    },
  }),

  message_ticket: tool({
    description:
      'Send text to a ticket on this board or on another Kanban95 board registered on this machine, for information that ticket\x27s agent needs now. ' +
      'project is the folder name or absolute path as listed in projects.json. The text is kept on the ticket as a message note starting "From <this board> <role> session <id>" (and the ticket, for a ticket grant), ' +
      'and typed into every live agent session of that ticket as one line starting "[message from ...]". With no live session the agent reads the note on its next run. ' +
      'A board that is not running is opened for the call and closed again. A worker or tester may send only to its own ticket on its own board. ' +
      'Returns the board name, started (true when the board was not running), the note id and typed (how many live sessions got the line).',
    access: { planner: 'yes', worker: 'own', tester: 'own', operator: 'yes' },
    level: 3,
    input: {
      project: z.string().min(1).describe('Folder name or absolute path of the target project, as in projects.json; this board\x27s own name for one of its tickets.'),
      ticket_id: ticketId,
      text: z.string().min(1).max(MESSAGE_MAX).describe(`The message, at most ${MESSAGE_MAX} characters. Newlines become spaces in the typed line; the note keeps them.`),
    },
    async run(c, a) {
      const { repo, name, entry, names } = registeredBoard(a.project);
      const home = same(repo, c.board.repo);
      if (!home && !unbound(c.as)) throw new Deny(`${an(c.grant.role)} may send a message only to its own ticket on its own board${ask(c.need)}`);
      const id = home ? own(c, a.ticket_id) : a.ticket_id;
      if (id === undefined) throw new Error('ticket_id is required for a ticket on another board');
      const ref = c.grant.ticket_id === null ? '' : ` #${c.grant.ticket_id}`;
      const m = { from: `${basename(c.board.repo)}${ref} ${c.grant.role} session ${c.grant.id}`, role: c.grant.role, text: a.text };
      if (home) {
        c.ticket = id;
        const out = deliverMessage(c.db, id, m, sessionsOf(id));
        changed(id);
        return { project: name, started: false, ...out };
      }
      if (entry) return { project: name, started: false, ...(await fileOn(entry, name, { ...m, ticket_id: id }, 'message') as object) };
      let db: DatabaseSync;
      try {
        db = openDb(repo);
      } catch (e) {
        throw new Error(`${name} could not be started: ${(e as Error).message}. Registered boards: ${names}`);
      }
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        const out = deliverMessage(db, id, m, []);
        audit(db, { grant_id: null, ticket_id: id, tool: 'boards.message', args: { from: m.from, note: out.note_id }, outcome: 'ok' });
        return { project: name, started: true, ...out };
      } finally {
        db.close();
      }
    },
  }),

  get_ticket: tool({
    description:
      'Read one ticket in full: title, body, acceptance criteria, status, flags, dependencies, model settings, the absolute paths of files the operator ' +
      'attached (screenshots and the like: open them with your file reader), and every note on it in order. ' +
      'A worker or tester may also read the tickets its own ticket depends on, to see what they delivered or decided, the tickets its own ticket lists as targets, and the follow-ups any worker session of its own ticket filed with create_ticket; ' +
      'any other ticket is refused unless its ticket has read_all.',
    access: { planner: 'yes', worker: 'own + its deps + its targets + its follow-ups', tester: 'own + its deps + its targets + its follow-ups', operator: 'yes' },
    input: { ticket_id: ticketId },
    run(c, a) {
      const { grant } = c;
      const id = unbound(c.as) ? own(c, a.ticket_id) : (a.ticket_id ?? grant.ticket_id!);
      c.ticket = id;
      const visible = unbound(c.as) || c.readAll || readable(c.db, grant.ticket_id!).includes(id);
      if (!visible) throw new Deny(`this grant is scoped to ticket ${grant.ticket_id}, its dependencies and its targets${ask(c.need)}`);
      const ticket = readTicket(c.db, id);
      const notes = c.db.prepare('SELECT id, role, kind, body, created_at FROM notes WHERE ticket_id = ? ORDER BY id').all(id);
      return { ...ticket, attachments: attachments(c.board.repo, id).map((f) => f.path), notes };
    },
  }),

  list_tickets: tool({
    description:
      'List tickets with id, title, status, tags, flags, dependencies and targets, optionally filtered by status. A planner or operator sees the whole board; ' +
      'a worker or tester sees its own ticket, the ones it depends on, the ones it lists as targets and the follow-ups any worker session of its ticket filed. Use get_ticket for the body and notes.',
    access: { planner: 'yes', worker: 'own + its deps + its targets + its follow-ups', tester: 'own + its deps + its targets + its follow-ups', operator: 'yes' },
    input: { status: z.enum(STATUS).optional() },
    run(c, a) {
      const { grant } = c;
      let ids: number[];
      if (unbound(c.as) || c.readAll) ids = (c.db.prepare('SELECT id FROM tickets ORDER BY id').all() as { id: number }[]).map((r) => r.id);
      else ids = readable(c.db, grant.ticket_id!);
      return ids
        .map((id) => readTicket(c.db, id))
        .filter((t) => a.status === undefined || t.status === a.status)
        .map(({ id, title, status, tags, flags, depends_on, targets }) => ({ id, title, status, tags, flags, depends_on, targets }));
    },
  }),

  brain_add: tool({
    description:
      'Save one fact a future agent would trip on to the brain: a gotcha, a non-obvious decision, or how an external tool behaves (with version and date). ' +
      'Gate: write a row only if it passes all three questions; a row failing any one is not written. ' +
      '1 Quality: would a future agent trip without it, and can a reader with no context act on it (what, why, what to do, where)? Not a plan, not ticket status, not what the code, docs or templates say. ' +
      '2 Scope: holds in every repo (a tool, CLI, OS or model behaviour, with version and date) → global; only this codebase → project; unsure → project. ' +
      '3 Worth: would anyone search for it, or is it a one-off that bloats the brain? ' +
      'brain_search the subject first; if a row already covers it, correct that row with brain_update instead of adding a near-duplicate. ' +
      'Title: a sentence naming the trap ("X does Y; do Z"). Body: what happens, why, what to do instead, and the file or function, for a reader with no context. ' +
      'Tags: words the title of a future ticket would contain. Never write ticket status or plans ("pending", "until #N merges"): they go stale; unbuilt work belongs in a ticket. ' +
      'Skip what the code, docs or templates already say. Returns the brain row id and scope.',
    access: { planner: 'yes', worker: 'yes', tester: 'yes', operator: 'yes' },
    input: {
      title: z.string().min(1),
      body: z.string().min(1).max(BRAIN_BODY_MAX).describe(`Markdown, at most ${BRAIN_BODY_MAX} characters.`),
      tags: z.string().default('').describe('Space-separated keywords used for matching.'),
      scope,
    },
    run(c, { scope: s, ...f }) {
      const r = brainAdd(brains(c.board), s, f, c.grant.ticket_id);
      return { id: r.id, scope: r.scope };
    },
  }),

  brain_update: tool({
    description:
      'Correct a brain row in place: when your change made it false, when it duplicates what you were about to add, or to merge rows (edit the survivor; ask for the rest to be deleted in your summary). ' +
      'Name the row by scope and id, as brain_search returned them. Omitted fields are left unchanged. move_to moves the row to the other brain under a new id. Returns the row.',
    access: { planner: 'yes, and move_to', worker: 'yes, not move_to', tester: 'yes, not move_to', operator: 'yes, and move_to' },
    input: {
      id: z.number().int().positive(),
      scope,
      title: z.string().min(1).optional(),
      body: z.string().min(1).max(BRAIN_BODY_MAX).optional().describe(`Markdown, at most ${BRAIN_BODY_MAX} characters.`),
      tags: z.string().optional(),
      move_to: z.enum(SCOPES).optional().describe('Move the row to this brain (insert there, delete here).'),
    },
    run(c, { id, scope: s, move_to, ...fields }) {
      if (move_to !== undefined && move_to !== s && !unbound(c.as)) throw new Deny(`${an(c.grant.role)} may not move a brain row between scopes: name it in your summary note${ask(c.need)}`);
      return brainUpdate(brains(c.board), s, id, fields, move_to);
    },
  }),

  brain_delete: tool({
    description: 'Delete a brain row (scope and id) that is stale or duplicates another row or the docs. Workers and testers update rows instead and name the ones to delete in their summary note. Returns the deleted id and scope.',
    access: { planner: 'yes', operator: 'yes' },
    input: { id: z.number().int().positive(), scope },
    run(c, a) {
      brainDelete(brains(c.board), a.scope, a.id);
      return { id: a.id, scope: a.scope };
    },
  }),

  brain_search: tool({
    description:
      'Full-text search the project brain and the global brain together, best match first (title and tags weigh more than the body); every row carries its scope. ' +
      'Search before making a decision another ticket may already have made, before brain_add, ' +
      'and when you meet an unfamiliar subsystem. Give `id` (with its scope) instead to fetch one row, such as one your prompt listed by title only; give neither to list the newest rows. ' +
      'With neither, `offset` skips that many rows of that newest-first list, so offset 50 with limit 50 is the next page; a search or an id fetch ignores it. ' +
      `Returns up to limit rows (default 5, max ${BRAIN_SEARCH_MAX}) with scope, title, body and tags.`,
    access: { planner: 'yes', worker: 'yes', tester: 'yes', operator: 'yes' },
    input: {
      query: z.string().min(1).optional().describe('Keywords; each word must match.'),
      id: z.number().int().positive().optional().describe('Fetch this one row instead of searching.'),
      scope: scope.describe('With id: which brain the row is in. Ignored by a search, which covers both.'),
      limit: z.number().int().min(1).max(BRAIN_SEARCH_MAX).default(5),
      offset: z.number().int().min(0).default(0).describe('Listing only (no query, no id): skip this many rows.'),
    },
    run(c, a) {
      if (a.id !== undefined) return [brainGet(brains(c.board), a.scope, a.id)].filter(Boolean);
      return brainSearch(brains(c.board), a.query ?? '', a.limit, undefined, false, a.offset);
    },
  }),

  ask_operator: tool({
    description:
      'Ask the human operator a question you cannot resolve from the ticket, the brain or the code. The ticket is flagged needs_human and the operator is alerted; ' +
      'the answer is typed into your session as one line and kept as a note on the ticket. Until it is answered, move_ticket to testing is refused: wait for it. Ask once with the options you see, rather than many small questions. ' +
      'Write for someone who has not seen your work. First sentence: the decision you need. Then one line per option, with a letter. Mark your pick. Put file paths on their own lines at the end, each one once. Leave out what you did and checked unless it changes the answer. Most questions fit in 100 words. ' +
      'Refused for a question asking the operator to raise the ticket\x27s agent level or read all (use request_permission), and while your request_permission waits for its answer. ' +
      'The answer ends with the ticket\x27s agent level in brackets and whether it changed. Returns the question id.',
    access: { worker: 'own', tester: 'own' },
    input: { ticket_id: ticketId, question: z.string().min(1) },
    run(c, a) {
      const id = (c.ticket = own(c, a.ticket_id));
      if (RAISE.test(a.question)) throw new Deny(RAISE_ASK);
      const open = readTicket(c.db, id).flags.needs_human ? openQuestion(c.db, id) : undefined;
      if (open && permissionOf(open.body)) throw new Deny(PENDING);
      const { noteId } = apply(c.board, id, 'ask', { note: { role: c.grant.role, kind: 'question', body: a.question } });
      return { question_id: noteId };
    },
  }),

  answer_question: tool({
    description:
      'Answer the open ask_operator question on a ticket when the operator has handed you the decision ("you handle it"). The answer is kept as an answer note that names the operator terminal, ' +
      'typed into the ticket\x27s agent as one line (or, with no agent running, the agent starts again and reads it), and the ticket\x27s needs_human flag clears, so its move to testing is no longer refused. ' +
      'It never confirms manual_checks. Refused when the ticket has no open question, for a request_permission or a Claude Code prompt (those stay the human operator\x27s, in the Inbox), and for an agent\x27s own ticket. Returns the ticket.',
    access: { operator: 'any' },
    input: { ticket_id: ticketId, answer: z.string().min(1).describe('The answer, one line.') },
    run(c, a) {
      const id = (c.ticket = own(c, a.ticket_id));
      if (id === c.grant.ticket_id) throw new Deny('an agent may not answer its own ticket\x27s question');
      const q = readTicket(c.db, id).flags.needs_human ? openQuestion(c.db, id) : undefined;
      if (!q) throw new Refused(`ticket ${id} has no open question to answer`);
      if (permissionOf(q.body) || q.body.startsWith(PROMPT_ASK)) throw new Deny(`ticket ${id} waits on a permission request or a Claude Code prompt; only the operator answers it, in the Inbox`);
      return answer(c.board, id, `${OPERATOR_TERMINAL}: ${a.answer.trim()}`).ticket;
    },
  }),

  request_permission: tool({
    description:
      'Ask the operator to raise your ticket\x27s agent level or turn on read all, when a call was refused with "ask for level N with request_permission". Give level (above the ticket\x27s current one), read_all: true, or both, and a reason saying which call needs it and why. ' +
      'The ticket is flagged needs_human and the operator sees Approve and Deny in the Inbox; the answer is typed into your session as one line. On "approved", retry the refused call: the new level applies from the next call. ' +
      'Refused when the ticket already has what you ask for, or while an earlier request waits for the operator in the Inbox; one the Inbox no longer shows (left from an earlier session) does not block a new request. Returns the question id.',
    access: { worker: 'own', tester: 'own' },
    input: {
      level: z.number().int().min(1).max(MAX_LEVEL).optional().describe(`Agent level to ask for, 1 to ${MAX_LEVEL} (docs/MCP.md → Levels).`),
      read_all: z.boolean().optional().describe('true to ask to read every ticket on the board.'),
      reason: z.string().min(1).describe('Which refused call needs this and why.'),
    },
    run(c, a) {
      const id = (c.ticket = own(c, undefined));
      if (a.level === undefined && !a.read_all) throw new Deny('give level, read_all: true, or both');
      if (a.level !== undefined && a.level <= c.level) throw new Deny(`the ticket already has level ${c.level}; retry the refused call`);
      if (a.read_all && c.readAll) throw new Deny('the ticket already reads all tickets; retry the refused call');
      const open = readTicket(c.db, id).flags.needs_human ? openQuestion(c.db, id) : undefined;
      if (open && permissionOf(open.body)) throw new Deny(PENDING);
      const head = [PERMISSION, a.level !== undefined && `level=${a.level}`, a.read_all && 'read_all=1'].filter(Boolean).join(' ');
      const { noteId } = apply(c.board, id, 'ask', { note: { role: c.grant.role, kind: 'question', body: `${head}\n${a.reason}` } });
      return { question_id: noteId };
    },
  }),

  report_test: tool({
    description:
      'Record the structured result of testing a ticket against its acceptance criteria. passed is the overall verdict; summary says which criteria passed or failed and why; ' +
      'evidence lists what proves it, one string per item (test output, screenshot paths kept as run evidence, commands run); a single string is taken as one item. The report is the verdict: it moves the ticket to done (the board merges the branch) ' +
      'or back to in_progress (the worker retries, and a failed report becomes the failure note it sees), and ends your session. No move_ticket is needed. ' +
      'manual_checks lists the criteria you could not verify yourself because they need a device, DNS, a phone or an account; a pass with manual_checks is refused until the operator has confirmed them through ask_operator, so an empty diff never passes on merged code alone. Returns the note id and the ticket.',
    access: { tester: 'own' },
    input: {
      ticket_id: ticketId,
      passed: z.boolean(),
      summary: z.string().min(1),
      // A string is taken as one item: agents passed one 42 times in 28 tickets and had to repeat the call.
      evidence: z.union([z.array(z.string().min(1)), z.string().min(1)]).default([]),
      manual_checks: manualChecks,
    },
    run(c, a) {
      const id = (c.ticket = own(c, a.ticket_id));
      const { status } = readTicket(c.db, id);
      // Checked before the note is written, so a refused verdict leaves nothing behind.
      if (status !== 'testing') throw new Refused(`cannot report a test on a ticket in ${status}`);
      if (a.passed) confirmed(c.db, id, a.manual_checks);
      const body = [`${a.passed ? 'PASS' : 'FAIL'}: ${a.summary}`, ...[a.evidence].flat().map((e) => `- ${e}`)].join('\n');
      const { note_id } = addNote(c, id, a.passed ? 'summary' : 'failure', body);
      // The report is the verdict: it drives the move, so a tester that stops after reporting cannot strand the ticket in Testing.
      return { note_id, ticket: apply(c.board, id, a.passed ? 'pass' : 'fail').ticket };
    },
  }),

  post_deliverable: tool({
    description:
      'Put a link to a file or folder in the operator\x27s Inbox, with a title. This is how any agent hands the operator something to open: post every file or folder you make for the operator, kept in the inbox folder your brief names; ' +
      'merges and file changes post nothing by themselves. A worker or tester posts under its own ticket; a planner or operator may name any ticket or none. folder is an absolute path to an existing folder or file: in the main checkout, ' +
      'or outside the repo (a data root, an export folder). Not your worktree: it is removed after the merge. The operator opens it with Open folder (a file opens its folder), or for a png, jpg, jpeg, gif, webp, bmp, html, htm, pdf, txt, md, csv, docx, xlsx, pptx file with Open file; a picture shows as a thumbnail, and while the ticket has an open question its files show inside that question. ' +
      'A second post of the same path replaces its entry. A path that is not absolute or does not exist is refused. Returns the entry.',
    access: { planner: 'any or none', worker: 'own', tester: 'own', operator: 'any or none' },
    level: 3,
    input: {
      ticket_id: z.number().int().positive().optional()
        .describe('Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator may omit it to post with no ticket.'),
      title: z.string().min(1).describe('What the folder or file holds, one line.'),
      folder: z.string().min(1).describe('Absolute path to an existing folder or file.'),
    },
    run(c, a) {
      const id = (c.ticket = unbound(c.as) && a.ticket_id === undefined ? c.grant.ticket_id : own(c, a.ticket_id));
      if (id !== null) readTicket(c.db, id);
      return postDeliverable(c.db, a.folder, id, a.title);
    },
  }),

  read_office_file: tool({
    description:
      `Read the text of an Office file the operator points at, for a session with no shell (Read and Grep cannot open these). path is the absolute path of a ${OFFICE_EXTS.join(', ')} file anywhere on disk. ` +
      'Returns Markdown: a .docx gives its paragraphs one per line and each table as | cell | rows; a .xlsx gives each sheet under ## Sheet: <name> as a table with column letters and row numbers, dates as YYYY-MM-DD, ' +
      'and a formula with no saved value as =formula; a .pptx gives each slide under ## Slide <n>. Images, charts, comments, headers and footers are left out. ' +
      `Read only: the file is never written, moved or deleted. Refused: a relative path, any other extension, a folder, a file over ${MAX_OFFICE_FILE >> 20} MB, an encrypted file. ` +
      `Text past ${MAX_OFFICE_TEXT} characters is cut and truncated is true.`,
    access: { planner: 'yes', worker: 'yes', tester: 'yes', operator: 'yes' },
    input: {
      path: z.string().min(1).describe('Absolute path of the .docx, .xlsx or .pptx file.'),
    },
    run(_c, a) {
      return readOffice(a.path);
    },
  }),

  report_cleanup: tool({
    description:
      'Record what a housekeeping ticket removed or updated: one item per file or module with the action and the reason (superseded by X, no importers, references removed code). ' +
      'Used by housekeeping tickets, and by an operator grant on any ticket; the list is shown to the operator and kept with the ticket. Returns the note id.',
    access: { worker: 'own', operator: 'any' },
    input: {
      ticket_id: ticketId,
      items: z.array(z.object({
        path: z.string().min(1).describe('Repo-relative path.'),
        action: z.enum(['deleted', 'updated']),
        reason: z.string().min(1),
      })).min(1),
    },
    run(c, a) {
      const id = (c.ticket = own(c, a.ticket_id));
      readTicket(c.db, id);
      return addNote(c, id, 'summary', a.items.map((i) => `- ${i.action} \`${i.path}\`: ${i.reason}`).join('\n'));
    },
  }),
};

function registerTools(server: McpServer, board: Board, grant: Grant) {
  const { db } = board;
  for (const [name, t] of Object.entries(TOOLS)) {
    server.registerTool(name, { description: t.description, inputSchema: t.input }, async (args) => {
      const a = args as Record<string, unknown>;
      const c: Call = { board, db, grant, ticket: typeof a.ticket_id === 'number' ? a.ticket_id : grant.ticket_id, ...reach(board, grant, t) };
      let outcome: 'ok' | 'denied' | 'error' = 'ok';
      let text: string;
      try {
        if (!live(db, grant.id)) throw new Deny('unauthorized: this grant was revoked or has expired');
        if (!(c.as in t.access)) throw new Deny(`${an(grant.role)} may not call ${name}${ask(c.need)}`);
        text = JSON.stringify(await t.run(c, a), null, 2);
      } catch (e) {
        outcome = e instanceof Deny || e instanceof Refused ? 'denied' : 'error';
        text = (e as Error).message;
      }
      // audit.ticket_id is a FK: an attempt against a missing ticket is attributed by args only.
      const ticket = c.ticket !== null && exists(db, c.ticket) ? c.ticket : null;
      audit(db, { grant_id: grant.id, ticket_id: ticket, tool: name, args: a, outcome });
      if (outcome === 'ok') changed(ticket); // the UI refetches that ticket (notes, flags, a new card)
      return { content: [{ type: 'text', text }], ...(outcome === 'ok' ? {} : { isError: true }) };
    });
  }
}

const unauthorized = JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'unauthorized: a live bearer grant is required' }, id: null });

/** Mounted at /mcp. 401 before anything else when the bearer is missing, malformed, unknown, expired or revoked; no audit row, there is no grant to attribute. */
export async function handleMcp(board: Board, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { db } = board;
  const m = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? '');
  const grant = m && verify(db, m[1]);
  if (!grant) {
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(unauthorized) });
    res.end(unauthorized);
    return;
  }
  // ponytail: one stateless McpServer per request, closing over the grant. Sessions (GET streams, server pushes) when a tool needs them.
  const server = new McpServer({ name: 'kanban95', version: VERSION });
  registerTools(server, board, grant);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: 1 << 20 });
  res.on('close', () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}
