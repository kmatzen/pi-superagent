# Design decisions

## Why work starts on GitHub

A reviewer who spots a problem in a pull request already has the diff and a place to leave a
comment. Asking them to copy that comment onto a separate task board would split the conversation
just when the worker needs its context. Issues, comments and reviews therefore enter through the
same source, `source-github.ts`. A new request can open a ticket, and feedback can reach the
worker that made the change.

**Check the author before routing the message.** An accepted request starts a worker with a shell
on the operator’s machine. A comment on an existing ticket goes straight to that worker, so a
permission check in the judge alone would miss follow-ups. The engine checks `scopeOf` first.
By default it admits the GitHub associations `OWNER`, `MEMBER` and `COLLABORATOR`. A missing
association fails the check. Setting `PI_SUPERAGENT_ALLOWED` replaces that rule with a login list.

**Establish a baseline on the first poll.** An early version treated an entire backlog as new work
when the operator connected a repository. The source now saves the initial set of open issues and
seeds the review cursor. Closing and reopening an issue makes it eligible again. Its updated
timestamp distinguishes the new trigger from the earlier one. See `Intake.tla` C1 and C2.

**Spend the intake label, and close the issue a ticket finished on.** *(The label half is superseded: see
"Delete the labels" below. Closing the finished issue stands.)* That timestamp is GitHub's
`updated_at`, and GitHub moves it when a comment lands — including the router's own receipt. A
labelled issue therefore re-asked on every poll, and the router's speech was what recruited the next
worker: measured 2026-11-09, 26-31 label triggers in a burst at every completed tick, one ticket
reporting the same sentence 93 times in 20 hours, another waking a fourth worker nine hours after
its merge. The label is an act, not a state, so the source journals the grant it takes
(`source:github:<repo>:label-grants`), takes the label off, and hands the grant back only when the
label comes off. A finished ticket then closes its issue, because intake hears open issues and a
`ready` report with no pull request leaves nothing to wait on. A person's comment, or a reopen,
still starts the work: that is new inbound speech, and the only thing that is.

**Check the label's author and its moment, not just the journal.** *(Superseded: see "Delete the labels".)* The journal above is per-repository
state, so it does not survive a rebuilt database, and a label a token without rights cannot take off is a
standing ask with nothing behind it. The second lock asks GitHub who applied the label — the issue events
feed, the only read that answers — and compares that moment with the router's own last reply on the
issue. A label older than the router's last reply is an ask it heard and answered; a label newer than it is
a person asking a second time, which is the door intake keeps open. The check is deliberately *not* "a
human applied it": `superagent intake` labels with the deployment's own token, so a real ask and the
router's speech carry the same login (measured 2026-11-09: one board issue labelled by the operator login,
another by the bot login, both deliberate). An unreadable answer fails open, because losing intake costs
more than the loop the journal already stops. The trigger now names the label's author too: it used to
credit the issue's author and hardcode `human: true`, which is what made every one of the 8 label triggers
on one ticket read as the operator asking again.

**Delete the labels.** The operator retired them on 2026-11-10 ("These labels are obsolete"; "unlabeled
issues should absolutely be processed"), and on 2026-11-11 the router still wrote `agent-requested` on every
re-grant, read a journal of label grants, and asked GitHub who applied each label. All of it is gone: the
source reads no label and writes none, `superagent intake` (which only stamped the label) exits with a note
saying so, and a re-grant is a trigger marked `via: grant` and nothing else. What a label used to decide, the
router decides from its own tickets (`regrantable`): an issue that never had a ticket is starved work, an
open ticket qualifies by the state of its work, and an issue whose tickets all ended is never re-granted,
because that is finished work waiting on its pull requests, or a stop. A person's comment on a stopped
ticket's issue goes to the judge, which may open a new ticket.

**Stop a ticket that repeats itself.** The Nth report that lands with nothing new on the thread recruits
a worker that can only report it again, so at `PI_SUPERAGENT_REPORT_CAP` (3) the ticket says so on itself
and stops recruiting. The signature is the quiet thread, not the sentence: #255 wrote “Nothing to merge:
this pull request landed…”, then “The mandate is already satisfied…”, then “Close this ticket: its pull
request merged…”, and #227 wrote “eighty-sixth identical dispatch”, “Still waiting on one click”,
“Resumed run: state is unchanged” — a fingerprint over the wording matches none of it, and their states
flipped between `ready` and `blocked`. So the streak is the same report state with no new inbound speech
between the reports, where the router's own receipt and a re-grant are not speech. A person's
comment, or a report that changed state, restarts the count. The journal is the router's, not the
aggregate's: an Assignment keeps its last report, so the 93 receipts of one worker session are one
report in the ticket.

**A 404 from a repository you cannot see is not a vanished pull request.** GitHub answers 404,
not 403, for a private repository a token cannot read, and the pull-request reader returned
`undefined` for every 404. A follow whose read returns `undefined` is finished: the engine ends
the ticket and the router posts "closed without merging, so this ticket ends". Measured
2026-11-09, the router's account cannot read the private repository its own code lives in, so it
told the board twice in one day that an open, ready, mergeable pull request had closed without
merging, and ended the ticket that was fixing the board. The reader now asks the repository
(once, cached): visible means the pull request is absent and the wait ends, invisible means the
read is unreadable, the follow stays open, and the failure is said once per thread with the
matching `pull.read_readable` when it recovers. Absent and unreadable are different answers; only
the first one ends a wait.

**Park a thread the account cannot read, durably.** Unreadable was said once per thread, and a thread
that stays unreadable was read again, and complained about again, at every router start: measured
2026-11-19 → 11-21, 92 `pull.read_failed` lines in 24 h out of 7 follows in four repositories the bot
cannot see — `kmatzen/pi-superagent`, `kmatzen/task-board`, `kmatzen/widget`,
`a-learning-space/superagent` — which is 7 threads × 25 starts, because the failure streak and its
30-minute backoff lived in memory and every start reset both to zero. GitHub's 404 for a repository
the token cannot see is a fact about the repository, so the streak is a fact that must outlive the
process: four consecutive failures now park the thread in the position store, one
`pull.thread_unreadable` line names it, and after that the follower reads it once per `cooldownMs`
and says nothing, because the answer is the same on every probe. A read that works deletes the record
and logs `pull.read_readable`, so access granted mid-day is back within one probe. The watched
repository is never parked: its threads are read by the source poll, which is a read the router pays
for anyway.

**Repair a close a failed read wrote down.** The fix above stops the next false close; it does not undo
the ones already in the database, and a recorded close is permanent by design — a closed follow is not
read again, so nothing is there to notice the truth. Measured 2026-11-09 on the live board: 21 **live**
tickets hold a closed follow on a pull request that is open, with no open follow left, which means they
are followed by nothing, can be ended by nothing, and never read a review on the pull request they are
waiting for; 39 ended tickets took that same false close as their terminal end, and their pull requests
are still open. So the follower re-checks a recorded close once per start (`pull.reopened` in the log,
once per thread, no API call where the watched repository’s open-thread list already answers) and
re-binds the thread on the tickets that are **live**, which clears the recorded close and gives the wait
back. Tickets that already ended are left ended: reopening 39 of them in one start recruits 39 sessions
unasked, and an end a person should undo is the operator’s door, not the router’s. The repair is silent,
because the router writing on a thread is what recruits a session — the same reason its receipt is not
inbound speech.

**Say a report nobody received.** A worker's report travels: the pane appends it to
`reports.jsonl`, the router reads the file and files it on the ticket. When the ticket has no
live worker by then — it ended on the worker's own report, and a queued copy of its mandate
started a second run in the same tab — the router drops the report, the report tool has already
answered `reported`, and the file's cursor has moved past the line, so nothing retries it.
Measured 2026-11-09 on #255: the report at 08:59:23Z ended the run, a queued copy of the same
mandate woke the same tab at ~09:01Z, its `ticket_report` answered `reported`, and the issue's
comment count never moved. Every later run of that ticket read the last receipt as proof the
previous one had spoken. The drop is now said in the engine log (`worker.report_dropped`) and
answered to the worker as `not recorded`, because a report nobody received is indistinguishable
from a worker that went silent, and an operator who cannot tell the two keeps spending sessions
on the same proof.

**Save later read positions after delivery.** A poll stages its read position for the next poll to
commit. If the router crashes after reading a comment but before the engine receives it, the old
position lets the router read it again. Stable trigger IDs make that replay safe. The initial
baseline commits immediately because it represents history already present at setup. TLC found
the comment-loss case in the original implementation. The regression test reproduces that event
order. See `Intake.tla` C3 and C6.

## Deciding what deserves a ticket

**Apply policy in code.** The router checks the author against current bot patterns even when a
stored trigger identifies the author as human. An older trigger once caused an agent’s request
for test approval to become a ticket to run the test. After the judge answers, the router also
checks whether an open ticket already owns the thread. The judge once accepted a duplicate despite
having the existing ticket in its prompt.

**Give the judge one request at a time.** Judging in the operator’s pane tied it up for an entire
model turn. Sending 41 candidates into one active turn produced answers out of order, and some
candidates expired before the judge got to them. The assessor now reuses one headless pi session
without extensions, skills or context files. It opens the session once because startup took 20 to
45 seconds and concurrent requests used to start separate judges.

## Running a worker

A worker can write “done” in its terminal while the person who opened the issue is still waiting
on GitHub. To finish a run, it calls `ticket_report` with an outcome. A *ready* report can carry
the link to a PR. A *blocked* report carries the question the requester needs to answer. The other
outcomes are *failed* and *cancelled*. Only the engine writes the result to the ticket.
See `Ticket.tla` I2.

The summary is posted for the person who asked. The worker brief and report tool share writing
guidance and examples: name the result, connect it to its consequence, and make any real request
specific enough to answer. Approval stays pending until it is given; an ordinary answer does not
need an invented approval request.

Two gates read the summary before it reaches the ticket. The deterministic shape check in
`voice.ts` enforces the short lead, the word cap before `Details (skippable):` and the bullet
limits; the brief, the refusal text and the tool description all interpolate the same rule text,
so no number drifts (agent-inbox#2134). `ticket_report` refuses the first two failing calls with
the checker's reasons, then posts the third with the hints appended, so the gate teaches without
holding a ticket open forever on shape. The report judge reads the issue page and checks whether
the person can understand the result and act. It can ask for consequential missing context, but
does not judge tone, formatting, identifiers, or length. The acknowledgement path still catches
unstructured Markdown walls. The fallback names the task and explains how to follow up.

Long logs and working instructions go in `notes`. The router puts each ticket's latest notes in
the next worker's brief, never on the issue. Decision links and evidence needed to understand the
result belong in the public explanation, not hidden in that private handoff.

If a run ends without a report, the router posts a failure on the thread. Launch errors and crashes
also get a reply there, so the person who asked knows what happened. The outbox recognizes repeat
failures. One broken setup command deserves one notice, even if the router tries it on every poll.
A quiet worker is a different case. After 15 minutes of silence it appears on the panel, where the
operator can see whether it needs help or is simply waiting for a build.

**Keep tool use within the assignment.** Worker tool hooks check file edits and writes against the
ticket workspace, block configured commands and disable delegation by default. The prepare hook
also gets a PATH with shims for blocked commands. Operators can use these controls to restrict
personal tools such as `gh`. Fan-out on the shared box is code, not ask: the guard refuses an
unbounded parallel build (`make -j`, `-j$(nproc)`, `pytest -n auto`, `xargs -P0`) and a numeric
fan-out past the worker's CPU share, naming the allowed count (agent-inbox#2133). Clean-up of
processes is code, not ask: `ticket_report` refuses a `ready`
report while a process the run started is alive past a two-minute grace window, naming its pid and
command, so the worker stops it and re-reports, or reports `waiting` with `wakeInMinutes` when that
process is the work still running (agent-inbox#2037, after one `ssh` held a pod 3 h 32 m past a
`ready` report).

**Replace a crashed worker once.** The engine records the failed attempt, frees its slot and
requeues unread comments. The replacement gets the original workspace and a brief explaining the
crash. A second crash on the same ticket requires attention. The limit applies per router process
and prevents a persistent fault from spawning a new tab every few seconds.

**Count active work against the cap.** A parked worker retains its session for follow-ups and frees
a slot for queued work. A reply can briefly take the active count above the cap. Counting every
open session used to leave a queue of 22 tickets waiting while an idle worker occupied one of four
slots.

**Check the tab before closing it.** A finished worker gets ten minutes for follow-ups. The router
closes its tab once pi is idle and checks again every ten minutes while it is busy. Startup cleanup
handles tabs with no owning record or whose agent herdr no longer knows. Since herdr has no guarded
close operation, the liveness check matters whenever someone could still be working in a tab.
See `Workers.tla` W2, W4 and W5.

## Ending a ticket

**Respect an explicit stop.** Once a person stops a ticket, later messages, wake-ups and retries
cannot resume it. Asking again creates a new ticket with its own history. See `Ticket.tla` I1.

**Follow the GitHub conversation.** When an issue disappears from the open set, the router can
observe the closure even if it cannot distinguish deletion, manual closure and closure by merge.
It stops the ticket and queues a notice. For a ticket awaiting its own PR, the PR’s merge or close
determines the outcome. Reopening an issue lets its author ask again.

**A conversation in another repository is a pull request, and its close ends the ticket too.** The
source polls the watched repository only, so a ticket opened by a comment on `owner/repo#7` elsewhere
never saw that thread close: measured 2026-11-23, fourteen open tickets sat on threads closed days
earlier, five of them still asking a person for a decision nobody could make on a closed thread
(inbox#936). The router binds such a thread to its ticket, so the two-minute pull read ends it
as merged or closed the way the ticket's own PRs do. GitHub is asked first, because `#7` names an
issue as easily as a pull request, and a ticket bound to an issue would end on the merge of the pull
request sharing its number. A question the worker asked and nobody answered rides along in the
closing note, because the ticket's end clears it.

**A question the closes made moot ends the ticket on a later pass.** A close recorded while the ticket's
work was busy ends nothing at that moment, and a blocked report never re-reads a close it already has,
so an ask can outlive the work it asked about: measured 2026-11-24, inbox#855 asked "keep this
watch running?" over four pull requests that had all merged. A pass ends such a ticket when every
thread it is done with has closed and no worker runs, with the closes' own outcome, and the closing
note quotes the question the end makes moot (see `Tickets.closeAnsweredAsks`). A worker on the ticket
decides it, so the pass leaves it alone.

**Every end closes the issue, and a promised check survives a merge.** A ticket resumed on a reopened
issue can end again, and each end posts its own note and closes the issue again; both were once per
ticket, so on 2026-11-13 #387's second end left it open in silence. A merge that ends a ticket whose
worker asked to be called back to check on something still running does not cancel the call: the
note says the check still happens, the issue stays open, and the check's report ends the ticket. Only
a stop by a person or the router cancels it.

**Bind the PR before processing a ready report.** A worker that changes a repository opens a PR and
includes its URL in its report. A number such as `#5` could also name an issue. Binding the URL
first lets the engine hold the ticket open for review. Merging or closing the PR ends the ticket,
and the issue receives the outcome. An investigation or deployment can finish with a ready report
alone. The worker knows which repository it changed, even when the request originated elsewhere.

The router calls the vendored engine’s `bindThread` and `threadClosed` transitions. It gets review
activity on the watched repository during the regular poll. For a PR elsewhere it polls every two
minutes, using three API calls per check.

**Route review feedback to the worker.** A submitted review on a bound PR goes to its ticket.
A review on an unrelated PR can reach the judge as a new request. GitHub accepts replies in the
PR conversation through its issue number. Opening a PR alone produces no request, so a worker can
deliver a change without triggering another worker to review it.

**Re-read before waking a settled ticket.** A receipt is a comment, and a comment moves the
issue’s `updated_at`, which is the fact an intake label turns into a fresh request. The router that
posted the receipt therefore asks for the ticket again, and the woken worker starts by checking what
the router could have checked for it. Measured 2026-11-09: one ticket ran seven workers in 15 hours,
another thirteen, each on a PR open, unreviewed, at the same head, with no answer on the ask. So
before a ticket whose last report is *ready* or *blocked* on a PR it opened gets a session,
`freshness.ts` reads that PR (state, head, comment count, last touch) and the last person who
answered the ask. Unchanged means no dispatch: the inputs stay queued, so the first real move starts
the worker on the next pass. Two rules keep this from becoming silence. A read that fails is a
dispatch, said once per ticket, never a withheld run. And `redispatchHours` (24) passes, the ticket
gets a worker on the unchanged state, so a fingerprint that stops moving cannot mute a ticket for
good. The router’s own receipts, bot comments and the ask’s `updated_at` are not answers: only a
person’s comment, a new head, a new comment, a submitted review, or the PR closing counts. The
baseline is written by the settled report itself, at the moment it lands, so the **first** dispatch
that repeats a receipt is the withheld one — #213’s three sessions in 25 minutes began as run 2, and
a gate that has to spend one session to learn the state the worker just reported saves the second.
A pass that lands in the same tick as the report waits for that read instead of racing it.

**Three locks on one loop, at three boundaries.** The same ticket recruited thirteen sessions, so
the same fact is now checked three times, at the three places a session can start. *Intake* journals
the label grant it takes, so a receipt can no longer ask for the ticket again — and it **fails open
on purpose** (`intake.label_actor_unavailable`, `_unreadable`, `_unknown` all fire intake), because
losing the door a person uses to ask costs more than a loop. *Dispatch* is this gate: two reads on
the pull request and the ask, and no session for a state the last receipt already told. *Report* is
the repeat cap (`PI_SUPERAGENT_REPORT_CAP`), which stops a ticket that keeps reporting the same
conclusion while its pull request does move — CI churn, #205’s 48 reports in 2h13m, which the gate
correctly lets through because a moving pull request is a move. A ticket that survives all three has
been asked for by a person, and is worth the session it costs.

**A wake the router was told about is not a repeat.** The gate reads a pull request and an ask; it
cannot read that CI finished, or that a worker asked to be called back in thirty minutes. Those two
lanes are the router’s own news, and on the live box they are most of the traffic: measured
2026-11-28 to 11-30, 299 launches, of which 137 were a worker’s own appointment and 45 the checks
event. So a lane that recruits a worker on news the gate cannot read dispatches through
`FreshnessGate.gate(ticket, recruit)`, which clears the ticket’s baseline and then recruits, in that
order, in one call — and the appointment gets its worker on the pass it is due. The clear is not a
step a lane can forget: `disturb` is private, so the wrapper is the only door to it, and the suite
scans `extension.ts` for a wake dispatch outside a `gate(…)` call. Without that order the gate mutes
the lane it was written beside — the regression `a settled ticket costs reads, not sessions: its own
wake-up still reaches it` pins.

## Operating the router

**Keep ticket state in one store.** One router owns the synchronous SQLite store in its state
directory. All writes from an engine command commit together. Recovery reopens the same directory.
The router role is tied to the appointed process because pi also loads the extension in worker
and judge sessions. Previously those sessions could each start a router.

**Report health through exit codes.** A scheduled check can act on `superagent status`, and each
code names its remedy: 0 means healthy or intentionally stopped, do nothing. Code 1 indicates a
router failure that a restart may fix, so the check starts it. Code 2 means the router is up and
not beating, its tick loop stalled, so the check restarts it: only `start` refuses a running
router, so a stall with `start` as its only remedy is a loud no-op every five minutes. Code 3
identifies a setup problem, and code 4 directs the operator to a failing component, including a
GitHub source that failed three polls in a row; a restart fixes neither, so the check reports and
does not restart. `superagent remedy` is that mapping as a command, and it honours the stop marker
without being told to, so a deliberate stop stays deliberate.

**Restart the beat, not the parts.** Letting a scheduled job restart the router is a policy call, so it is
narrow: the job restarts only the fault a restart cures, a tick loop wedged inside a pass, and never a part
that reports an error, because restarting a router does not bring a GitHub source back. A restart ends one
per `PI_SUPERAGENT_RESTART_COOLDOWN_MIN` (30) for the same reason: a fault a restart cannot fix would
otherwise restart the router every five minutes forever. It is a survivable act, which is what makes it
allowed at all: the workers are their own herdr sessions, and the new router adopts them on its first pass.
A healthy beat deletes the cooldown stamp (2026-11-11): the cap protected the router from a restart loop, not
the fleet from a second death, and an outage that began in the boot right after a watchdog restart stayed
unhealable for 25 minutes.

**Judge retained workspaces by bytes, not by count (2026-11-11).** Keeping the newest 20 settled checkouts was
meant to bound the disk; the kept set measured 58 GB because one build tree is 15 GB. `PI_SUPERAGENT_WORK_BUDGET_GB`
caps the work root, and settled checkouts over it go oldest-first — the same two safety rules as the count sweep:
never unpushed work, never an open ticket.

**Sweep under disk pressure, open tickets included (2026-11-17).** Both sweeps above touch settled tickets only,
and they ran once, at startup. Lookbook reached 377 MB free with 42 of its 49 workspaces on OPEN tickets; the
full disk left a 0-byte worker cursor, every restart crashed reading it, and the fleet stayed dead for 8 hours.
The router now reads free space on every tick and, below `PI_SUPERAGENT_MIN_FREE_GB` (20), drops the *checkout*
of an open ticket no worker is sitting in, oldest first, at most every 15 minutes. That is the code, not the
work: GitHub holds the branch, the next launch re-clones, and the ticket directory — reports, notes, inbox — is
what a reopened issue and a woken worker come back to, so it stays. Commits on no remote, uncommitted edits to
tracked files, a stash, a new file git does not ignore (an agent's uncommitted script or note) and a live
worker's checkout are never touched. Ignored files (the .venv, build output, downloaded models) do not count as
work: they are most of a 2 GB ML workspace, and they are rebuilt, not recovered. `worktree.pressure_sweep` reports what went, by how much, and the free space left after.

**Under pressure, clear the shared caches first, and stop launching (2026-11-18).** The pass above was written
and never deployed, and it would not have saved the box: it refilled to 0 bytes ten hours after a cleanup, and
32 of the 47 GB was the uv package cache in the operator's HOME, which every worker shares and no sweep read.
Below the floor the router now runs `uv cache clean` and `npm cache clean --force` before touching any checkout:
the tools wait for an install in flight instead of cutting it, and a venv keeps every file it hard-linked out of
the cache, so the only cost is a re-download. A cache under 2 GB stays: the uv cache is also what lets a new venv
hard-link instead of copy, and wiping it every window while the box sat under the floor re-downloaded torch for
each new venv and could grow the disk it was meant to free. Below half the floor the executor starts no new worker: a launch is
a clone plus an install, and 68 were queued when the disk hit 0. Running workers are never stopped for disk; the
pause lifts on the first tick above half the floor (`disk.launches_paused` / `disk.launches_resumed`). The brief
also tells workers what never belongs on the box: model weights, datasets, checkpoints, and output left in /tmp.

**A checkout is wherever git says it is (2026-11-18).** The sweeps looked for a checkout at the ticket directory or at
`repo/` inside it; most tickets on the box clone into a directory named for the repository (`widget/`,
`repos/widget/`, `worktrees/widget/<branch>/`). The pressure pass therefore skipped them, and the settled pass, since
0.2.0, counted them as bare workspaces and deleted them without asking git about unpushed work. Every pass now finds
each checkout three levels down (real directories only, never through a symlink) and keeps the whole workspace when
any one of them holds work, including a worktree whose other half lives in another workspace, since deleting either
side breaks the other. A clone and its worktrees inside one workspace go together: 39 of the checkouts the sweep
kept on 2026-11-18 were a worker's own `worktrees/<repo>/<branch>`. A workspace kept for its work under pressure still loses its `.venv` directories: an environment is rebuilt
from the lock file, and one was 7.6 GB. Under the floor, settled tickets inside the keep count are candidates too.

**Pushed means GitHub has it, not that a remote-tracking ref says so (2026-11-18).** Workers push to a token URL,
which moves no `refs/remotes/*`, so `rev-list HEAD --not --remotes` called their pushed branches unsaved: 7 of 9
sampled "unpushed" workspaces were on GitHub, and the sweeps kept 29 of them forever. Before keeping a checkout for
commits on no remote, every pass now asks GitHub, as the account workers push with, to compare HEAD with the
branch of the same name; `identical` or `ahead` is pushed. No branch, no GitHub remote, a 404 or any other error
keeps the checkout. Uncommitted edits, a stash, new files and a second worktree still keep it either way.

**Never delete a clone another workspace borrows from (2026-11-18).** Two clones on the box read `bad object HEAD`:
each had been made with `clone --reference` against another ticket's clone (`objects/info/alternates`), and a sweep
had deleted that source. Every pass now reads the alternates of every checkout first and keeps any workspace another
workspace borrows objects from (`lent` in the sweep's log line), comparing real paths, since git records them that way.

**Still short of the floor, a parked worker's venv goes (2026-11-18).** After every idle workspace was swept the box
held 12 GB free against 10 GB write bursts, and parked workers' environments held 14.9 GB of unique blocks, 12.4 GB
in one widget venv. Under the floor the pass now also drops the `.venv` of a ticket whose worker is live but not
working (busy in the executor, or `working` in herdr, protects it, between tool calls included) and in which no
process runs: `ticketsInUse` reads each process's cwd and command line from /proc, ignoring the waiting agent, its
shells and its own MCP servers (non-shell children of pi). The agent keeps its code, notes and inbox; `uv run` rebuilds the environment on its next command.

**A worker's scratch lives in its workspace, not /tmp (2026-11-18).** /tmp on the fleet box is a 512 MB tmpfs, and
10,740 worker leftovers (export tarballs, scratch clones, test directories) filled it while the big disk had 17 GB
free, so every write to /tmp failed. Each worker now starts with `TMPDIR=<workspace>/.tmp`: on the big disk, ignored
by git through its own `*` .gitignore, and removed by the pressure pass once no worker holds the ticket. For tools
that hard-code /tmp, a nearly full /tmp (under 10% free) loses this user's entries untouched for six hours, at most
every 15 minutes (`tmp.pressure_sweep`). "Live" for every disk pass now also means any worker record that has not
ended, tracked by this router or not, so a tab the router lost is never swept out from under its agent.

**A merged pull request is the authority on where the work is (2026-11-28).** The sweeps above kept 69 of 87 ticket
directories and removed 0, on a box at 18 GB free against a 22 GB floor. 24 of the kept directories, 4 GB, belonged to
tickets that had **ended with their pull request merged**: a squash-merge rewrites the branch's commits into a SHA no
local branch carries and GitHub deletes the branch on merge, so `rev-list HEAD --not --remotes` counts that work as
unsaved and the compare call above answers 404 for a branch GitHub no longer has. Both are correct about the branch
and wrong about the work. The sweep is now told, per ticket, that its pull request merged (`worktree.merged` in the
log line names what went on that word), and that releases the unpushed-commits veto only: uncommitted edits, a stash
and a worktree whose other half lives outside the workspace are facts GitHub's merge says nothing about, and they
still keep the directory. A closed unmerged pull request gets no such credit — its commits are on no remote, and the
guard keeps them, which is the rule the ticket asked for read literally.

**Cap one ticket's scratch, and take it before the floor (2026-11-28).** Scratch moved into the workspace and became
uncapped: one live ticket's `.tmp` held 17 GB, three quarters of the box's whole free-space floor, in model output
its agent wrote to `$TMPDIR`. The pressure pass took a `.tmp` only under the floor, so 17 GB of dead bytes sat there
while the box had 25 GB free and no reason to panic. `PI_SUPERAGENT_SCRATCH_CAP_GB` (default 4) caps each ticket's
`.tmp`: it is trimmed at the next worker's launch, and every sweep caps it for every ticket with no worker on it.
A ticket with a worker session on it keeps every byte — its agent is writing there now — and is reported as
`scratchKept` so the number is never a silent omission. Oldest entries go first; the directory's `*` .gitignore stays.

**Publish free space, and say `disk.low` before the router dies (2026-11-28).** The box hit 0 bytes on 2026-11-27
and stayed down five hours. Everything the engine swept was visible in `engine.log`; the one number that predicted
it — bytes free — was in no file a person or a monitoring job reads, and the panel showed eight workers and no disk.
Free space is now `freeGb` in `health.json` (a `disk` block, so `superagent status` fails on it as a part), it is on
the panel beside the worker load, and the router emits `disk.low` at most once per `PI_SUPERAGENT_DISK_LOW_EVERY_MS`
(15 min) while the floor stays breached, with one board notice per day, deduplicated the way the judge stall is.
Under half the floor — the point where launches pause — the block reads `error`, which is the level a health check
reports without restarting a router that is beating fine.

**Name the job whose folder growth crossed the floor (2026-12-04, agent-inbox#1414).** `disk.low` names the box and
can name nobody, and the sweep's hands are tied: a running job's files are the one thing it never takes, because
deleting a workspace mid-run destroys work. So the growth that fills a box is the growth nothing speaks about. One
worker's build tree reached 13 GB inside its own workspace on a box shared by 12, free space crossed the launch
floor, and launches stopped with idle slots and a queue behind them while the only line in the log named the box.
Every running job's folder (`<work-root>/<ticket>`) is now measured every `PI_SUPERAGENT_FOLDER_WATCH_MS` (5 min — a
`du` per job, off the beat, because one cold `du` held a whole pass for 30 s on 2026-11-13), and a job is named — in
`engine.log` as `disk.folder_growth`, and as a comment on its own ticket, with the size it measured — when free space
is under the floor and the running folders grew by at least the smaller of the shortfall and the free space that
vanished beside the growth. The smaller, because each bar carries a case the other misses: the shortfall alone goes
silent about a steady filler at the moment it does the most damage, and the drop alone leaves a box that was already
under the floor unexplained. Growth is summed across jobs, because two folders that grew 6 GB each are why a box 10
GB under the floor is there. A box filled from outside the work root grows no running folder, and stays `disk.low`'s
to say: this line names a job on a ticket, so it fires on attribution or not at all. One warning per job per
`PI_SUPERAGENT_FOLDER_WARN_EVERY_MS`, and space back above the floor clears the timers, so the next crossing speaks
at once. It warns and deletes nothing: a running job's files stay the owner's call.

**Skip, never sweep, a non-directory in the work root (2026-11-11).** A stray log file there made the sweep
`readdirSync` a file; the sweep runs after every intake, its rejection was unhandled, and every tick died for
25 minutes. Files in the root are counted as strays, logged once, and left alone.

**A running assignment with no start time belongs to boot recovery (2026-11-11).** Marked running, dead before
the launch was recorded: judged by the ticket's age it passes the 15-minute stall window every tick forever —
480 warnings a day of one ticket, and a release it cannot need. The sweep skips it; recovery owns the race.

**Back up the memory, not the code (2026-11-11).** The code rebuilds from a clone in a minute; `tickets.db` —
the queue, read positions, receipts — has no other copy. The health job runs `superagent backup` daily: a
sqlite-safe copy, integrity-checked, 14 kept.

**Limit panel access to local callers.** The panel binds to loopback, validates the Host header
and requires `x-superagent-request: 1` for API calls. These checks prevent a page on another
site from reading the queue or pausing the router through DNS rebinding.

## A repository's readability expires

GitHub answers 404 for a private repository the token cannot see, the same answer it gives for a pull request that
does not exist, so the router probes the repository to tell "absent" from "unreadable": reading a 404 as absence
ended tickets that waited on live, mergeable work, in the router's own voice. The probe's answer EXPIRES, 15 minutes
by default, because the fix a blind ticket asks a human for is a grant, and an answer held for the life of the
process lands that grant at the next restart rather than when the human makes it. One probe per repository per
window bounds the cost — 41 followed pull requests measured a 12 s pass (2026-11-09), so a probe per blind read
would tax every grant that never lands.

## One closed conversation says it once

The conversations pass stops every ticket bound to a thread that closed, which is right: a re-dispatch leaves the
first row bound to the same issue, and both rows have to stop. The speech is keyed by the thread, because the thread
is the thing that closed — measured 2026-11-09, the board read "Stopped: this conversation closed on GitHub" twice
within 46 ms and a third time 30 s later, three sentences for one fact. The journal lives in kv with a 30-day window,
and the mark drops while the thread is open, because a reopen is a person changing their mind and the next close is a
new fact. The notice's outbox id carries the speaking pass, because the outbox is idempotent by id and a reopened
conversation resumes the same ticket: an id keyed by the ticket would make the second close undeliverable.

## A sweep pass that starts nobody says so (2026-11-28, agent-inbox#1084)

`sweep.emitted` was the lane's only line, so a lane that emits nothing is a lane the log cannot see: measured
2026-11-28 on the box, 0 emitted lines since boot with 43 open asks, 3 free slots and an idle judge, and the answer
(`liveTicket` 40, `ticketEnded` 3) existed only in a copy of the state DB replayed by hand against the live board.
A pass that emits nothing now logs `sweep.passed` with its `skipped` reason and `SweepResult.passed` counted per
reason, on the `tick` line's cadence — one ~120-byte line against the 1,850 `tick` lines a day that the 5 MB
rotation already carries. A count per reason, not the list the pass returns: 43 thread keys in one line are noise,
and the question a reader brings is "how many went by, and for what?".

## beads was evaluated as a task layer, and kept out (2026-12-04, #194)

The question was whether to run beads (`bd`) under the fleet, for board tickets and for this repository's own
work. The answer is no: beads hands work to agents that already exist, and the router's job is to *make* the
worker — checkout, tab, credential, slot, receipt. Its front, its merge slot and its acceptance field are the
three things worth taking, and all three landed here first (`bar.ts`, `graph.ts`/`front.ts`,
`lock.ts`/`merge-stack.ts`). Adopting its store would add a Go binary, an embedded Dolt database, and a server
daemon for concurrent writers, over a store measured today at 1.5 MB and 0.2–0.5 ms per write with eight
writers at once, and it would collapse `Trigger`/`Thread`/`Decision`/`Ticket` — four lifecycles — into one row.
The full evaluation, its cost table, and the one condition that would reopen it (a second router arbitrating
the same tickets) are in [the evaluation](evaluation-beads-task-layer.md).

## Agents speak through the router, never to each other (2026-12-23)

A fleet of workers on one repository is the shape the industry has names for — agent cards, a registry, a peer
channel (A2A, ACP, a shared blackboard) so two workers settle an interface name without a trip through the board.
The fleet refuses the peer channel, and takes the rest.

A `Ticket` is the only object that says whose turn it is, in one SQLite file the engine mutates in one
transaction; a peer channel is a second place a turn can move, and the architecture's guarantee table states
every row about the ticket. A report becomes a receipt in the thread a person reads (`receipts.ts`); a peer
message that settles a design lands in no thread, and the trail splits where the work is hardest to explain
afterwards. And brokering is the price of the replay proof: `outbox.ts` is idempotent by id, `Intake.tla` C3–C6
prove no comment is lost to a crash, and a direct channel leaves that proof about a system it no longer covers.
What the same practice contributes is on the wire, and it is in: fencing generations (`core/lock.ts`), a
versioned line checked at the boundary (`src/pi/wire.ts`), an unparseable message kept rather than dropped. The
bar for reopening the peer channel is the beads bar above: a cost measured in a ticket, not a protocol's promise.

## Maintaining the engine

The engine and its test suite match the pinned upstream revision. Local adapters live in
`src/pi/`, so an upstream fix can be imported and compared directly with its source.
[Adaptation ledger](../ADAPTATION.md)

The TLA+ models live beside the implementation. Their actions name the functions they mirror
and their headers record the assumptions. When a transition changes, update its model and run
`scripts/check-formal`. The intake model’s crash counterexample is one case where checking all
orderings within a small bound found a failure the tests had missed.
[Architecture](architecture.md) · [Formal verification](formal-verification.md)
