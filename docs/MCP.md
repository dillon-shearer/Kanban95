# MCP tool reference

Generated from `daemon/src/mcp.ts` by `npm run docs:mcp`. Do not edit by hand; the test suite fails if this file drifts from the code.

## Connecting

Endpoint: `POST http://127.0.0.1:<port>/mcp`, Streamable HTTP, stateless (no session id, JSON responses). The host must be `127.0.0.1`, never `localhost`.
Every request carries `Authorization: Bearer <token>` where the token is the grant minted for this agent session. A missing, malformed, unknown, expired or revoked token
gets `401` before any tool runs and leaves no audit row. A live token resolves to a grant `{ role, ticket }` that scopes every tool below.
Each tool call rechecks the grant when it runs: one revoked or expired after the headers arrived returns a tool error and does nothing.

Every tool call, allowed or not, writes one `audit` row with the grant id, tool name, a 200-character argument summary and `ok | denied | error`.
A refused call returns a tool error whose text says why and, for `move_ticket`, which targets the role may use. Results are JSON text.

## Role matrix

| tool | planner | worker | tester | operator |
|------|---|---|---|---|
| create_ticket | yes | yes, Backlog follow-up, no model/effort/targets | no | yes |
| bootstrap_board | once per board | no | no | once per board |
| file_on_board | yes | yes, no model/effort; own board as create_ticket | other boards only, no model/effort | yes |
| move_to_board | Backlog tickets | no | no | Backlog tickets |
| request_board | yes | yes | no | yes |
| send_feedback | yes | yes | yes | yes |
| update_ticket | any ticket | own and its edit targets, body/criteria only; its Backlog follow-ups, title/body/criteria/tags/depends_on | no | any ticket |
| delete_ticket | Backlog, no notes or runs | its Backlog follow-ups | no | Backlog, no notes or runs |
| set_model | any | no | no | any |
| move_ticket | no | own → testing | own → done / in_progress | any → backlog / in_progress / testing / done |
| add_note | any | own | own | any |
| message_ticket | yes | own | own | yes |
| get_ticket | yes | own + its deps + its targets + its follow-ups | own + its deps + its targets + its follow-ups | yes |
| list_tickets | yes | own + its deps + its targets + its follow-ups | own + its deps + its targets + its follow-ups | yes |
| brain_add | yes | yes | yes | yes |
| brain_update | yes, and move_to | yes, not move_to | yes, not move_to | yes, and move_to |
| brain_delete | yes | no | no | yes |
| brain_search | yes | yes | yes | yes |
| ask_operator | no | own | own | no |
| answer_question | no | no | no | any |
| request_permission | no | own | own | no |
| report_test | no | no | own | no |
| post_deliverable | any or none | own | own | any or none |
| read_office_file | yes | yes | yes | yes |
| report_cleanup | no | own | no | any |

"own" means the ticket the grant was minted for; a worker or tester may omit `ticket_id` and may not name another ticket. A planner or operator grant has no ticket and must pass `ticket_id`.
The operator role is an operator terminal: an agent the operator starts from the UI with a typed mission, holding the operator's own reach on the board. It never gets `report_test`; only a tester proves a ticket.

### Levels

A worker or tester grant reaches further when the operator raises its ticket's `agent_level` (0 to 4, in the Ticket window). The level holds for every run of that ticket, retries and testers alike, and is read on every call. Each level holds the ones below it:

- 0: the role's cells above.
- 1: `move_ticket` any ticket to backlog (a reset) or in_progress (a launch, or a failed test from testing), with the operator's lifecycle guards.
- 2: also `move_ticket` any running ticket to done without a tester pass; its sessions end and no merge is queued (docs/LIFECYCLE.md → Agent moves under a level).
- 3: also the operator's cell for `move_to_board`, `update_ticket`, `delete_ticket`, `set_model`, `add_note`, `message_ticket`, `post_deliverable`.
- 4: the operator's cell for every tool, `move_ticket` to testing included. A worker still never gets `report_test`; `ask_operator`, and a tester's `report_test`, stay on its own ticket.

`read_all` on the ticket, or `workers_read: "all"` in settings.json, lets its worker and tester `get_ticket` and `list_tickets` every ticket. `targets` on the ticket (`ticket_targets`, set by the planner or operator, never by its own worker) name tickets its worker and tester may `get_ticket` and `list_tickets` without depending on them; a target with `edit` also lets the worker `update_ticket` that ticket's body and criteria. A refusal that a higher level would lift ends with "ask for level N with request_permission". Only the operator sets a level or `read_all` (docs/SECURITY.md → MCP).

## Tools

### create_ticket

Create a ticket in the backlog. Give it a title, a body that says what to build and why, and acceptance criteria a tester can check one by one (a test passes once, never "N runs in a row"). List depends_on ids when this work must wait for other tickets. Tags (lowercase a-z, 0-9, -) group related tickets on the board. Set model and effort only when the work clearly warrants it: trivial work gets effort low, hard work gets high. List targets when the work must read other tickets without waiting on them, with edit: true when it must rewrite their body or criteria. A worker files a follow-up or a manual touch it found this way instead of widening its own scope: it lands in Backlog, its body starts with "Filed by #<your ticket>", it runs on the operator's default model and effort, and the worker may fix or delete it while it is still in Backlog. Set feedback: true when the ticket's output is for the operator to review (a mockup, a choice sheet, a draft): it is tagged feedback and held until the operator answers. Omitted, a body asking the operator to pick choices or paste them back tags it too; false never tags it. Returns the ticket.

| argument | type | required | description |
|---|---|---|---|
| title | string | yes | Short imperative title. |
| body | string | default `""` | What to build and why, markdown. |
| criteria | string | default `""` | Acceptance criteria, one checkable statement per line. |
| depends_on | integer[] | default `[]` | Ticket ids that must be done before this one starts. |
| targets | { id: integer, edit: boolean }[] | no | Tickets this ticket's worker and tester may get_ticket and list_tickets, separate from depends_on: a target never blocks or orders anything. Set before the worker launches. |
| tags | string[] | no | Grouping tags, each lowercase a-z, 0-9 and - only, e.g. ["ui", "daemon"]. |
| model | string | no | Model override; omit for the phase default. |
| effort | low \| medium \| high \| max | no | Effort override; omit for the phase default. |
| feedback | boolean | no | true: the output is for the operator to review, so the ticket waits on their answer. false: never tagged feedback. Omitted: found from the body. |

### bootstrap_board

Create the starter ticket set for a new board from .kanban95/templates/bootstrap.md: one Backlog ticket per section, in order, each depending on the one before, tagged setup. Call it when you create a board or are told to set one up. Refused once the board has a ticket tagged setup, so it runs once. Returns the tickets.

No arguments.

### file_on_board

File a ticket on another Kanban95 board registered on this machine, for a bug or gap in that project you hit and cannot fix here. project is the folder name or absolute path as listed in projects.json. The ticket lands in the Backlog of that board, its body starting "Filed from <this repo folder> #<your ticket>". depends_on lists ticket ids on the target board, so a set of ordered tickets arrives linked; model, effort and feedback work as in create_ticket, with the same limits for your role (a worker or tester may not set model or effort). A board that is not running is opened for the call and closed again; a running board stays running. An unregistered name or a board whose folder is gone fails and names the registered boards. Filing on your own board is create_ticket with the limits of your role. Returns the board name, started (true when the board was not running and was opened and closed for this call) and the new ticket.

| argument | type | required | description |
|---|---|---|---|
| project | string | yes | Folder name or absolute path of the target project, as in projects.json. |
| title | string | yes | Short imperative title. |
| body | string | default `""` | What is wrong or missing and how you hit it, markdown. |
| criteria | string | default `""` | Acceptance criteria, one checkable statement per line. |
| tags | string[] | no | Grouping tags, each lowercase a-z, 0-9 and - only. |
| depends_on | integer[] | default `[]` | Ticket ids on the target board that must be done before this one starts. |
| model | string | no | Model override; omit for the phase default. |
| effort | low \| medium \| high \| max | no | Effort override; omit for the phase default. |
| feedback | boolean | no | true: the output is for the operator to review, so the ticket waits on their answer. false: never tagged feedback. Omitted: as create_ticket on your own board, never tagged on another. |

### move_to_board

Move Backlog tickets of this board to the Backlog of another registered board, for work that belongs to that project. Each new ticket keeps the title, criteria, tags, model and effort; its body starts "Moved from <this repo folder> #<id>", then the old body, then the old ticket's notes as context. Give several ids to move an ordered set: their links to each other are kept on the target board. A link to a ticket left behind is dropped and listed in dropped. Once every ticket is filed, the originals are deleted from this board. Refused, with nothing moved, when a ticket is not in Backlog or has attachments, when a ticket left behind depends on one being moved, or when the target is this board. project is as in file_on_board. Returns the board name, started, moved (old id and new ticket, in filing order) and dropped.

| argument | type | required | description |
|---|---|---|---|
| ticket_ids | integer[] | yes | Backlog tickets on this board to move. |
| project | string | yes | Folder name or absolute path of the target project, as in projects.json. |

### request_board

Ask the operator to create a new board: a folder, a git repository in it, its entry in projects.json with a wallpaper colour, and optionally a new GitHub repo set as its origin remote. Call it only when the operator told you to make a new project or board. Nothing is created by the call: the request waits in the operator's Inbox with Approve and Refuse, and the answer is typed into your session as one line starting "[request_board <id> approved|refused|failed: ...]". On approval the folder is made if missing, git init runs if it is not a repo (with a first commit), the GitHub repo is created with the operator's own gh login when asked, and the board is listed; then file_on_board with the new folder name works. Refused when path is not absolute, is a file, or is already a board, when the colour is used by another board (the refusal names it), and while an earlier request for the same path waits. Returns the request with its id and status pending.

| argument | type | required | description |
|---|---|---|---|
| path | string | yes | Absolute path of the new project folder; it may exist already. |
| colour | string \| number | yes | Wallpaper colour: "#rgb" or "#rrggbb", or a hue 0 to 360. Must differ from every other board's. |
| repo | { name: string, public: boolean } | no | Also create this GitHub repo and set it as the origin remote. Omit for a local-only board. |
| reason | string | yes | What the board is for and that the operator asked for it, one line. |

### send_feedback

Report a problem with Kanban95, the CLI or your own handling of the work to the operator's Feedback inbox. File it yourself at a high-signal moment: the operator is frustrated with how you or the board handled something; a tool or board failure you can reproduce was just resolved or abandoned; a missing capability blocked a reasonable request; or you notice your own behaviour went wrong (a confident answer you had to retract, stopping short and handing work back, scope beyond the ask, too many questions or subagents, wrong tone). It never interrupts the session: do not announce it, ask about it or wait on it, and carry on. File at most one report per distinct issue per session. Nothing is acted on until the operator incorporates it into a ticket. details are labelled bullets in this order, one to three lines each, no narrative: "- What happened:" (observed vs expected, exact short error text), "- What the operator said:" (their exact words quoted, never paraphrased into something stronger, or "Operator did not comment; observed by the agent."), "- Repro:" (minimal steps), "- Evidence:" (ticket ids, run ids, file paths relative to the repo, times; leave out when there are none), and "- Cause:" only for a root cause you verified. Everything comes from the session: invent nothing, leave unknowns out rather than guess. No secrets, tokens or keys, no paths under the home folder, and no names: refer to people by role (the operator, a teammate). failure_mode only when the report is about agent behaviour; omit it for a pure product bug. The source board and ticket are added for you. It goes to the board named by feedback_board in settings.json (default Kanban95), or to this board when that one is not registered. An open report with the same title is grouped with it and its count goes up. Returns the board, the item id, its count and whether it was grouped.

| argument | type | required | description |
|---|---|---|---|
| type | bug \| idea \| missing_capability | yes | bug, idea or missing_capability. |
| title | string | yes | Short, specific one-line summary. Reuse the wording of an earlier report on the same issue so they group. |
| area | string | default `""` | The part of Kanban95 or the CLI it is about (a tool, window, template, the merge queue), or empty when unclear. |
| failure_mode | instruction_following \| destructive_actions \| code_quality \| repetition_and_looping \| model_regression \| overconfidence_and_hallucination \| context_and_memory \| overeager \| over_correction \| stopping_short \| dispute_or_decline \| subagent_overspawn \| tone_or_preachiness \| excessive_questions \| unwanted_scope \| other | no | For agent behaviour only: the closest mode, or other. |
| task_category | code_edit \| debug \| explain \| plan \| shell \| search \| review \| other | no | What kind of task the session was doing, or other. |
| details | string | yes | Labelled bullets in the order above: What happened, What the operator said, Repro, Evidence, Cause (only if verified). |

### update_ticket

Edit a ticket's title, body, criteria, dependencies or targets. A worker may only refine the body and criteria of its own ticket, for example to record a clarified scope, rewrite the body and criteria of a ticket its own ticket lists as a target with edit: true, and fix any of these fields but targets on a Backlog follow-up it or an earlier worker session of its ticket created with create_ticket; use add_note for progress and decisions instead. Omitted fields are left unchanged. Returns the ticket.

| argument | type | required | description |
|---|---|---|---|
| ticket_id | integer | no | Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator must give it. |
| title | string | no |  |
| body | string | no |  |
| criteria | string | no |  |
| tags | string[] | no | Replaces the full tag list; [] clears it. |
| depends_on | integer[] | no | Replaces the full dependency list. |
| targets | { id: integer, edit: boolean }[] | no | Replaces the full target list; [] clears it. Tickets this ticket's worker and tester may read, and with edit: true its worker may rewrite, separate from depends_on. |

### delete_ticket

Delete a Backlog ticket made by mistake, with its attachments, exactly as the operator's delete does. A planner may delete a Backlog ticket that has no notes and no runs; a worker may delete only a Backlog follow-up a worker session of its own ticket created with create_ticket. Anything else is refused with the reason. Returns the deleted id.

| argument | type | required | description |
|---|---|---|---|
| ticket_id | integer | yes |  |

### set_model

Change the model and/or effort a ticket runs with; give either or both. Lower effort for trivial work and raise it for hard work, do not only escalate. The ticket's model and effort apply to all its execute runs, retries included. Returns the ticket.

| argument | type | required | description |
|---|---|---|---|
| ticket_id | integer | no | Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator must give it. |
| model | string | no | Model id as listed in the board's model catalog. |
| effort | low \| medium \| high \| max | no |  |

### move_ticket

Move a ticket to another column. A worker moves its ticket to testing when the work is committed in the worktree and ready to be checked. On a ticket tagged feedback (its output is for the operator to review) the move is refused until the operator has answered an ask_operator question on it; then the worker moves it to done, which merges the branch with no tester run, or to testing when it also built something to test. A tester does not need it: report_test moves the ticket (to done or back to in_progress) and ends the session. A move to the column the ticket is already in returns the ticket unchanged. Once the move is accepted your session is over: the board ends it and starts the next agent. An operator grant may move any ticket the same ways, which ends that ticket's agent, not its own session, may launch a backlog ticket by moving it to in_progress, may reopen a done ticket by moving it to in_progress, as Reject does (a fresh worker, retry 0; it gets a note saying the ticket was reopened and every failure note added since its last run, so add_note what to change first), and may park any ticket by moving it to backlog, as Reset to Backlog does; it still cannot finish a ticket the tester has not passed. Give manual_checks when a criterion needs something you cannot reach (a device, DNS, a phone, an account): merged code and passing tests do not prove it, and the move is refused until the operator has confirmed the checks through ask_operator. Returns the ticket.

| argument | type | required | description |
|---|---|---|---|
| ticket_id | integer | no | Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator must give it. |
| status | backlog \| in_progress \| testing \| done | yes |  |
| manual_checks | string[] | default `[]` | Checks an agent cannot make itself (a device, DNS, a phone, an account): one string per check. Refused until the operator has answered an ask_operator question on the ticket confirming them. |

### add_note

Attach a note to a ticket. Kinds: plan (how you intend to do the work, post it before starting), decision (a choice made and why), failure (what went wrong, for the next attempt), summary (what was done, post it when finished). Notes are shown to the operator and injected into later runs of this ticket. Write for someone who has not seen your work. Result first, then what is left or broken. Use plain words and short full sentences. Name the real file, number or error. Do not use a label you made up while working. No closing recap. Returns the note id.

| argument | type | required | description |
|---|---|---|---|
| ticket_id | integer | no | Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator must give it. |
| kind | plan \| decision \| failure \| summary | yes |  |
| body | string | yes | Markdown. |

### message_ticket

Send text to a ticket on this board or on another Kanban95 board registered on this machine, for information that ticket's agent needs now. project is the folder name or absolute path as listed in projects.json. The text is kept on the ticket as a message note starting "From <this board> <role> session <id>" (and the ticket, for a ticket grant), and typed into every live agent session of that ticket as one line starting "[message from ...]". With no live session the agent reads the note on its next run. A board that is not running is opened for the call and closed again. A worker or tester may send only to its own ticket on its own board. Returns the board name, started (true when the board was not running), the note id and typed (how many live sessions got the line).

| argument | type | required | description |
|---|---|---|---|
| project | string | yes | Folder name or absolute path of the target project, as in projects.json; this board's own name for one of its tickets. |
| ticket_id | integer | no | Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator must give it. |
| text | string | yes | The message, at most 16000 characters. Newlines become spaces in the typed line; the note keeps them. |

### get_ticket

Read one ticket in full: title, body, acceptance criteria, status, flags, dependencies, model settings, the absolute paths of files the operator attached (screenshots and the like: open them with your file reader), and every note on it in order. A worker or tester may also read the tickets its own ticket depends on, to see what they delivered or decided, the tickets its own ticket lists as targets, and the follow-ups any worker session of its own ticket filed with create_ticket; any other ticket is refused unless its ticket has read_all.

| argument | type | required | description |
|---|---|---|---|
| ticket_id | integer | no | Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator must give it. |

### list_tickets

List tickets with id, title, status, tags, flags, dependencies and targets, optionally filtered by status. A planner or operator sees the whole board; a worker or tester sees its own ticket, the ones it depends on, the ones it lists as targets and the follow-ups any worker session of its ticket filed. Use get_ticket for the body and notes.

| argument | type | required | description |
|---|---|---|---|
| status | backlog \| in_progress \| testing \| done | no |  |

### brain_add

Save one fact a future agent would trip on to the brain: a gotcha, a non-obvious decision, or how an external tool behaves (with version and date). Gate: write a row only if it passes all three questions; a row failing any one is not written. 1 Quality: would a future agent trip without it, and can a reader with no context act on it (what, why, what to do, where)? Not a plan, not ticket status, not what the code, docs or templates say. 2 Scope: holds in every repo (a tool, CLI, OS or model behaviour, with version and date) → global; only this codebase → project; unsure → project. 3 Worth: would anyone search for it, or is it a one-off that bloats the brain? brain_search the subject first; if a row already covers it, correct that row with brain_update instead of adding a near-duplicate. Title: a sentence naming the trap ("X does Y; do Z"). Body: what happens, why, what to do instead, and the file or function, for a reader with no context. Tags: words the title of a future ticket would contain. Never write ticket status or plans ("pending", "until #N merges"): they go stale; unbuilt work belongs in a ticket. Skip what the code, docs or templates already say. Returns the brain row id and scope.

| argument | type | required | description |
|---|---|---|---|
| title | string | yes |  |
| body | string | yes | Markdown, at most 1500 characters. |
| tags | string | default `""` | Space-separated keywords used for matching. |
| scope | project \| global | default `"project"` | project (default): this repo's brain, facts about this codebase. global: the brain every board shares, facts that hold in any repo (a tool, the OS, a CLI). |

### brain_update

Correct a brain row in place: when your change made it false, when it duplicates what you were about to add, or to merge rows (edit the survivor; ask for the rest to be deleted in your summary). Name the row by scope and id, as brain_search returned them. Omitted fields are left unchanged. move_to moves the row to the other brain under a new id. Returns the row.

| argument | type | required | description |
|---|---|---|---|
| id | integer | yes |  |
| scope | project \| global | default `"project"` | project (default): this repo's brain, facts about this codebase. global: the brain every board shares, facts that hold in any repo (a tool, the OS, a CLI). |
| title | string | no |  |
| body | string | no | Markdown, at most 1500 characters. |
| tags | string | no |  |
| move_to | project \| global | no | Move the row to this brain (insert there, delete here). |

### brain_delete

Delete a brain row (scope and id) that is stale or duplicates another row or the docs. Workers and testers update rows instead and name the ones to delete in their summary note. Returns the deleted id and scope.

| argument | type | required | description |
|---|---|---|---|
| id | integer | yes |  |
| scope | project \| global | default `"project"` | project (default): this repo's brain, facts about this codebase. global: the brain every board shares, facts that hold in any repo (a tool, the OS, a CLI). |

### brain_search

Full-text search the project brain and the global brain together, best match first (title and tags weigh more than the body); every row carries its scope. Search before making a decision another ticket may already have made, before brain_add, and when you meet an unfamiliar subsystem. Give `id` (with its scope) instead to fetch one row, such as one your prompt listed by title only; give neither to list the newest rows. With neither, `offset` skips that many rows of that newest-first list, so offset 50 with limit 50 is the next page; a search or an id fetch ignores it. Returns up to limit rows (default 5, max 50) with scope, title, body and tags.

| argument | type | required | description |
|---|---|---|---|
| query | string | no | Keywords; each word must match. |
| id | integer | no | Fetch this one row instead of searching. |
| scope | project \| global | default `"project"` | With id: which brain the row is in. Ignored by a search, which covers both. |
| limit | integer | default `5` |  |
| offset | integer | default `0` | Listing only (no query, no id): skip this many rows. |

### ask_operator

Ask the human operator a question you cannot resolve from the ticket, the brain or the code. The ticket is flagged needs_human and the operator is alerted; the answer is typed into your session as one line and kept as a note on the ticket. Until it is answered, move_ticket to testing is refused: wait for it. Ask once with the options you see, rather than many small questions. Write for someone who has not seen your work. First sentence: the decision you need. Then one line per option, with a letter. Mark your pick. Put file paths on their own lines at the end, each one once. Leave out what you did and checked unless it changes the answer. Most questions fit in 100 words. Refused for a question asking the operator to raise the ticket's agent level or read all (use request_permission), and while your request_permission waits for its answer. The answer ends with the ticket's agent level in brackets and whether it changed. Returns the question id.

| argument | type | required | description |
|---|---|---|---|
| ticket_id | integer | no | Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator must give it. |
| question | string | yes |  |

### answer_question

Answer the open ask_operator question on a ticket when the operator has handed you the decision ("you handle it"). The answer is kept as an answer note that names the operator terminal, typed into the ticket's agent as one line (or, with no agent running, the agent starts again and reads it), and the ticket's needs_human flag clears, so its move to testing is no longer refused. It never confirms manual_checks. Refused when the ticket has no open question, for a request_permission or a Claude Code prompt (those stay the human operator's, in the Inbox), and for an agent's own ticket. Returns the ticket.

| argument | type | required | description |
|---|---|---|---|
| ticket_id | integer | no | Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator must give it. |
| answer | string | yes | The answer, one line. |

### request_permission

Ask the operator to raise your ticket's agent level or turn on read all, when a call was refused with "ask for level N with request_permission". Give level (above the ticket's current one), read_all: true, or both, and a reason saying which call needs it and why. The ticket is flagged needs_human and the operator sees Approve and Deny in the Inbox; the answer is typed into your session as one line. On "approved", retry the refused call: the new level applies from the next call. Refused when the ticket already has what you ask for, or while an earlier request waits for the operator in the Inbox; one the Inbox no longer shows (left from an earlier session) does not block a new request. Returns the question id.

| argument | type | required | description |
|---|---|---|---|
| level | integer | no | Agent level to ask for, 1 to 4 (docs/MCP.md → Levels). |
| read_all | boolean | no | true to ask to read every ticket on the board. |
| reason | string | yes | Which refused call needs this and why. |

### report_test

Record the structured result of testing a ticket against its acceptance criteria. passed is the overall verdict; summary says which criteria passed or failed and why; evidence lists what proves it, one string per item (test output, screenshot paths kept as run evidence, commands run); a single string is taken as one item. The report is the verdict: it moves the ticket to done (the board merges the branch) or back to in_progress (the worker retries, and a failed report becomes the failure note it sees), and ends your session. No move_ticket is needed. manual_checks lists the criteria you could not verify yourself because they need a device, DNS, a phone or an account; a pass with manual_checks is refused until the operator has confirmed them through ask_operator, so an empty diff never passes on merged code alone. Returns the note id and the ticket.

| argument | type | required | description |
|---|---|---|---|
| ticket_id | integer | no | Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator must give it. |
| passed | boolean | yes |  |
| summary | string | yes |  |
| evidence | string[] \| string | default `[]` |  |
| manual_checks | string[] | default `[]` | Checks an agent cannot make itself (a device, DNS, a phone, an account): one string per check. Refused until the operator has answered an ask_operator question on the ticket confirming them. |

### post_deliverable

Put a link to a file or folder in the operator's Inbox, with a title. This is how any agent hands the operator something to open: post every file or folder you make for the operator, kept in the inbox folder your brief names; merges and file changes post nothing by themselves. A worker or tester posts under its own ticket; a planner or operator may name any ticket or none. folder is an absolute path to an existing folder or file: in the main checkout, or outside the repo (a data root, an export folder). Not your worktree: it is removed after the merge. The operator opens it with Open folder (a file opens its folder), or for a png, jpg, jpeg, gif, webp, bmp, html, htm, pdf, txt, md, csv, docx, xlsx, pptx file with Open file; a picture shows as a thumbnail, and while the ticket has an open question its files show inside that question. A second post of the same path replaces its entry. A path that is not absolute or does not exist is refused. Returns the entry.

| argument | type | required | description |
|---|---|---|---|
| ticket_id | integer | no | Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator may omit it to post with no ticket. |
| title | string | yes | What the folder or file holds, one line. |
| folder | string | yes | Absolute path to an existing folder or file. |

### read_office_file

Read the text of an Office file the operator points at, for a session with no shell (Read and Grep cannot open these). path is the absolute path of a .docx, .xlsx, .pptx file anywhere on disk. Returns Markdown: a .docx gives its paragraphs one per line and each table as | cell | rows; a .xlsx gives each sheet under ## Sheet: <name> as a table with column letters and row numbers, dates as YYYY-MM-DD, and a formula with no saved value as =formula; a .pptx gives each slide under ## Slide <n>. Images, charts, comments, headers and footers are left out. Read only: the file is never written, moved or deleted. Refused: a relative path, any other extension, a folder, a file over 50 MB, an encrypted file. Text past 200000 characters is cut and truncated is true.

| argument | type | required | description |
|---|---|---|---|
| path | string | yes | Absolute path of the .docx, .xlsx or .pptx file. |

### report_cleanup

Record what a housekeeping ticket removed or updated: one item per file or module with the action and the reason (superseded by X, no importers, references removed code). Used by housekeeping tickets, and by an operator grant on any ticket; the list is shown to the operator and kept with the ticket. Returns the note id.

| argument | type | required | description |
|---|---|---|---|
| ticket_id | integer | no | Ticket id. Worker and tester grants are bound to one ticket and may omit it; a planner or operator must give it. |
| items | { path: string, action: deleted \| updated, reason: string }[] | yes |  |
