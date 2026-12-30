# Ticket lifecycle

Living document. How a ticket moves itself from Launch to merged, and what the board does at each step. The table below is `TABLE` in `daemon/src/lifecycle.ts`; change both together (`daemon/test/lifecycle.test.ts` has the same rows written out by hand and fails on a mismatch).

## Columns and flags

Status is one of **backlog → in_progress → testing → done**. Two flags sit beside it: `needs_human` (the operator is needed: a question, a silent exit, an agent silent for `idle_minutes`, the retry cap, a merge conflict (on submit or in the merge queue) at the retry cap, a main checkout still dirty after the merge queue's wait, a merge whose git never ran, a merge that landed but could not be pushed) and `blocked_on_deps` (launched, but waiting for a dependency to merge). A third, `blocked`, is the operator's own (Blocked, below). A ticket also records `retry` (failed tests and merge conflicts so far) and `merged_at` (when its branch landed and, with `push_after_merge` on, was pushed).

## Events

| event | raised by |
|---|---|
| `launch` | the operator (Launch), the runner, or the board when the last dependency of a held ticket merges (runner on only, see Stop below) |
| `submit` | the worker's `move_ticket(testing)` |
| `pass` | the tester's `report_test(passed: true)` (an operator's `move_ticket(done)` after it) |
| `fail` | the tester's `report_test(passed: false)`, or an operator's `move_ticket(in_progress)` on a ticket in testing |
| `ask` | `ask_operator` from any agent, or the silence watch when a Claude Code agent sits on its own prompt (Claude Code prompts below) |
| `answer` | the operator, `POST /api/tickets/:id/answer`, or the operator terminal's `answer_question` (its note starts "answered from the operator terminal"; it never answers a permission request or a Claude Code prompt and never confirms manual checks) |
| `typed` | the operator pressing Enter in the agent's terminal while the ticket's question is open (an answer given there, not in the Inbox) |
| `exit` | the agent's terminal closed without a `move_ticket` or `report_test`, or its launch failed, or Windows failed to start its CLI more than `START_RETRY.max` times in a row (Processes that never started below) |
| `silent` | the silence watch, when a live agent's transcript has gained no line for `idle_minutes` (Silent agents below) |
| `woke` | the silence watch, when a flagged silent agent's transcript grows again, or a Claude Code prompt it raised is gone and the transcript grows |
| `merged` | the merge queue |
| `conflict` | the board, when the base will not merge into the ticket's worktree (on submit or in the merge queue) or the worktree has uncommitted changes |
| `dirty` | the merge queue, once the main checkout has had uncommitted changes for the whole wait (10 min) |
| `unmerged` | the merge queue, when its git did not run on the first try nor on `START_RETRY.max` more (Processes that never started below) |
| `unpushed` | the merge queue, when the branch landed in the base but `git push` of the base to its upstream failed |
| `merge` | the operator retrying a failed merge, `POST /api/tickets/:id/merge` |
| `resume` | the operator, Resume in the card menu or the Inbox, `POST /api/tickets/:id/resume` |
| `restart` | the operator, Restart in the card menu, the ticket window (Ctrl+R) or the Inbox, `POST /api/tickets/:id/restart` |
| `reject` | the operator, Reject on a Done card's menu or in its ticket window, `POST /api/tickets/:id/reject`; an operator grant's `move_ticket(in_progress)` on a done ticket, or a worker or tester grant's from level 1 |
| `reset` | an operator grant's `move_ticket(backlog)`, or a worker or tester grant's, allowed from level 1 (Agent moves under a level below) |
| `close` | a worker or tester grant's `move_ticket(done)` on a ticket the tester has not passed, allowed from level 2 (Agent moves under a level below) |
| `settle` | `move_ticket(done)` on a ticket tagged `feedback` in progress, by its worker or any grant that may move it there, once the operator answered (Feedback tickets below) |

The tester's verdict is the move: `report_test` writes the PASS or FAIL note, then applies `pass` or `fail`, so a tester that stops after reporting cannot leave the ticket in Testing. It is refused, with no note written, on a ticket not in testing. A `move_ticket` to the column the ticket is already in returns the ticket unchanged and raises no event, so an agent following the old report-then-move script is not refused.

## The table

"Running" means status `in_progress` or `testing`. Anything not in this table is refused (`409` over REST, a `denied` tool error over MCP), and nothing changes.

| from | event | guard | to | flags / counters | side effects |
|---|---|---|---|---|---|
| backlog | launch | every dependency merged | in_progress | `blocked_on_deps` off | worktree (and its setup, below), worker grant, execute agent |
| backlog | launch | a dependency not merged | backlog | `blocked_on_deps` on | none; launched again when the dependency merges, if the runner is on |
| in_progress | launch | no live agent session | in_progress | `needs_human` off | execute agent again in the same worktree, `retry` unchanged. Refused while an agent is live: "it already has a running agent; open its terminal, or Reset to Backlog to stop it" |
| testing | launch | no live agent session | testing | `needs_human` off | test agent again in the same worktree, `retry` unchanged. Refused while an agent is live, as above |
| in_progress | resume | `needs_human` on and no live agent session | in_progress | `needs_human` off | execute agent again, as for launch |
| testing | resume | `needs_human` on and no live agent session | testing | `needs_human` off | test agent again, as for launch |
| in_progress | restart | | in_progress | `needs_human` off | end every live session (outcome `restart`, grant revoked, pty killed), operator failure note, execute agent again |
| testing | restart | | testing | `needs_human` off | as above, then test agent again (the diff is re-rendered from the worktree) |
| in_progress | submit | no open question of the agent's own (see Open questions below) | testing | `needs_human` off | the base merged into the worktree first (see Sync below); clean or already up to date: worker session ended (grant revoked, pty killed), tester grant, test agent. Otherwise `conflict` instead. Refused while the worker's own question is open: "your question to the operator is not answered yet; wait for the answer in this terminal, then move the ticket", and on a ticket tagged `feedback` until the operator answered (Feedback tickets below) |
| testing | pass | the tester called `report_test(passed: true)` during this test run | done | `merged_at` cleared (set again when it lands; only a rejected ticket had one), `needs_human` off | tester session ended, done sound, merge queued |
| testing | fail | `retry` < 3 | in_progress | `retry` + 1, `needs_human` off | tester session ended, execute agent again, with the failure notes and the ticket's (possibly escalated) model |
| testing | fail | `retry` = 3 | in_progress | `retry` + 1, `needs_human` on | tester session ended, failure note "stopped after 4 failed tests", chord. Stops |
| running | ask | | same | `needs_human` on | question note, chord. The agent's terminal stays open |
| running | answer | `needs_human` on and an agent session is live | same | `needs_human` off | answer note; the answer typed into the agent's terminal as one line, then Enter as a separate keystroke 300 ms later (one burst would read as a paste, leaving the answer unsubmitted). Refused with no flag: "it is not flagged; nothing is waiting on an answer" |
| in_progress | answer | an open question and no live agent session | in_progress | `needs_human` off | answer note, execute agent again, as for launch |
| testing | answer | an open question and no live agent session | testing | `needs_human` off | answer note, test agent again, as for launch. A worker's question left open when it submitted never holds the tester back |
| running | typed | an open question and an agent session is live | same | `needs_human` off | answer note holding the typed words, then "(answered in the agent's terminal)"; an empty line, a permission request or a Claude Code prompt writes only "answered in the agent's terminal". For a `request_permission` question, a line starting yes, y, ok, approve or allow also raises the ticket's `agent_level` and `read_all` as asked (never lowers them) and the note reads "approved: level N, read all (answered in the agent's terminal)"; no, n or deny writes "denied (...)" and changes nothing |
| running | exit | | same | `needs_human` on | failure note ("agent exited without reporting" or "launch failed: …", e.g. a model outside the CLI's `models` list (Run settings), then a "To resolve:" line naming Resume and Reset to Backlog), chord |
| running | silent | an agent session is live and `needs_human` off | same | `needs_human` on | failure note ("agent silent for N min: …" with the last lines of its terminal, then a "To resolve:" line), chord. The agent keeps running |
| running | woke | an agent session is live and `needs_human` on | same | `needs_human` off | none (the silence watch applies it only while its own note is the ticket's latest) |
| done | merged | | done | `merged_at` set, `needs_human` off | ding, worktree and branch removed, held dependents launched, housekeeping check |
| in_progress | conflict | `retry` < 3 | in_progress | `retry` + 1 | worker session ended, failure note ("merge conflict with <base>: <git output>" or "worktree has uncommitted changes; …"), execute agent again in the kept worktree. No tester round is spent on stale code |
| in_progress | conflict | `retry` = 3 | in_progress | `needs_human` on | worker session ended, the same failure note, chord. Worktree kept |
| done | conflict | `retry` < 3 | in_progress | `retry` + 1 | failure note as above, execute agent again in the kept worktree. It merges the base in, resolves, and submits; the tester runs and the merge is queued again |
| done | conflict | `retry` = 3 | done | `needs_human` on | the same failure note, chord. Worktree kept |
| done | dirty | | done | `needs_human` on | failure note naming the uncommitted files, chord |
| done | unmerged | | done | `needs_human` on | failure note with the last git error, chord. Worktree kept, `merged_at` unset |
| done | unpushed | | done | `needs_human` on | failure note with git's message, chord. The merge stays in the base; worktree kept, `merged_at` unset |
| done | merge | not merged yet | done | | merge queued again |
| done | reject | no live agent session | in_progress | `needs_human` off, `retry` 0, `merged_at` kept | the operator's reason as an `operator` failure note, execute agent (see Reject below) |
| running, done | reset | | backlog | `needs_human` off, `blocked_on_deps` off, `retry` 0 | every live session ended (outcome `reset`), no agent started; as the operator's Reset to Backlog |
| in_progress | settle | the ticket is tagged `feedback`, the operator answered a question on it, and no question of the agent's is open | done | `merged_at` cleared, `needs_human` off | worker session ended, done sound, merge queued; no tester runs (Feedback tickets below) |
| running | close | | done | `needs_human` off, `merged_at` unchanged | every live session ended (outcome `close`), no agent started, no merge queued (see Agent moves under a level below) |

Resume and launch on a running ticket are not in the original spec. Before them, the only way past a silent exit was Reset to Backlog and Launch, which threw away `retry` and the phase. The new prompt carries the exit's failure note like any retry (`attemptNotes` in `daemon/src/context.ts`: failure notes since the latest execute run). Resume is the strict form (only a flagged ticket); Launch on a running ticket also starts an unflagged one with no agent, such as one dragged by hand into a running column.

Both continue the killed conversation when they can, instead of starting over. When the ticket's latest run was a Claude Code session in the same phase that ended without reporting (`runs.outcome` `exit`, `lost` or `closed`) and its transcript is still on disk, the new run launches `claude --resume <runs.session_id>` in the same worktree, with a fresh grant and `mcp.json`, and the one-line message "The board restarted this session after it ended without reporting. Your board tools work again under a new grant; carry on where you left off." in place of the brief; the agent keeps everything it had read and done. Otherwise (a Codex run, a missing transcript, a run that reported, a phase change) it is a fresh session with the brief and its failure notes, as before (`resumable` in `daemon/src/launcher.ts`, docs/CLIS.md → Resuming a killed session). Restart, a retry and Reject always start fresh: Restart is for an agent that is stuck, and the others bring news the old conversation lacks.

### Resume, Restart and Reset

| | When | Agent | Phase, worktree, `retry` |
|---|---|---|---|
| Resume | flagged running ticket, no live agent | starts one | kept |
| Restart | any running ticket, live agent or not, flagged or not | ends the live one, starts a new one | kept |
| Reset to Backlog | any ticket | the daemon ends every live one on the move (run outcome `reset`), starts none; the ticket's terminal windows close, live or already "(ended)" | back to Backlog, `retry` 0; the worktree is kept, so the next launch starts in it |
| Reject | a done ticket, merged or not | starts a worker | back to In Progress, `retry` 0; the worktree is kept if it still exists, otherwise a fresh one from the base |

Restart is for an agent that is live but stuck: idle, hung, or its CLI died without the pty closing. The old session's outcome is set to `restart` before the kill (as `end_session` does for a reported move), so its exit is expected and does not raise the `exit` row's flag. The operator note ("restarted by the operator; the previous session was ended without reporting. Continue from the state of this worktree: read `git status` and `git log` first") lands under "What failed on the last attempt" in the new prompt. Restart has no `done` row: a done ticket that did not merge has Retry merge (`merge`), and one the operator does not accept has Reject.

Reset to Backlog is not a lifecycle event: it is `PATCH /api/tickets/:id` with `status: backlog`, from any UI path (drag, card menu, Ticket window, Inbox) or a REST client. When the ticket was not already in Backlog, the handler commits the update, then ends the ticket's live sessions the way a delete does (`endSessions` in `daemon/src/api.ts`: outcome `reset` first, then revoke the grant, then kill the pty), so the exit flags nothing. A refused update (a bad column, a missing or cyclic dependency) leaves the sessions running. The UI closes every terminal window of a ticket it refreshes in Backlog.

### Moves by hand

A drag into any other column is the same PATCH with that `status`, and is not a lifecycle event either: the operator overrides the table. A PATCH that changes the status ends the ticket's live sessions (outcome `moved`), clears `needs_human` unless the body sets it, and starts no agent. Into Done when the ticket has no `merged_at`: if its branch exists, the merge queue takes it as after a pass (the `merge` row); with no branch there is nothing to land, so `merged_at` is set and the ticket is closed. A ticket moved by hand into In Progress or Testing has no agent; Launch starts the one for that column.

### Reject

Reject is how the operator sends a Done ticket they do not accept back to a worker, with a reason, instead of Reset to Backlog, which loses both the reason and the work. The reason is required (the REST route refuses a missing or blank one with `400`, the dialog will not submit it) and is written as a `failure` note with role `operator`, so the worker sees it under "What failed on the last attempt" as `- [operator] …`. `retry` goes back to 0: a rejection starts a new cycle, it is not a failed test. No chord, nothing in the Inbox: the ticket is simply running again.

`move_ticket(in_progress)` on a done ticket is the same row, for an operator terminal or an agent at level 1 or more. It has no reason argument, so its failure note says the ticket was reopened and tells the worker to read the earlier notes with `get_ticket`. A failure note added with `add_note` before the move also reaches the worker, since every failure note since the last execute run does.

- **Not merged yet** (waiting in the merge queue, or flagged `dirty` or `conflict`): the worktree is still there and the worker continues in it. The queued merge job checks the status before it waits on the tester's pty, after it, and once more with no await between that check and starting `git merge` (`merge`'s `wanted`, `daemon/src/merge.ts`), so a ticket no longer `done` is dropped and never lands. Only a reject that arrives while `git merge` itself is running is too late: that merge lands, the ticket stays with its worker (no `merged` row) and the next pass merges again.
- **Merged**: its worktree and branch were removed on merge. The launch forks a fresh worktree from the current base, which holds the merged work, so the worker continues from what shipped. If the branch survived (removed by hand, or cleanup failed), `createWorktree` (`daemon/src/git.ts`) resets it to the base when the base already contains it, and reuses it when it holds work the base lacks. A ticket folder that exists without a `.git` entry is no worktree (every git command in it fails): `createWorktree` deletes it and creates the worktree fresh, or throws naming the folder when it cannot be deleted. `merged_at` keeps the first merge's time until the next `pass` clears it; the next merge is a new merge commit of the same branch, titled with the ticket title as always. While `merged_at` is kept the ticket is not `done`, so the janitor treats its worktree as the new cycle's: the sweep leaves it, and a merge cleanup still retrying stops (audit `janitor.worktree` `skipped: reopened`) instead of removing the worktree the new worker sits in.

The `merge` row is not in the original spec: it is how the operator finishes a flagged merge. They fix the branch in its worktree (merge the base into it and commit) or clean the main checkout, then retry the merge.

### Agent moves under a level

A ticket's `agent_level` (`docs/MCP.md` → Levels) lets its worker and tester grants move other tickets. Into In Progress they use the operator's rows (`launch` from backlog, `fail` from testing, `reject` from done) with the same guards. Into Backlog is `reset`, the agent form of Reset to Backlog. Into Done from level 2 is `pass` when the tester reported a pass during the current test run, `settle` on an answered feedback ticket in progress, else `close`.

`close` ends the ticket's live sessions the way a reset does and marks it done. It queues no merge: the work was not tested, so it does not land by itself. A merge already waiting in the queue for the ticket is left alone and lands as usual. `merged_at` is not touched, so an unmerged closed ticket still holds its dependents; the operator lands its branch with Retry merge, or Rejects it to send it back to a worker. A ticket in Backlog has no `close` row: launch it first, or leave it there.

### Needs human

Every row that turns `needs_human` on writes exactly one note in the same transaction (`Row.says` when the event brings none). Except for a question, that note is what happened, then a last line starting `To resolve:` with the operator's concrete next step: the worktree path (`<board home>/worktrees/<repo key>/t-<id>`, written out in full) and the button (Retry merge, Resume, Reset to Backlog). A question needs no such line: the Inbox's Answer box is its fix. `GET /api/inbox` lists one entry per flagged ticket: its newest `question` or `failure` note, a question only while no `answer` note follows it, with `kind` and `status`; the Inbox window shows it with the buttons the line names. `daemon/test/lifecycle.test.ts` checks every such row.

| row | note | To resolve |
|---|---|---|
| fail at the cap | `stopped after 4 failed tests` | read the tester's notes, fix the ticket if it asks for the wrong thing, Reset to Backlog and Launch |
| ask | the question | (the Answer box) |
| exit | `agent exited without reporting` / `launch failed: …` / `ended by the operator from the terminal window` / `agent could not start: Windows failed to start its process N times (0xC0000142)` | Resume (the agent starts again in the same worktree), or Reset to Backlog to start over |
| silent | `agent silent for N min: its transcript has had no new line since <time>. Last lines of its terminal:` and up to 10 lines | open its terminal; fix what it waits on there, or Restart if it is hung. The flag clears by itself if the agent writes again |
| conflict at the cap, on submit | `merge conflict with <base>: …` / `worktree has uncommitted changes; …` | in the ticket's worktree (its full path) commit or discard, merge the base, fix, test, commit, Resume |
| conflict at the cap, in the queue | `merge conflict with <base>: …` | in the ticket's worktree (its full path) merge the base, fix, test, commit, Retry merge |
| dirty | the `git status` lines | commit or stash in the main checkout, Retry merge |
| unmerged | `merge did not run: git failed to run N times:` and the error | check that git runs in the main checkout, then Retry merge |
| unpushed | `merged into <base>, but git push to <remote> failed, so the ticket is not closed:` and git's message | in the main checkout pull and merge what the remote has, or reconnect or sign in to the remote, then Retry merge (it pushes again) |

### Open questions

A ticket's open question is its newest `question` or `failure` note when that is a question with no `answer` note after it, on a flagged ticket (`openQuestion` in `daemon/src/lifecycle.ts`). A newer question replaces an older one in the Inbox, and a failure written after it (the agent exited) replaces it with that failure's Resume. While the worker's own question is open (one it asked with `ask_operator` or `request_permission`, not a Claude Code prompt) its `move_ticket(testing)` is refused, so it waits for the answer in its terminal. An answer the operator types in the agent's terminal counts: Enter there while the question is open applies `typed`, which writes the answer note and clears the flag, and the agent may then move on. The daemon keeps the line typed since the last Enter (`server.ts`, backspace honoured, escape codes dropped, a bracketed paste kept as one line with its line breaks as spaces) and passes it to `typed`. Under an `ask_operator` question the note is the operator's words, then "(answered in the agent's terminal)"; Enter on an empty line (or a menu choice made with arrow keys), a permission request and a Claude Code prompt keep only "answered in the agent's terminal". Every line typed while the question is open is the answer, side remarks included, and a line edited with arrow keys or recalled from history can differ from what the agent received. The words go in the note only, never in a log or an audit row. "Approve" typed under a permission request grants it like the Inbox's Approve (table above). Every `answer` (`answer` in `daemon/src/lifecycle.ts`) ends the note and the typed line with the ticket's level in brackets: `[agent level 0, unchanged]`, or `[agent level 1 now]` after the Inbox's Approve. When the open question is an `ask_operator` one and a `request_permission` question of the current run still has no answer or failure after it (asked on a daemon older than #298), an answer starting yes, ok, approve, allow, done, `a` or `a)` approves that request as the terminal does (audited `via: answer`) and ends `[approved request_permission <id>: agent level N now, was agent level M; retry the refused call now]`; a line typed in the terminal approves it the same way. `ask_operator` is refused while the ticket's open question is its own permission request (the same refusal as a second `request_permission`), and for a question asking the operator to raise the agent level or read all, so a level is only ever asked for with `request_permission`. An Inbox answer to a question whose agent is gone is kept as a note and starts the phase's agent again (as Launch), so a ticket in testing gets its tester. A daemon restart closes an open question whose agent it killed (below). `request_permission` is refused while the ticket's open question is an earlier permission request, with a refusal naming the Inbox, the Ticket tab and the terminal as the places to answer it; a permission request that is no longer the open question (a failure note came after it, or a launch, resume or restart cleared the flag) is not shown anywhere and does not block a new request.

### Retries

The first execute run is attempt 0. Each failed test adds one to `retry` and runs execute again, up to `retry` = 3: the first attempt plus exactly three retries. The fourth failed test stops the ticket with `needs_human`. A merge conflict counts against the same `retry`: below the cap it sends the ticket back to the worker, at the cap it flags it. Each retry's prompt carries the failure notes of the attempt before it (`docs/AGENTS.md`).

### Work already on the base

A ticket can be filed or launched after another ticket already landed its work (ticket #122: filed the same second the fix merged, then failed twice for "no change"). Nothing checks a new ticket against the base, so the worker does: it makes no change, proves each criterion against the code, posts a `decision` note naming the base commits and the evidence, and submits the empty branch with `move_ticket(testing)` as usual (`templates/execute.md`). The tester gets that note in `{{notes}}` and `(none)` as the diff; `templates/test.md` tells it to judge each criterion against the code on the base and pass when all hold. A pass takes the ordinary `pass` row: the merge queue finds nothing to merge, closes the ticket (`merged_at` set, worktree removed) and the base does not move. No operator action and no retry is spent (`daemon/test/lifecycle-done-on-main.test.ts`).

### Checks the agent cannot make

Some criteria need a device, DNS, a phone or an account no agent can reach (ticket #290: an HTTPS-on-a-Pi ticket passed twice on merged code and green unit tests and was never deployed). Merged code does not prove them, and neither does an empty diff. The worker asks the operator to make each such check with `ask_operator`, waits for the answer, and lists the checks in `move_ticket`'s `manual_checks`; the tester lists the ones it cannot verify in `report_test`'s `manual_checks`. Both calls are refused (`move_ticket` to testing or done, `report_test` with `passed: true`) while the ticket has no operator answer to an `ask_operator` question; a `request_permission` question or a Claude Code prompt does not count. The tester reads the answer and fails the ticket, naming the missing check, when it is absent or says the check did not hold (`daemon/test/manual-checks.test.ts`).

### Feedback tickets

Some tickets exist to get the operator's answer: a mockup, a choice sheet, a draft to review (Portfolio Website #87: the worker built a videos-page mockup, the tester passed it and it merged a minute before the operator pasted their choices in as a failure note). Such a ticket carries the tag `feedback`. The planner sets it with `create_ticket`'s `feedback: true`; with `feedback` omitted, a title, body or criteria asking the operator to paste something back, pick choices, or give feedback or review tags it too, and `feedback: false` never does (`feedbackTags` in `daemon/src/api.ts`). The operator can add or remove the tag by hand. The worker's prompt says so under the ticket.

On such a ticket `submit` and `settle` are refused until the ticket has an operator answer to an `ask_operator` question. A `request_permission` question, a Claude Code prompt, an answer from the operator terminal (`answer_question`) and a terminal answer with no words (Enter on an empty line, or an older note holding only "answered in the agent's terminal") do not count; one typed in the agent's terminal with words does (`daemon/test/typed-answer.test.ts`). The answer is an ordinary `answer` note, read with `get_ticket` by the worker and the planner. The worker then moves the ticket to done (`settle`: merged like a pass, with no tester run), files the follow-up build ticket with the feedback in its body first when the answer asks for one, or moves it to testing when it also built something a tester can check (`templates/execute.md`, `daemon/test/feedback-hold.test.ts`).

### Escalation

The ticket's `model` and `effort` override the execute phase only, so a retry runs with the same ones; test runs keep the phase default. Only the planner (`set_model`, `create_ticket`) and the operator (UI or the operator terminal) set them; a worker or tester that thinks the work needs a bigger model says so in its note.

### Ending a session

Both CLIs run interactive sessions that never exit by themselves. When an agent's `move_ticket` or the tester's `report_test` is accepted, the board revokes its grant and kills its terminal; that exit is expected (`runs.outcome` = the event: `submit`, `pass`, `fail`). The operator's X on a terminal (`DELETE /api/sessions/:id`) sets `runs.outcome` = `closed`, revokes the grant and kills the pty, then applies `exit` itself with the failure note "ended by the operator from the terminal window" (role `operator`), so the ticket is flagged with the usual "To resolve:" line and offers Resume; the exit handler sees `closed` and writes no second note. A brainstorm has no ticket, so ending one only stops it. A reset to Backlog ends the ticket's sessions with `runs.outcome` = `reset` and flags nothing (Resume, Restart and Reset). Any other exit, including the operator revoking a grant and the daemon shutting down, is the `exit` event (`runs.outcome` = `exit`), so a ticket can never sit in a running column with no agent and no flag. The one exception is an agent that never started (`runs.outcome` = `unstarted`, next section).

### Processes that never started

On a loaded Windows machine (hundreds of processes) Windows sometimes refuses to start a process: it exits at once with `0xC0000142` (STATUS_DLL_INIT_FAILED) before running a line of its own. The agent's terminal then shows nothing but ConPTY's opening escape codes, and a git the daemon runs exits with no output. Nothing is wrong with the ticket, so the board starts the same thing again (`START_RETRY` in `daemon/src/lifecycle.ts`: every 2 s, up to 3 more times) before anyone is asked:

- **An agent** whose terminal exits with that code, before any `move_ticket` (`notStarted` in `daemon/src/git.ts`), gets `runs.outcome` = `unstarted` and no note. Two seconds later, if the ticket is still in its phase's column, unflagged and with no agent, the running-ticket `launch` row starts its phase again. A Claude Code launch that was resuming a killed conversation resumes it again: `unstarted` runs are skipped when looking for the conversation to resume. After the fourth failed start in a row the `exit` row flags it with "agent could not start: …".
- **A merge job** whose git did not run (`gitNotRun`: that exit code, a spawn error, or a failure with no output at all, which git never gives for a verdict such as a conflict) is queued again rather than reported as a conflict. After four tries the `unmerged` row flags the ticket, its worktree kept, and Retry merge queues it again.

### Silent agents

An agent can stop without exiting: an API call that never returns, or a CLI sitting at its prompt after an error it cannot get past ("There's an issue with the selected model"). The pty is no signal, because Claude Code's spinner animates while it waits. The board watches the transcript instead (`watchSilence` in `daemon/src/lifecycle.ts`): every minute it looks at each live ticket session's transcript, Claude Code's `<config>/projects/<cwd>/<runs.session_id>.jsonl` or, for Codex, the newest `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl` written since the session started whose `session_meta` cwd is the worktree (`transcriptSize` in `daemon/src/launcher.ts`). A session whose transcript has not grown for `idle_minutes` (`~/.kanban95/settings.json`, Settings → Agents → Silent agents, default 20) gets the `silent` row: `needs_human`, a note naming the minutes and the last 10 lines of its terminal (escape codes stripped), and the chord. A session with no transcript yet counts from its start. Time the ticket spends flagged (a question waiting for the operator) does not count as silence, and neither does a wait on background work (Background work below).

The default is above the 10 min tool timeout, so a long test run is not flagged. The agent is left running: the operator opens its terminal, fixes what it waits on there or presses Restart. If its transcript grows again while the silence note is still the ticket's latest note (no question since), the watch applies `woke` and the flag clears by itself, so a long step that was healthy after all does not hold the card red or keep the runner waiting.

#### Background work

A Claude Code agent that ended its turn while work it started in the background still runs is waiting, not stuck: Claude Code wakes it when the work ends. It gets neither the nudge nor the 20 minute flag (`turnState` in `daemon/src/lifecycle.ts`, answer `waiting`). When the work ends, Claude Code writes to the transcript, so both periods start again from that moment.

- Counted as started: a tool result with `toolUseResult.backgroundTaskId` (a background command, or one Claude Code moved to the background), with `toolUseResult.resumedAgentId` (a finished or stopped subagent started again with `SendMessage`), or one that begins "Command running in background with ID", "Async agent launched" (a subagent) or "Workflow launched in background".
- Counted as ended: a task-notification with its `<tool-use-id>`, whatever the status (completed, failed, killed, stopped), or a `TaskStop` result naming its task id, which sends no notification.
- Work started before the session was spawned is ignored: it belonged to an earlier process of a resumed conversation and died with it.
- An agent in the middle of a turn is not waiting, so a hung API call is still flagged with background work running.
- A `Monitor` watch is not counted.
- Work that never ends (a dev server left running, a hung subagent) holds both for as long as it runs.

#### Nudge

An agent can also end its turn with a progress report and no tool call, then sit at its prompt with its ticket still open. On the same tick the watch checks each live Claude Code worker or tester (`nudge` in `daemon/src/lifecycle.ts`) whose ticket is still in its phase's column (`in_progress` for a worker, `testing` for a tester) and unflagged, with no Claude Code prompt up, and whose transcript has not changed for the quiet period (`NUDGE.quiet`, 2 min). It reads the transcript once per size (`turnState`): the agent stopped when the last `user` or `assistant` entry (side chains skipped) is an assistant message with no `tool_use` block and a `stop_reason` other than `tool_use`. Background work still running holds the nudge (Background work above).

When it stopped, the board types one line and Enter into its terminal, as Inbox answers are typed:
- worker: "Your ticket is still open. Continue with the work. If something blocks you, ask with ask_operator."
- tester: "Your ticket is still open. Continue with the testing and finish with report_test. If something blocks you, ask with ask_operator."

At most 2 nudges per run (`NUDGE.max`). The third stop applies the `silent` row at once, without waiting `idle_minutes`, with the note "agent stopped 3 times without finishing: …" and the last 10 lines of its terminal; `woke` clears it the same way if the agent writes again. The quiet period counts like silence: time flagged does not count, and a flagged ticket (a question or permission ask waiting) is never typed into. Brainstorm and operator terminals have no ticket and are never nudged. Codex sessions are not nudged: their rollout has a different format, and the silence watch still covers them.

Why 2 min: Claude Code writes an assistant message to the transcript only once the message is complete, so a text-only entry is a finished turn, not one still streaming its tool call; background work is detected from the transcript instead of waited out. The quiet period only has to cover the entries Claude Code writes after a turn (hooks, turn summary) and a short pause before the operator would have typed anyway.

#### Usage limits and logins

Claude Code writes an API error into the transcript as an assistant entry with no tool call (`message.model` `<synthetic>`, `stop_reason` `stop_sequence`) and an `error` field, so to `turnState` it looks like a finished turn. Before the nudge, the watch reads the last `user` or `assistant` entry of each live Claude Code ticket session once per transcript size (`apiStop` and `limited` in `daemon/src/lifecycle.ts`). Codex sessions are not read for it.

- `error: "rate_limit"` (the plan's 5-hour or weekly limit): Claude Code waits and continues by itself once the limit resets (`autoContinueAtUsageLimit`, on by default in interactive sessions), so the session is left open, with no nudge and no silence flag. The reset time is the entry's `quotaLimits.resetsAt` (or `apiErrorParams.rate_limit_info.resetsAt`); without it, a time read from the error text or the last 10 terminal lines ("resets 5:10pm", "continue automatically at 5:10pm", the next such local time after the error); without that, the wait is 5 h 30 min from the error (`LIMIT.unknown`). If the transcript has gained no line 30 min after the reset (`LIMIT.grace`), the `silent` row applies with the note "agent silent after a usage limit: …" naming the reset time. A reset more than 24 hours away (`LIMIT.far`, a weekly limit) does not continue by itself, so it is flagged at once with the reset time in the note.
- `error: "authentication_failed"` ("Login reached its time limit · Please run /login"): a nudge cannot fix it, so the `silent` row applies at once with the note "Claude Code's login expired (…). Run /login in a normal Claude Code terminal, then restart the ticket."

The board never reads Claude Code's credentials file for either case. When the transcript grows again, the entry is no longer last and the ordinary silence watch, nudge and `woke` apply.

### Claude Code prompts

A few of Claude Code's own safety checks ask "Do you want to proceed? 1. Yes 2. No" even under `--dangerously-skip-permissions`, and no permission rule turns them off (Claude Code 2.1.296: "Dangerous rm operation on possibly-empty variable path … cannot be auto-allowed by permission rules"). Unattended, Claude Code denies by itself after about two minutes, long before `idle_minutes`. So on every tick the silence watch also reads the end of each live Claude Code ticket session's terminal (`claudePrompt` in `daemon/src/lifecycle.ts`, pattern `CLAUDE_PROMPT`): a terminal ending in that menu, from "Do you want to proceed?" through the key hint line ("esc to cancel" since Claude Code 2.1.349 put its key hints in lower case, "Esc to cancel" before; both match) with only the countdown's digits after it, applies `ask` on an unflagged ticket. The question is `PROMPT_ASK` followed by the menu and the lines above it that say what it asks, so it shows in the Inbox with the chord like an `ask_operator` question. The operator's answer goes through the ordinary `answer` row, except that an answer to such a question is typed as the option's number: "1", "yes" or "Y" types `1` (the first option whose label starts with the answer), then Enter. When the menu goes away without an Inbox answer (Claude Code denied it, or the operator answered in the terminal) and the transcript grows again while that question is still the ticket's latest note, the watch applies `woke` and writes an `answer` note saying the prompt closed, so the question does not come back in the Inbox. Codex sessions are not read for it. The agent templates also tell agents not to write the `rm` that raises the commonest one.

### Restart

No agent survives a daemon restart, and an agent killed by one did nothing wrong. While the daemon shuts down (`close()`, as Start → Restart board does), an agent's exit writes its run row but does not apply the `exit` row, so the ticket stays unflagged. On start, every running ticket without a live session and without `needs_human` gets a failure note ("agent exited without reporting (the daemon restarted)") and the running-ticket `launch` row: the agent for its phase starts again in the same worktree, `retry` unchanged, no operator action. A running ticket with no worktree never had an agent (imported, or set that way in the db) and is left as it is, with no note, until the operator launches it: a migration that leaves hundreds of tickets In Progress must not start hundreds of agents, each a `git worktree add` before the port line (2026-10-14: 318 such tickets kept a board from opening). A Claude Code agent continues its killed conversation (`--resume`, see Resume above); otherwise the new session gets that note in its prompt. If that agent then exits without reporting, the ordinary `exit` row flags the ticket. A ticket flagged by an open question gets an `answer` note in the asking agent's role ("closed unanswered: the daemon restarted and the agent that asked is gone. …") and the same `launch` row, so the flag clears and the agent starts again and asks again if it still needs to. Any other ticket already flagged before the restart stays flagged until the operator resumes it. Every done ticket that never merged and is not flagged is queued for merge again.

There is no Pause yet; when it exists, a paused board flags these tickets (`exit`, with the "To resolve:" line) instead of resuming them.

## The runner

**Run** (Board toolbar, Start menu, Ctrl+L) lets the board work the backlog by itself, up to `concurrency` tickets start to finish (execute, test, merge) at a time. `tick` in `daemon/src/lifecycle.ts` runs after every `apply`, after a ticket is created (Board, `create_ticket`, or filed from another board), after a ticket is deleted, and once on daemon start, after `recover`. While the runner is on and fewer than `concurrency` tickets are running, it applies `launch` to the next candidate.

- **Concurrency** is `concurrency` in `settings.json` (an integer 1 to 10, default **3**), so it follows the global file or the project's own copy like every other setting. Set it from Settings → Agents → Runner, under the All projects / This project switch. `runner.json` holds only the flag: `{"on", "why"?}`; a `concurrency` key left in an older one is ignored. `PUT /api/runner` refuses a body carrying `concurrency` with `400`. A save of settings.json, or a project copy started or removed, ticks at once: a raise launches straight away, a cut stops new launches until running drops below it; nothing running is stopped. Another board picks up a global change on its next tick.

- **Running** means not flagged and in `in_progress` or `testing`, or in `done` and not merged yet: the next ticket starts only once the previous one has merged. A flagged ticket does not count; it waits for the operator in the Inbox while the runner goes on.
- **A candidate** is a backlog ticket with `needs_human = 0` whose every dependency is merged. The runner never launches a flagged ticket or one whose dependency has not merged; it takes the next one instead.
- **Order**: lowest id first, nothing else. A candidate is skipped only for a flag, Blocked or a dependency that has not merged; tags, template, effort, criteria and the files a ticket touches never reorder the queue. Two running tickets that touch the same file meet in the merge sync below.
- **It stops itself** when nothing is running and no candidate is left: the flag goes off with `why: "nothing left to launch"`, a `ding` (`ticket: null`) plays and the status bar says "Runner stopped: nothing left to launch". A backlog ticket held only on a running ticket's merge is not "nothing left": the runner waits for that merge. Tickets that stay behind (flagged, or held on a flagged ticket) wait for the operator.
- **Stop** turns the flag off. Running agents finish their current phase and their merges land, but nothing new starts, not even by the board's own triggers (Stop holds every automatic launch, below). `PUT /api/runner {"on": false}` also clears `blocked_on_deps` on every Backlog ticket (Cancel wait, below, for all of them), so nothing staged starts later by itself, and its reply adds `cleared`, the number of holds cleared; the status bar says "Runner stopped, n holds cleared." The runner turning itself off clears nothing. The operator's own Launch on a card works either way. A ticket that hits the retry cap and flags never stops the runner.
- **A restart** keeps the flag (`<repo>/.kanban95/runner.json`, git-ignored); `recover` resumes the running tickets and the runner carries on from there.
- **Housekeeping** tickets created after every `housekeeping.every` merges are candidates like any other and take their place by id.
- **A stale board** (a merge changed the daemon's own code) launches no candidate until it has restarted: Restart after a merge, below.
- **Tester memory queue**: memory never holds a worker. When a worker submits, its tester joins a queue (`queueTest` in `daemon/src/lifecycle.ts`) and starts only while free memory (`memory.free`, `freeMemory()` in `memlog.ts`) is at least 1 GiB (`TEST_FLOOR`, hardcoded). The queue starts the oldest tester first, one per check, and checks again on every agent exit and every 30 s while anything waits. A waiting ticket stays in Testing with no agent and still counts against `concurrency`. While one waits under the floor, `GET /api/runner` adds `lowMemory: {free, floor, waiting: [ids]}` and the status bar says "testers waiting for memory: #N (X GB free)". Launch, Resume and Restart on a Testing ticket, and recovery after a daemon restart, start the tester at once and take it out of the queue. The queue is in memory: a restart forgets it and recovery starts those testers. Free memory on Windows (and Linux) is `os.freemem()`, which on Windows is available physical memory, free plus standby, as Task Manager's Available; on macOS it is free + inactive + purgeable + speculative pages times the page size from `vm_stat`, cached for 5 s, falling back to `os.freemem()` (with one stderr line) if `vm_stat` fails. The `free=` field of `.kanban95/memory.log` uses the same figure.

Tickets held with `blocked_on_deps` by a manual Launch keep their own path: the board launches them when their last dependency merges, while the runner is on. Dependency cycles cannot exist: `create_ticket`, `update_ticket` and `PATCH /api/tickets/:id` refuse a dependency list that would make a ticket depend on itself through any chain.

### Restart after a merge

A merge that changes `daemon/`, `templates/`, `shell/`, `package.json` or `package-lock.json` is not live until the daemon restarts (`board.stale`, `docs/ARCHITECTURE.md` → Stale daemon). Agents launched before the restart would run on the old code and the old templates, so a stale board finishes what it has and then restarts itself (`restartWhenIdle` in `daemon/src/lifecycle.ts`). Agents never run on the shell, so a merge that changed only `shell/` holds nothing.

- **Hold**: while `stale` is `daemon`, `tick` launches no candidate and `apply` holds a released dependent in Backlog (`blocked_on_deps` stays on). Tickets already running carry on to the end: worker, tester, conflict retries and the merge. The operator's own Launch is not held.
- **To finish**: the running tickets (as the runner counts them, so a done ticket waiting to merge counts), except a conflict retry held while the runner is off, plus any ticket with a live agent (a flagged one asking a question, say). The restart also waits for every open brainstorm and operator terminal (`terminals`), since it would end them; the operator closes them when done.
- **Self-restart** (`stale: 'daemon'`, the daemon run by the shell): once nothing is left to finish and no brainstorm or operator terminal is open, checked after every `apply` and every agent or terminal exit, the board restarts through `restartBoard`, the same path as Start → Restart board (build, then exit 75). It runs once; `recover` and `tick` on the next start carry on. `runner.json` is untouched, so a runner that was on launches the backlog again and one that was off stays off. A failed build keeps the hold, logs `[restart] ...` with the compiler output, and waits for the operator's Restart board (which shows the output) or the next merge, which tries again.
- **`stale: 'shell'`** (every changed path is under `shell/`) holds nothing and never restarts by itself: the runner carries on, and the Restart badge stays up until the operator relaunches (close Kanban95 and start it again). A later merge that also touches `daemon/`, `templates/` or a package file turns it into `daemon`. A daemon started by hand, without the shell, does not restart itself either; the operator uses Restart board.
- **`GET /api/runner`** adds `hold: {finish, terminals, restart}` while `stale` is `daemon`: `finish` is the count above, `terminals` the open brainstorm and operator terminals, `restart` is `self`, `manual` (no shell), or `failed` (the build failed). The Board status bar shows it in place of the runner line: "restart pending, N tickets to finish", then ", M terminals to close" when M is not 0, plus what the operator has to do when the board cannot restart by itself.
- **Installed app**: a daemon run from an installed `app/` (its install root, the folder beside the exe, has no `daemon/src`; `installed()` in `daemon/src/lifecycle.ts`) runs the installer's code, not the repo's. A merge never makes it stale, so nothing is held and it never restarts by itself; in the Kanban95 repo the merge shows up as release pending instead (Release board, below). Restart board there skips `npm run build` and just restarts.

### Release board

Start → Release board (`POST /api/release {bump}`, `release` in `daemon/src/lifecycle.ts`) cuts a release of Kanban95 from its own repo. Nothing releases on a push to main; only this button, or a `vX.Y.Z` tag pushed by hand, starts the release workflow (`docs/ARCHITECTURE.md` → Releases). It runs in the merge queue, so no merge lands in between, and refuses with `409` and the reason unless:

- the repo is the Kanban95 repo (it has `shell/tauri.conf.json` and a `package.json` named `kanban95`);
- `release` is true in `settings.json` (`releaseOn`, default false; Settings → Board → Updates → Show Release board). `GET /api/update` sends the same answer as `release`, and the UI shows the Start entry only when it is true;
- nothing runs: the same count the restart hold waits for (To finish, above), and no brainstorm or operator terminal is open;
- the main working tree has no uncommitted changes to tracked files;
- the branch has an upstream and no commit it lacks (as last fetched or pushed).

Then it runs `npm version <bump> --no-git-tag-version` in the main checkout, commits `package.json` and `package-lock.json` as "Release vX.Y.Z" by the operator's git identity (`user.useConfigOnly`, no trailer), tags `vX.Y.Z`, and pushes the branch and the tag in one `git push --atomic`, so the remote gets both or neither. If any step fails, the tag is deleted, the branch goes back to the commit it was on and the two package files are restored; the reply is `502` with npm's or git's message.

**Release pending.** In the Kanban95 repo with `release` on, at start, on each settings change and after each merge, the daemon counts the commits since the newest `v*` tag that touch `daemon/`, `shell/` or `templates/` (`releasePending`). When there are any, `GET /api/runner` adds `release: {pending: true, since, commits}` and the Board status bar shows "release pending (N commits since vA.B.C)" next to the runner or restart text. It never holds anything. With no `v*` tag yet, nothing is pending.

### Stop holds every automatic launch

The board starts an agent without an operator click in three places: a held dependent whose last dependency merged (`releaseDependents`), the scheduled housekeeping ticket, and a `conflict` below the retry cap sent back to the worker (on submit or in the merge queue). While the runner is off none of them starts an agent. The check is in one place, `apply` in `daemon/src/lifecycle.ts`: the board's own launches pass `auto`, and an `auto` event whose row would spawn an execute agent while the runner is off is held.

- **A held dependent** is not applied at all: it stays in Backlog with `blocked_on_deps` on, and is a candidate the runner launches once **Run** is on.
- **Housekeeping** is filed in Backlog and never launched by the trigger (runner on or off); the runner picks it up like any candidate.
- **A conflict retry** writes its row (In Progress, `retry` + 1, the failure note, the worker session ended) without the spawn. The ticket sits In Progress, unflagged, with no agent, and counts as running. `tick` starts its worker first when **Run** is turned on. The set of held retries is in memory: a restart forgets it and `recover` resumes the ticket like any running one.

Agents already running carry on, and the operator's own Launch, Resume, Restart and Reject never pass `auto`, so they work with the runner off.

### Cancel wait

`PATCH /api/tickets/:id {"blocked_on_deps": false}` clears a hold and nothing else: status, `retry` and notes stay, and a later merge of the dependency launches nothing; the ticket starts when the operator launches it or the runner picks it up as a candidate. The card menu's **Cancel wait** sends it for the selected held cards; **Stop** clears every held Backlog ticket at once (The runner, above). Reset to Backlog also clears the hold, but resets `retry` and `needs_human` too. No event is needed: no status changes and no effect runs. The Board's status bar shows "n waiting to launch by themselves" while any Backlog ticket has `blocked_on_deps` on.

### Blocked

`PATCH /api/tickets/:id {"blocked": true}` parks a ticket by hand; `{"blocked": false}` clears it. Only the operator sets it: no MCP tool takes it, and `update_ticket` drops a `blocked` field like any field it does not know. While it is set, whatever the status:

- Launch, Resume, Restart, Reject and Retry merge are refused (409, "cannot launch a Blocked ticket: Unblock it first"); the same events sent by the board itself (a released dependent, a conflict sent back) are skipped.
- The runner never picks it (`candidates`) and does not count it as running, so it holds no slot and no restart after a merge waits for it.
- A live agent is not stopped. Its report still moves the ticket (a submit goes to Testing, a pass to Done), but no tester or worker is started and nothing is queued for merge. A merge already queued is skipped when its turn comes. A move into Done by hand queues no merge.
- A daemon restart resumes no agent on it and queues no merge for it.
- Its dependents wait on it with `blocked_on_deps`, as on any unmerged dependency.

The flag is a column (`010-ticket-blocked.sql`), so it survives status moves (by hand or by an agent), Reset to Backlog and restarts. Clearing it starts nothing: a Backlog ticket is a candidate again, and a running or Done ticket waits for Launch or Retry merge. The card menu's **Block** and **Unblock** act on the whole selection; the Ticket window has the same button; the card shows a dark `blocked` badge; the filter word `is:blocked` shows only Blocked cards (`daemon/test/blocked.test.ts`, `daemon/test/ui-blocked.test.ts`).

### Worktree setup

A new worktree has no build dependencies. `.kanban95/config.json` `worktree_setup` (`docs/DATA.md`; `npm ci` for this repo) is a shell command the daemon runs in the worktree after creating it and before the first agent starts there (`prepareWorktree` in `daemon/src/launcher.ts`). It runs with the agent's pty environment (the allowlist, the daemon's Node first on `PATH`, `KANBAN95_AGENT`, no token, `TEMP`/`TMP`/`TMPDIR` set to `~/.kanban95/tmp/<temp key>/setup-<ticket id>/`, deleted when it ends) and asynchronously, so the daemon keeps serving meanwhile. While it runs the ticket counts as live (a second Launch is refused) but has no session or run yet: its card shows a `setting up <elapsed>` badge (`setup` in `GET /api/runner`) that counts seconds and whose tooltip holds the command's last three output lines, both refreshed every 2 s while any setup runs. Its terminal opens at Launch, under the same `terminals.auto` rule per phase as an agent's (`#<id> — <phase> — setup`, `/pty/setup/<ticket>`): it shows the command and its output live, typed keys go nowhere, and when the setup succeeds the agent's output follows in the same window with no click, the setup output kept in the scrollback above it (the window has xterm's `scrollOnEraseInDisplay` on, since ConPTY clears the screen when the agent's pty starts). A failed setup leaves the window open with its output, marked ended. X on the window during setup, after a confirm, cancels the setup (`DELETE /api/tickets/:id/setup`) and flags the ticket as ending an agent does ("ended by the operator from the terminal window"). On success a marker in the worktree's git dir (`git rev-parse --git-path kanban95-setup-done`) records it, so a resumed, restarted or retried run in the same worktree does not run it again; the marker goes with the worktree, and a fresh worktree (a rejected merged ticket) runs it again.

A non-zero exit, a command that will not start or one still running after 15 minutes is a launch failure: the `exit` row flags the ticket with `launch failed: worktree_setup "<command>" failed (<exit code>) in <worktree>; last output:` and the last 20 non-blank lines. No marker is written, so Resume runs it again.

A setup is cancelled with its whole tree (`killTree`) when its ticket is restarted, reset, moved or deleted, and when the daemon closes; `close()` waits for its shell to end (`killAll`). A cancelled setup writes no marker and flags nothing. A new setup for the same ticket waits until the earlier one has ended, so two never run in one worktree. Each spawn takes a generation; a setup that ends after a newer spawn of its ticket starts nothing and flags nothing, so it cannot launch an old phase or the settings captured before a Restart. An absent key runs nothing; a key that is not a non-empty string is a launch failure naming it.

### Shared setup

On a slow drive the setup is most of a launch: on a USB hard disk formatted exFAT, `npm ci` for this repo took 104 s per worktree against 7 s on an internal NTFS SSD (2026-11-19), because it writes about 5 500 small files. `.kanban95/config.json` `worktree_setup_shared` (`docs/DATA.md`) lists the files that decide the setup's result. With it the command runs once for all worktrees (`sharedSetup` in `daemon/src/launcher.ts`, `daemon/test/setup-shared.test.ts`):

- The board copies the listed files from the main checkout into the worktrees root (`<data folder>/worktrees/<repo key>/`, the parent of every `t-<id>`) and runs the command there. A stamp, `<root>/.kanban95-setup`, holds a hash of the command and those files.
- A new worktree whose own copies of the files hash to the stamp runs nothing: its marker is written at once. Node finds `<root>/node_modules` by looking up the folder tree, and npm puts every parent's `node_modules/.bin` on a script's `PATH`. Nothing is linked and the worktree holds no `node_modules`.
- When the main checkout's files no longer match the stamp, the next launch runs the command in the root again, but only while no agent session works in a worktree under the root: a running test may hold the old files open. Until then a new worktree runs the command in itself, as without the key.
- A worktree whose files differ from the stamp (a ticket branch that changed the lock file, a ticket base with other dependencies) runs the command in itself. A dependency an agent installs in its worktree lands in the worktree's own `node_modules`, which wins over the shared one.
- Launches wait for a shared run in progress; its output shows in the terminal of the ticket that started it. A failed or cancelled shared run leaves no stamp, so the next launch runs it again.
- The janitor leaves the shared files alone (it removes `t-<id>` folders only). They go with the root when the repo is no longer a registered project and holds no worktree.

Use the key only for a setup whose result is found from a parent folder (Node's `node_modules`). The main checkout keeps its own install.

### Sync: the base merged into the worktree

A ticket's worktree forks from the base at launch and never pulls it back in by itself, so with several agents running the first branch to land makes the others stale. `syncWorktree` in `daemon/src/git.ts` runs `git merge --no-edit -m "Merge <base> into ticket/<id>" <base>` inside the ticket's worktree, where `<base>` is the branch the main checkout has. The commit lands on the ticket branch, authored by the repo's git identity (the operator). It runs twice:

- **On submit**, before the tester is spawned, so the tester tests the combined code.
- **In the merge queue**, just before the merge into the main checkout, so that merge is conflict-free by construction.

Clean or already up to date: carry on. A conflict runs `git merge --abort` in the worktree (no merge is left in progress there) and raises `conflict`. A worktree with uncommitted changes to tracked files (an agent that died mid-edit) is not merged at all: the changes are left untouched and `conflict` is raised with the note "worktree has uncommitted changes; commit or discard them, then submit again" and the `git status` lines. Untracked files (build output, test leftovers) are ignored.

When the queue's sync brings in new commits the ticket lands anyway, without another test run: the worker merged and the tester tested at submit, and the queue sync usually brings in nothing or a little. The upgrade path, marked `ponytail:` in `queueMerge`, is to send the ticket back to testing when the sync touched files the ticket also touched.

### Ticket base

The base is the branch the main checkout has, unless a ticket's tag is mapped to another branch in `.kanban95/config.json` `bases` (`docs/DATA.md`), say `"bases": {"release-1": "main"}` on a board whose checkout is `dev`. Such a ticket uses that branch everywhere the base appears: its worktree forks from it, Sync merges it on submit and in the queue, it is `{{base}}` in the execute and test prompts (and the tester's diff), the ticket window's diff is taken against it, and the merge lands on it. The checked-out branch never enters it. `ticketBase` in `daemon/src/lifecycle.ts`; a ticket with no mapped tag, or a repo with no `bases`, behaves exactly as without the key (`daemon/test/ticket-base.test.ts`).

- **Landing**: when the branch is checked out in some working tree (the main checkout or one the operator added), step 4 of the queue runs there, dirty check included. When none has it, the merge commit is written with `git commit-tree` (the ticket branch's tree, the base and the ticket branch as parents, the title as message) and the branch moved with `git update-ref`, which refuses if it moved meanwhile. This needs the base already merged into the ticket branch, which step 3 has just done.
- **Push**: the ticket's base is pushed to its own upstream; the status bar's unpushed count stays the checked-out branch's.
- **Cleanup** deletes the ticket branch when it is in the ticket's base (`git branch -d` alone checks only the checked-out branch).
- **Config errors**: a `bases` that is not an object of tag to branch name, or a ticket whose tags map to two branches, fails the launch, the submit, or flags the merge `unmerged` with the reason. So does a base branch that does not exist.
- No post-land hook: carrying the landed work on to a superset branch (`git checkout dev && git merge main`) is the operator's.

## The merge queue

`daemon/src/merge.ts`. One queue for the whole daemon; a merge starts only after the previous one, and its cleanup, has finished. Each job:

1. waits until the ticket's tester terminal has fully closed;
2. refuses if the main working tree has uncommitted changes to tracked files. That is not the ticket's fault, so nothing is flagged: the job is queued again every 30 s and raises `dirty` only if the tree is still dirty 10 min after the first try (`DIRTY_WAIT`). It never merges into a dirty tree and never runs `git merge --abort` over the operator's edits. A Retry merge restarts the wait; a ticket moved out of done or merged meanwhile is skipped;
3. merges the base into the ticket's worktree (Sync, above). A conflict or uncommitted changes there raise `conflict` (back to the worker below the retry cap, flagged at it) and the main checkout is not touched;
4. runs `git merge --no-ff --no-edit -m "<ticket title>" ticket/<id>` in the main working tree, into whatever branch it has checked out. The commit is authored by the repo's own git identity (the operator), with the title as its only line: no ticket id, no trailer. If the base got a new commit after step 3 (the operator committing a dirty main checkout while the job ran), it does not merge: the job is queued again at once, so the new base is merged into the worktree before the ticket lands (`daemon/test/lifecycle-merge-moved.test.ts`). The check runs with no await before `git merge` starts, but a commit made while that git is starting still slips past. After the sync this cannot conflict; on any failure anyway it runs `git merge --abort` (a safety net), so the base is left exactly as it was, and raises `conflict`. A queue job never ends with the main checkout mid-merge;
5. pushes the base to its upstream (Push, below). A failed push raises `unpushed` and the job ends there;
6. on success raises `merged`, whose effects remove the worktree and branch before the next job starts.

A git in any step that did not run at all (Processes that never started, above) is no conflict: the job is queued again 2 s later, and the ticket is flagged `unmerged` only after the fourth try.

A job whose branch is already in the base (`git merge-base --is-ancestor ticket/<id> HEAD`) skips steps 3 and 4 and only pushes. That is Retry merge after a failed push, and also a daemon that stopped between the merge and the push: `recover` queues the unflagged, unmerged done ticket again and it is pushed then.

A job whose ticket has no `ticket/<id>` branch (an imported ticket, or one that never forked a worktree) has nothing to land: it sets `merged_at` and releases dependents, as a hand move into Done does, with no conflict note, retry or push. Without this, `recover` sent every such done ticket back to In Progress on each restart (`daemon/test/lifecycle-merge.test.ts`).

### Push

With `push_after_merge` on (`~/.kanban95/settings.json`, default on, Settings → Board → Git), the queue runs `git push <remote> <base>:<branch>` in the main checkout, where `<remote>` and `<branch>` are the base's upstream (`branch.<base>.remote` and `branch.<base>.merge`). Only then is the ticket `merged` (`merged_at`, cleanup). The push sends the whole base, so any earlier commits the upstream lacks go with it. It runs inside the queue job, so pushes never run beside a merge. `push` in `daemon/src/merge.ts`.

- **No upstream**: nothing is run and the ticket closes, so a local-only repo works as before. A plain folder the board made a repo (`docs/ARCHITECTURE.md` → Daemon lifetime) has no remote, so it stays this way, its unpushed count 0 and the Push button hidden, until the operator adds a remote and sets the base's upstream (`git push -u <remote> <base>` once); from the next merge on, pushes run.
- **Setting off**: nothing is pushed and tickets close as before.
- **Failure** (rejected because the remote has commits the base lacks, a hook refused it, offline, signed out): the merge stays in the base and `unpushed` flags the ticket with git's stderr. Git runs with `GIT_TERMINAL_PROMPT=0`, so a missing credential fails at once instead of waiting on a prompt nobody sees, and a push that hangs is killed after 2 minutes (`ponytail:` in `push`: the queue is held that long).
- **Credentials** are git's own (credential helper, SSH agent); the board never reads them (`SECURITY.md`).

On daemon start, with the setting on, the board counts the commits on the base its upstream lacks (`git rev-list --count @{u}..HEAD`, against the remote-tracking ref as last fetched or pushed; `countUnpushed`). A non-zero count shows "N commits not pushed" in the Board's status bar with a **Push** button (`POST /api/push`, audited as `board.push`), which runs the same push in the queue and clears the count. A refused Push answers 502 with git's message and keeps the count. A successful push after a merge also clears it.

## Run settings

The board names no model. Each run's CLI, model and effort come from `~/.kanban95/models.json`, which the operator edits in **Settings → Agents → Models** (or by hand):

```json
{
  "cli": "claude",
  "claude": {
    "models": ["<model id>", "..."],
    "plan": { "model": "<model id>", "effort": "medium" },
    "execute": { "model": "<model id>", "effort": "medium" },
    "test": { "model": "<model id>", "effort": "medium" },
    "operator": { "model": "<model id>", "effort": "medium" }
  },
  "codex": {
    "execute": { "model": "<model id>", "effort": "medium" },
    "test": { "model": "<model id>", "effort": "medium" }
  }
}
```

The ticket's `cli` overrides `cli`; its `model` and `effort` override the execute phase. `plan` is the brainstorm's phase; `operator` the operator terminal's, and the only one that may be absent (the CLI then runs its own default model). Effort defaults to `medium`. `models` is optional: when a CLI has one, a run's model (the ticket's or the phase default) must be in it. A missing file, CLI, model, a model outside that CLI's `models` list or a bad effort fails the launch at once ("launch failed: model <id> is not in the <cli> model list in <file>"), which flags the ticket with the reason and leaves no session running. The list is also checked when a model is set: `POST`/`PATCH /api/tickets` answer 400 and the MCP `create_ticket`/`set_model` refuse an id outside it, so a typo is never stored. No list, no check. Settings keeps the list on Save but does not edit it; add it by hand. Settings → Agents → Executables can name the executable per CLI (`~/.kanban95/settings.json` → `paths`); unset, the CLI is found on `PATH`.

## Operator preferences

Every template has a `## Operator preferences` section holding `{{preferences}}`: the contents of `~/.kanban95/preferences.md` (Settings → Prompts), followed by the `text` of each snippet that is on in `~/.kanban95/snippets.json` (in list order, a blank line between, names never injected; `docs/DATA.md`), read fresh at each render, `(none)` when both give nothing. A running agent keeps the prompt it started with. It is the operator's file, not the repo's, so it applies to every repo the board works on. Capped at 16 KB; a bigger save is refused.

A repo's prompts come from its own `.kanban95/templates/`, copied from `templates/`. On daemon start an unedited copy is replaced by a changed default, so it gets the section by itself; a copy edited in Settings → Prompts is never overwritten and needs the section added by hand (or Reset). Add it only once the board has been restarted on a build that knows `{{preferences}}`, because an older daemon refuses any template naming an unknown variable and every launch would fail. How a copy counts as unedited: `docs/ARCHITECTURE.md` → Prompts.

## Sounds

`done.wav` when a tester's pass moves a ticket to Done, `ding.wav` when a ticket is merged, `chord.wav` whenever `needs_human` is raised by the table (question, silent exit, silent agent, retry cap, conflict at the cap, dirty base, merge git never ran, failed push). The daemon sends `{"sound": "done" | "ding" | "chord", "ticket": <id>}` on the `/events` websocket; the UI plays `ui/sounds/<sound>.wav` unless that sound is off in Settings → Board → Sounds, and says the reason in the status bar ("#<id> passed, in Done.", "#<id> merged.", or the needs-human reason). Every transition also sends `{"ticket": <id>}`, so the board redraws that card without a reload (`docs/ARCHITECTURE.md` → Events).

## Janitor

`daemon/src/janitor.ts`. Every deletion writes an audit row (`janitor.worktree`, `janitor.session`, `janitor.process`, `janitor.grant`, `janitor.run`, `janitor.scrollback`; no grant). A directory that cannot be deleted (Windows refuses while a process still holds a file or sits in it) is audited as `error` and left for the next sweep; it never stops the daemon.

No removal deletes through a link. Before a worktree, a leftover directory among the worktrees, a session dir or a session temp folder is deleted, every junction and symlink inside it is unlinked without being followed (`unlinkLinks` in `daemon/src/git.ts`): `git worktree remove --force` once followed a worktree's `node_modules` junction into the main checkout and emptied its `daemon/`. If a link that resolves into the main checkout cannot be unlinked, the removal is refused, nothing more is deleted, and the refusal is audited as `error`. A non-forced removal (a deleted ticket's worktree) checks with `git status` that the worktree is clean before it unlinks anything, so a dirty worktree is kept with every file, symlink and junction as it was. After the unlink the only change allowed is the deletion of the tracked symlinks just unlinked; git is then forced past those. Anything else puts the links back and refuses.

- **After a merge**: the ticket's worktree is removed (forced: the committed work is on the base; what is left is build output and test leftovers) and its branch deleted. Windows holds a directory for a moment after the agent in it exits, seconds on a loaded machine, so removal is retried for about ten seconds. Before every try it checks the ticket is still `done` with the same `merged_at`; a rejection (or a later cycle landing) ends the cleanup without removing anything. Session dirs are already gone: each is removed when its terminal closes.
- **When a ticket is deleted**: the row goes first (its runs, notes and grants cascade away with it), then each of its live sessions has its pty killed; the UI closes the ticket's window and its terminals, and the runner fills the slot a running ticket leaves. The worktree is left to the next sweep. A delete refused because another ticket depends on this one leaves its sessions running.
- **On start and once a day**: worktrees under the repo's worktrees root (`<board home>/worktrees/<repo key>/`) whose ticket is gone or `done` and merged (a deleted ticket's worktree only if clean; a branch is deleted only if merged), session dirs, session temp folders (`~/.kanban95/tmp/<temp key>/`, audited `janitor.tmp`; a `setup-<id>` folder is kept while that ticket's setup runs; an older board's `<data folder>/tmp/<repo key>/` is deleted whole) and live grants with no live session, runs with no end and no live session (`outcome` = `lost`), run output files (`.kanban95/output/`) of runs that ended more than 30 days ago or no longer exist (the row, its outcome and the ticket's notes stay), and any output an older board still holds in `runs.scrollback` (moved to an output file, or dropped when older than 30 days). Then `VACUUM` only when more than a quarter of `board.db` is free pages, and `wal_checkpoint(TRUNCATE)`, so the `-wal` file is empty after every sweep. A worktree of an unmerged ticket, or of a merged ticket rejected back to a worker (`merged_at` kept, status not `done`), is never touched: it may hold the only copy of the work. A `t-<id>` folder with no `.git` entry (a half-removed worktree) fails `git worktree remove` with "is not a working tree" and is deleted as a plain leftover by the same rules.
- **Roots of old repo paths, on start and once a day**: the repo key hashes the repo's path, so a repo that moved or was renamed leaves its old root in `<board home>/worktrees/`. A sibling root (`<name>-<8 hex>`) whose key is no project in `projects.json` and none of whose folders has a `.git` entry holds no worktree and is removed whole (`janitor.worktree`, `unregistered: true`). A root with even one folder holding a `.git` entry, or of any registered project, is left alone; an unreadable `projects.json` skips this step (`sweepRoots` in `daemon/src/janitor.ts`).
- **Orphaned agent processes, on start and once a day**: one process listing (Windows `Get-CimInstance Win32_Process`, POSIX `ps`). A process whose command line names `<repo>/.kanban95/sessions/<key>/prompt.md` (the brief every CLI is launched with) for a key no live session holds is left over from a daemon crash, a hard reset or a kill that raced a starting process. Its whole tree is killed (`killTree`) and one `janitor.process` row (pid, key) written. The match is on this repo's session path, never a process name, so another board's agents and the operator's own CLI are left alone. A grandchild whose parent already died names no session dir and is not found.
- **The old local-home root**: before worktrees followed the data folder they lived in `<local home>/worktrees/<repo key>/` (`oldWorktreesRoot` in `daemon/src/git.ts`). While the pointer names another folder, the sweep handles each `t-<id>` there by the same rules, then removes that repo key folder once it is empty, and sweeps the old `worktrees/` for roots of old repo paths as above. An unmerged ticket's worktree there is used in place until its ticket ends.
- **Once, the old layout**: an older board kept worktrees in `<repo>/.worktrees/`. The sweep handles each `t-<id>` there by the same rules, then removes the directory once it is empty. An unmerged ticket's worktree there stays until the ticket's next launch moves it to the worktrees root. A file OneDrive still holds leaves it for the next sweep.

## Housekeeping

Every time the number of merged tickets (housekeeping tickets not counted) reaches a multiple of `housekeeping.every`, the board creates a ticket that runs the `housekeeping.md` template and leaves it in Backlog, where the runner picks it up like any other (or the operator launches it): same worktree, test, retry and merge path. The **Housekeeping** button creates one and launches it at once. Settings → Agents → Housekeeping switches the automatic ticket off and sets the interval; both live in `~/.kanban95/settings.json` and default to on, every 10:

```json
{ "housekeeping": { "auto": true, "every": 10 } }
```

Each housekeeping ticket's body ends with `Brain review: start at offset <n>.`, written by `housekeeping()` in `daemon/src/lifecycle.ts`. `<n>` is the number of housekeeping tickets already on the board (`template = 'housekeeping'`) times 50, modulo the row count of the project and global brains together, rounded down to a multiple of 50; with 50 rows or fewer it is 0. The housekeeper lists 50 rows from there with `brain_search` (`offset`), so successive runs walk both brains a page at a time and start again at the newest rows. Reading every row on every run would cost several times the brain text each time. Nothing is stored for this either: a deleted housekeeping ticket only makes a later run repeat a page.

The count is derived from the database (`template = 'execute' AND merged_at IS NOT NULL`), not stored: a counter in the committed `config.json` would leave the base branch dirty after every merge, and a dirty base refuses launches and merges.

## REST

| method | path | event |
|---|---|---|
| POST | `/api/tickets/:id/launch` | `launch` |
| POST | `/api/tickets/:id/answer` | `answer`; body `{ "answer": "..." }`, non-empty |
| POST | `/api/tickets/:id/merge` | `merge` |
| POST | `/api/tickets/:id/resume` | `resume` |
| POST | `/api/tickets/:id/restart` | `restart` |
| POST | `/api/tickets/:id/reject` | `reject`; body `{ "reason": "..." }`, non-empty (`400` otherwise) |

Each returns the ticket (`200`), `409` with the refusal when the table has no row, and is audited like every REST mutation (`tickets.launch`, `tickets.answer`, `tickets.merge`, `tickets.resume`, `tickets.restart`, `tickets.reject`).

`GET /api/runner` returns `{on, why?, running: [ids], setup: [{ticket_id, started_at, output}], left, backlog, lowMemory?}`: the flag, why it last stopped itself, the tickets it waits on, those of them still in their worktree setup (when it started and its last three output lines, terminal escapes stripped), the candidates left, the number of backlog tickets and, while a tester waits for memory, free memory and the floor in bytes and the waiting ticket ids (Tester memory queue). `PUT /api/runner` with `{"on": true | false}` turns it on (and launches at once) or off and returns the same, plus `cleared` (holds cleared) on off; audited as `runner.set`.
