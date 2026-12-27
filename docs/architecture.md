# Architecture

A GitHub issue is where people talk about the work. A ticket is how pi-superagent remembers whose
turn it is. The **router** keeps the two in step. It watches the repository, asks a **judge** to
interpret new requests, and gives each accepted task to a **worker** with its own terminal and
checkout.

## Follow a comment through the system

Imagine adding “Please keep the keyboard shortcut” to an issue while a worker is editing the menu.
On its next poll, the router reads your comment through the GitHub CLI. The GitHub source turns it
into a **trigger**, a message with an ID and a thread. The engine checks who sent it, finds the
ticket that already owns the thread and queues the comment for that worker.

A new thread takes one extra step. The judge reads the request and calls `ticket_decide`. An
acceptance opens a ticket and queues an acknowledgement on GitHub. The worker later calls
`ticket_report` with its outcome. If the report links a pull request, the router records that link
before the engine processes the report. That’s how an issue can stay active through code review
even after the worker has finished its first edit.

## If the router restarts halfway through

Suppose the router reads your comment and loses power a moment later. Whether the worker received
it depends on where the router stopped. Three records let it resume the conversation.

- **The GitHub read position** records how far the router has read. A poll saves its new position
  at the start of the next poll, after the engine has received the triggers. On replay, stable IDs
  let the engine recognize a comment, issue or review it has already seen.
- **The ticket and worker records** say who has the assignment. Each engine command commits its
  changes in one SQLite transaction. Worker starts, deliveries and stops follow that commit.
  The worker’s tab and files can outlive the router, which uses a saved position to resume reading
  the worker’s events and reports.
- **The outbox** records what the router owes the GitHub thread. If a reply was pending when the
  router stopped, a retry looks for the comment on GitHub before posting it again.

## The parts

### Ticket engine

The vendored state machine lives in `src/core/`. `intake.ts` routes triggers to an existing ticket
or queues an evaluation. `evals.ts` turns an accepted evaluation into a ticket.
`assignments.ts` records reports and tracks the running assignment. `tickets.ts` handles stops,
retries and wake-ups. `replies.ts` gives each acknowledgement or reply a stable queue key.
The synchronous engine reaches storage, processes and models through the interfaces in `ports.ts`.

### Parent, child, and the ready front

A four-arm investigation and a stack of pull requests are both the same shape: several pieces of work, and an
order among them. `graph.ts` records that shape as two kinds of edge between tickets — `parent` (parent → child)
and `blocks` (blocker → blocked) — in the `edges` repository, next to tickets in the same SQLite file. A link is
not an input: stating a parentage changes no worker’s turn, so it writes no ticket row, queues no message and
starts no session. The writes refuse a self-link, a child with a parent already, and any link that would put a
ticket behind itself, because a cycle makes the answer “nothing can start” forever.

`front.ts` answers the question the board answers by opening every child issue: which of these can go now, what
blocks the rest, and how deep behind the front each one sits. It is computed, never stored, so a merge, a stop or
a retry needs no bookkeeping — an ended blocker is simply out of the way. The router reads it at
`GET /api/ready-front` and in the `tickets_ready_front` tool, and writes the graph with `ticket_link`.

### The merge floor

A stack of pull requests lands one link at a time: the second lands on what the first moved under it. So the
router gives the floor to one link and wakes its worker, in `merge-stack.ts`, on the merge it watched land. The
floor is a lease in the store (`lock.ts`), named by the stack and held by one ticket, so a second router on the
same directory sees the same turn, and a worker that dies holding it costs the stack its lease (`PI_SUPERAGENT_MERGE_FLOOR_MIN`,
45 minutes) and no more. A merge that frees two links wakes one of them; the other finds the floor taken and waits
for the next merge. Nothing merges by itself — the wake tells the link at the front that it is its turn, and the
lease is what keeps the link behind it quiet while it lands.

The ready front and the merge floor are the two ideas this repository took from beads, an external tracker it
evaluated and did not adopt; see [the evaluation](evaluation-beads-task-layer.md) for what was weighed and the
condition that reopens it.

### Router and intake

`src/pi/extension.ts` creates the store, GitHub source, judge, executor, outbox, issue closer and panel. By default
the router polls every 30 seconds and also wakes when its pi session goes idle. A pass delivers new
triggers, reconciles PRs and closed threads, evaluates requests, starts pending work, checks for quiet
workers and flushes replies. Three consecutive GitHub poll failures set an error in `health.json`.

The pass never waits for a free worker slot: the launch queue is gated on capacity, and awaiting it made the
loop enterable only when the fleet went quiet (measured 2026-11-09: 7 passes in 6.6 h against a 30 s timer,
each one then paying the full PR fan-out because the 120 s read budget had expired). It takes a bounded start
on the launches it queued instead — and gives that wait up at once when the gate is closed, because the queue
re-checks capacity on its own timer and a caller standing next to it starts nothing (measured 2026-11-09, the
day after: `drainMs=5001` on 66 of 66 passes at `running=8 cap=8`, 47% of all tick time, the capacity wait on a
shorter leash) — and the loop's own liveness is published: every pass logs `tick n=…` with
`gapMs` and per-stage times and `gh` call count, and writes `tick` into `health.json`, so a pass parked for
longer than `PI_SUPERAGENT_TICK_STALL_MS` fails `superagent status` naming its stage, and one past
`PI_SUPERAGENT_TICK_ABANDON_MS` is abandoned and replaced. Abandoning gives up the guard's place, not the pass,
so at most three passes run at once (`tick.abandon_skipped` says the loop is wedged rather than slow): a hung
`gh` child has no timeout, and a ceiling stops a permanent wedge from collecting a pass every `abandonMs`.
The pass that was given up on keeps running but stops speaking: a superseded pass writes no `tick n=` line and
no `"state": "ok"`, because its numbers describe itself and not the loop, and clearing the alarm it caused is
how a stalled loop looks healthy. `superagent status` counts a `health.json` nobody rewrote for
`PI_SUPERAGENT_HEALTH_STALE_MIN` minutes as a failing part, which is the same fault read from outside a process
too wedged to report it. A router paused on purpose keeps writing, so a pause is not a stall.
`PullFollower` bounds its own fan-out per pass
(`PI_SUPERAGENT_PULL_READS_PER_TICK`, read least-recently-read first) so a late pass defers reads instead of
spending a minute on them. A recorded close awaiting repair goes to the head of that queue: the row whose false
close is unrepaired is followed by nothing and ends by nothing, so it outranks a routine read of a busy pull request.

`source-github.ts` tracks issues, comments and submitted reviews. It recognizes the router’s own
comments by the bot login or a hidden marker. Labels play no part: an issue opened after the first
look is a request, and every open issue is standing work the router
may re-grant — an open ticket by the state of its work, an issue that never had a ticket because it is
starved, never an issue whose tickets all ended (`regrantable` in `extension.ts`), two launches per issue
per day at most. A grant is a Trigger, and a Trigger buys a judge turn, so the lane defers while the judge
has `REGRANT_JUDGE_BACKLOG` unanswered (`judgeBacklog`: queued Triggers, Evals in flight, prompts the session
never got); a deferral spends no grant, and `regrant.deferred` says it once per thread per day. The source
writes no label and reads none. `scopeOf` in `router.ts` checks each
author’s GitHub association or the configured login list before the trigger can reach a judge or
worker. `gh-api.ts` runs the CLI asynchronously, paginates issue and PR lists, and reads comments
forward from the saved position.

### Judge

`policyOf` in `router.ts` checks human authorship and bot patterns. For a request that needs a
decision, `assessor.ts` assembles the thread, messages, existing tickets and issue link.
`judge.ts` runs one candidate at a time in a headless pi session with a single tool, `ticket_decide`.
The session excludes extensions, skills and context files. The router overrides an acceptance if
an open ticket already owns the thread. Every prompt is a readiness probe for the run it is owed: a
session that accepts a prompt and starts no run is disposed, its evals go back for a retry, the
router opens a fresh session in its place and feeds it every candidate the engine still owes an
answer to — the one in flight, the queued ones, and the ones the operator's pane was handed and
never answered. The reap-and-reopen tries are counted in a window
(`PI_SUPERAGENT_JUDGE_REOPEN_WINDOW_MS`, 30 min) rather than over the process's life, so a burst of
deaths cannot spend the recovery permanently. The watchdog in `extension.ts` publishes the age of
the oldest eval awaiting an answer (`unansweredAgeSec`) beside the last decision's (`lastDecisionAgeSec`),
and an eval expiring on its own deadline no longer stamps the second of them.
`assessor.ts` holds one candidate in the session at a time and frees that slot on every path — an
answer the engine refuses included — because a held slot queues every later ask behind it forever,
and an eval whose candidate was never sent is expired as a jam by `evals.ts` after 15 minutes.

### Workers

`executor.ts` schedules an assignment and `herdr-workers.ts` starts pi in a new tab. By default the
worker gets a clone of the watched repository on its own ticket branch. Under `workers/<session>/`,
the router writes prompts to `inbox/` and the worker appends to `events.jsonl` and `reports.jsonl`.
A restarted router can adopt the tab and resume reading those files.

Every line carries a version (`wire.ts`), because a worker is a process the router does not restart: a deploy
leaves one running that writes the shape it was launched with. A report is checked at that boundary — a state
outside `ReportState`, a summary that is not a string, a version newer than the router — and refused with the
reason on the log, which is what a `String(r.state)` used to swallow. A line that is not JSON is copied to
`corrupt.jsonl` as the cursor passes it, so a worker that died mid-write leaves a trace instead of a silence.

Inside the session, `worker-role.ts` registers `ticket_report` and the tool guards in `workspace.ts`.
When the router names its state directory, the worker also gets `chain_rebase_lock`: a stacked chain
has one rebase lock, on the core’s lease table in the router’s own store, and the second worker to
ask for the chain is refused and told to leave the branch alone. A lock nobody renews for 20 minutes
is takeable, so a crashed holder cannot strand the chain. `stack.ts` is the keeper, `stack-tool.ts`
its words.
A grant also carries a fence: the generation of the lease it stands on, moved whenever the floor changes hands
(`core/lock.ts`). `action=check` asks, at the minute before the push, whether that generation is still on the
chain — the commit point a lease deadline cannot reach, because a rebase that outlived its 20 minutes ends in a
force-push, not in a release. The worker standing on a dead generation reads a refusal naming the worker that
took the chain, and a release it hands back is refused too; the holder's name cannot make either refusal, because
the worker a ticket restarts has the same name as the worker it replaced.
The worker observes the order of its own events, so it can report a run that ended without a
report. A crash frees the slot immediately. On the first crash the router starts a replacement in
the same workspace and includes the previous failure in its brief.

A parked worker keeps its context and releases its slot. A finished worker’s tab stays open for
ten minutes. If pi is still busy, the router checks again ten minutes later. At startup it also
checks for tabs with no owning record or no corresponding herdr agent.

### Pull requests and replies

`pulls.ts` binds each reported PR to its ticket with `bindThread` before the engine processes
the report. That order matters. A ready report on a ticket with an open PR leaves it awaiting review.
When the PR leaves the watched repository’s open list, the follower checks whether it merged or
closed and calls `threadClosed`. For another repository it checks every two minutes and routes
comments and reviews through the qualified thread ID, `owner/repo#N`. A close GitHub denies — the
pull request is open — is a close a failed read wrote down, so the follower re-binds it once per start
for the tickets still waiting (`pull.reopened`); tickets that already ended stay ended, for the operator
to reopen.

A merge also speaks to the stack above it. A chain’s landing order lives in a pull request’s
prose (“Stacked on #61”), so nothing told the next link that its base had landed and nothing
stopped two workers rebasing the same link at once. `stack.ts` keeps one exclusive rebase lock per
repository/branch chain on the core’s `Locks` lease (`core/lock.ts`), taken inside the store’s write
lock, and the merge of a link wakes the link above it through the same ticket wake a `waiting`
report schedules — the news lands on that ticket, not in a person’s head. A lease runs out 20
minutes after its last word, so a dead holder cannot strand a chain. A stack the ticket graph
already knows is woken by the merge floor below, and the chain wake stays quiet for it: one merge,
one wake.

`receipts.ts` formats reports, questions, crashes and launch failures for the GitHub thread.
`outbox.ts` queues messages by ID; a sent or dropped row keeps its id and status and gives up its text, because
the ledger is one blob rewritten on every send (measured 2026-11-11: 2,223 rows, 5.0 MB of words nothing reads
again). Failed posts remain pending, and a recurring launch failure
produces one notice. The source recognizes the hidden `<!-- superagent -->` marker on outgoing
comments. Sent entries expire after 30 days.

### Panel and process management

`server.ts` reads the engine store for each page or API request. It listens on `127.0.0.1:8788`
by default and logs the chosen port if it has to bind a free one. It checks the Host header against
loopback names and requires `x-superagent-request: 1` on API calls.

`scripts/superagent` configures the repository, starts or stops the router and reports health.
The macOS job in `launchd/` runs `remedy` every five minutes: it starts a router that is down, restarts one
whose tick loop has stalled (the fault `start` refuses, the router being up), and respects the operator's stop
marker and the restart cooldown.

## The state directory

The router stores its local state under `~/.pi/superagent`; set `PI_SUPERAGENT_STATE` to use a different
directory. The table is that directory's inventory, and `test/state-dir-inventory.spec.ts` fails the suite if a
path the code writes loses its row or a row outlives the code — so a backup, restore or disk plan can be
written from this table, with one warning: the two spend ledgers and the `archive/` copies are this
deployment's audit trail, and deletion is the one operation the table cannot take back.

| Path | What it holds |
| --- | --- |
| `tickets.db` | the engine's SQLite store, including read positions and the outbox |
| `config.env` | deployment settings, read by the start script |
| `engine.log` | the router's log, rotated at 5 MB |
| `health.json`, `setup.json`, `ready` | what `superagent status` reads |
| `stopped` | the operator's stop marker: the health check leaves the router stopped |
| `watchdog-restart` | when the health check last restarted the router, in epoch seconds (its cooldown; the next healthy beat deletes it) |
| `panel-token` | the panel's POST secret (`0600`), made once on the first start: localhost is not a credential, so pause/stop/retry/abandon require this bearer |
| `panel.pid`, `panel.port` | the pid and port of the live panel, written on bind: `start` proves a port owner is ours before it kills it, and a caller with the pid and token is useless without the door |
| `panel-error.txt` | the panel's last bind error, timestamped — read it when the panel serves nothing |
| `session-id` | the pi session uuid the router's herdr agent resumes, made once: it is what a restart continues, not a fresh boot |
| `router.herdr` | the herdr pane/tab/workspace the router lives in, written on start and deleted on stop |
| `signal-guard.json` | the receipt of what processes a worker started, so a signal can target only its own (agent-inbox#1676) |
| `paid-ledger.jsonl` | Lane A's append-only spend ledger — every grant, token, charge and refusal: the record of what was spent |
| `paid-delegations.jsonl` | Lane B's ledger — what a label authorised a delegation to spend (agent-inbox#1566) |
| `patches/` | per-ticket patch archives, kept for a ticket whose branch the router could not push |
| `bin/` | the `pi` shim that enforces worker limits, first on a limited worker's PATH |
| `worker-homes/` | the per-worker `$HOME` directories: each holds the `~/.git-credentials` copy its worker was given — the inventory of who held the token (agent-inbox#2116) |
| `revoked-credentials` | the fingerprints of revoked git credentials: the startup sweep deletes a credential-bearing worker home only after its fingerprint is recorded here |
| `archive/tickets-<YYYYMMDD>.db` | daily `superagent backup` copy of `tickets.db`, integrity-checked, last 14 kept |
| `workers/<session>/` | one directory per worker: its record, inbox, events and reports |
| `workers/<session>/corrupt.jsonl` | a line the router could not parse, with its reason, kept as the cursor passes it |
| `workers/<session>/cursor.json` | the router's read position in that worker's events and reports; unreadable, it rebuilds from the files' sizes |
| `work/<ticket>/` | one workspace per ticket |
| `worker-bin/` | shims that refuse blocked commands, first on the PATH of each workspace's setup script |

To start over, stop the router and delete the directory. Delete it wholesale and the two spend ledgers, the
`archive/` copies and every worker workspace go with it — so copy out `config.env`, `tickets.db`,
`paid-ledger.jsonl` and `paid-delegations.jsonl` (and `archive/`, if you take backups) before the delete,
and keep them as long as you keep the money the router spent. On the next start, the first poll records
existing open issues as history.

## Where each guarantee lives

| Guarantee | Enforced by | Proved in |
| --- | --- | --- |
| One ticket per thread | intake routing in the engine; the router overrules a second accept | `Ticket.tla` I4 |
| A ticket completes only on a *ready* report | `core/assignments.ts` | `Ticket.tla` I2 |
| A person's stop is final (the conversation stop — GitHub closing the thread — is the door its stop notice promises) | `mandateWithdrawn` in `core/model.ts`, read by intake, `wake` and `attachable` | `Ticket.tla` I1 |
| One running assignment per ticket | the executor's launch guard | `Ticket.tla` I3 |
| Each acknowledgement queued and sent once | outbox keys in `core/replies.ts` | `Ticket.tla` I5, I6 |
| The initial poll treats existing open issues as history | the seed rule | `Intake.tla` C1 |
| One request per open interval of an issue | the seen set | `Intake.tla` C2 |
| No comment lost to a crash | deferred read positions | `Intake.tla` C3, C6 |
| No trigger accepted twice | content-derived ids | `Intake.tla` C4 |
| A bot never passes for a person | bot patterns and the policy gate | `Intake.tla` C5 |
| Only authors admitted by the source scope reach the judge or a worker | the source scope, `scopeOf` | tests only |
| No label gates a launch, and every open issue in scope gets an answer | the revision event, the counted skip reasons, `TRIAGE_SOURCE_STAFF_BOUND` | `Triage.tla` T1, T2, T5 (planned, design-triage-not-labels.md) |
| A ticket with a pull request ends with it, as merged or closed | binding before the report, `threadClosed` | tests only |
| A lock nobody renews for 20 minutes is takeable, and the worker whose lease died mid-rebase learns it before the push | the fence on the lease (`core/lock.ts`), `RebaseLocks.check`, `chain_rebase_lock action=check` | tests only |
| A report reaches the engine only if the engine can act on it, and a line the router cannot parse leaves a trace | `parseReport`, `deadLetter` (`src/pi/wire.ts`) | tests only |
| A live agent's tab is never swept | the liveness check in `closeStaleTabs` | `Workers.tla` W2, W4 |
| Dead workers' tabs do not pile up | the sweep and the linger close | `Workers.tla` W5 |
| A judge that stops answering is noticed, reaped, replaced, and fed what it owes | the per-prompt run probe, the stall on `unansweredAgeSec`, and the reopen budget in `PI_SUPERAGENT_JUDGE_REOPEN_WINDOW_MS` | tests only |
| An `engine` tab with no pi behind it does not survive a start | `closeDeadEngineTabs`, `reap_engine_tabs` | tests only |

## Related designs

- [Ask and Delivery: one object each, two lifecycles](design-ask-vs-delivery.md) — superseded by the asks-system removal (PR #84); kept as the record of the failure class. Why the
  guarantee above, "a ticket with a pull request ends with it", costs seven rules, and the split that makes
  it one.
- [Triage, not labels: every issue revision gets an answer](design-triage-not-labels.md) — accepted. Why
  no label gates a launch, how an issue's own edit becomes an event, what answers the 8-of-10 open issues a
  gate made invisible, and the S1′ the operator bought with S1.
- [Intake authorization: who may start a worker](design-intake-grant.md) — superseded by the design above;
  kept for `formal/IntakeGrant.tla`, its five configurations, and the price each one pays.
- [Thread lifecycle and mandate lifecycle: the door is an exception](design-thread-and-mandate-lifecycles.md) — design debt, not a plan. Why the guarantee above,
  "a person's stop is final", is derived from one `kind !== 'conversation'` test at five sites, and the signal
  that says to split the two lifecycles for real.
