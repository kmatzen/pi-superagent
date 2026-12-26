# Keeping the fleet running: liveness that does not depend on the worker
> **Amendment, 2026-11-10: labels are obsolete.** The operator retired the queue marker the day it was found
> that 17 of 20 open asks carried no label and the fleet was forbidden to touch them: "unlabelled issues should
> absolutely be processed." Where a line below says *labelled asks*, read **open issues**: every one is work,
> whoever opened it (the separate ask system, and the title verbs that kept its issues out, went on 2026-11-11). What keeps a
> finished issue from churning is not a label: it is `standingAskEntitled` (an ended assignment whose worker
> released, no live worker, no report awaiting a human, no delivered pull request still open) and `REGRANT_CAP`
> of two launches per issue per day — a setting since 2026-11-23 (`PI_SUPERAGENT_REGRANT_CAP`), because two was
> the lane's width: eight threads sat at 2 of 2 each while the oldest starved ask waited 65.6 h, with the
> worker cap unmet. Lines below keep their original wording where they record a measurement.
>
> **Amendment, 2026-11-12: orphans come back by themselves.** Four tickets lost their workers to router restarts
> while each had a draft pull request open, and the rule above then read "no open pull request" for every report,
> so none was re-granted: six hours with no worker and no notice. An open pull request now parks a ticket only when
> its worker reported it `ready`. A restart relaunches on a fresh assignment (`retryTicket`) instead of the dead
> one, whose start time made the queued relaunch look stale; a launch re-checks its assignment when its slot frees;
> each grant carries its own name, because the engine keeps trigger ids forever; and an issue whose request is
> still with the judge is not granted. `formal/Ticket.tla` R7 is the claim: an orphan eventually has a worker.
>
> **Amendment, 2026-12-04: the lane defers behind the judge it feeds.** A grant is a Trigger, and a Trigger buys a
> judge turn; the lane was the only writer on that queue that never read it. Measured over six hours of one router:
> 89 grants issued while the judge session was reaped 3 times, one re-open costing 323 s and an answered turn
> 27-56 s. `judgeBacklog` (queued Triggers, Evals in flight, prompts the session never got) at 4 —
> `PI_SUPERAGENT_REGRANT_JUDGE_BACKLOG` — defers the pass, spends no grant, and logs `regrant.deferred` once per
> thread per day, so R7's "eventually" now carries one more condition: the judge's queue drains. That is the bound
> the ready sweep's `eval-busy` rule already relied on, and the judge watchdog's reap-and-reopen is what keeps it
> honest.

Status: L2 shipped (2026-11-10); L1, L3, L4 proposed. Owner: the router's operator. Affects `src/pi` (executor,
extension), the panel's load line, `formal/`, and one scheduled audit. No `src/core` change is required for the
first increment.

Measured on 2026-11-10, at 04:10Z, with the router healthy: `tick n=199 running=8 parked=4 cap=8 open=23`,
ticks ~1.2 s, 110 workers released in the previous 24 h (41 `ready`, 55 `blocked`, 14 `quiet`), 10 of the 18
newest followed pull requests merged, and all eight board issues the router had ended by asking a person were
closed. The ask/delivery split and the closure ask work in production.

Four of eight worker sessions were alive and doing nothing, 5 to 11 hours each, and four board issues labelled
for the agent had no live ticket, the oldest starved 45 hours. Those two facts are related, but not the way the
first version of this document said. See *Correction* below.

| ticket | pane state | silent | what it last said |
| --- | --- | --- | --- |
| #194 | idle | 10.7 h | "Reported. Nothing new came in, so I changed nothing" — finished, pull request ready |
| #335 | idle | 7.6 h | "Built it — seed control shipped, ready at pull request 316" — finished, pull request ready |
| #347 | done | 5.6 h | "Now writing the artifact. First the machine-readable registry:" — turn ended mid-work |
| #349 | done | 5.2 h | mid-diagnosis, last words about a provider stream contract error — the turn died |

The router published `running=8 cap=8` the whole time. Every one of those slots was a lie, and the cost landed
where the operator cannot see it: four board issues labelled for the agent had no live ticket, the oldest
starved 45 hours.

## Root cause, in one sentence

**A crash is recorded as a failure even when the worker's own last word was `ready`, so the router relaunches
work that is already shipped** — and the report the worker made, the only record of what it finished, is what
gets overwritten.

The code already knew the shape of the hole. `src/pi/extension.ts:303` excludes `ready` from the
release-when-a-human-is-the-only-blocker rule with the comment: *"that report ends the ticket, and ending it
needs the worker's own turn-end bookkeeping (measured: releasing on ready left the ticket unended)"*. So the
cooperative path is load-bearing by design, and the cases above are the workers that never reach it.

## Correction (2026-11-10, same day, after shipping the guard below)

The first version of this document claimed the four idle sessions held four of eight worker **slots**, and that
this starved the queue. That was wrong, and the code says so: the launch gate is `gateClosed = running >=
capacity` (src/pi/executor.ts:343) and `get running()` counts workers **on a turn** (src/pi/executor.ts:118),
while `parked` counts the alive-and-settled rest. The tick at 04:10Z read `running=8 parked=4 cap=8`: the four
idle sessions were the parked four, they were visible all along, and they took no slots.

What the four cost is real but smaller: a live session, a herdr tab, and a panel entry per ticket that will never
speak again, with no signal that distinguishes "waiting for a person" from "dead". What starved the queue is a
different problem, and the doc now names it: **cap 8 against turns that run for hours, with no aging and no
fairness among labelled asks**. Four busy workers on long builds is enough; at 04:25Z the freed slots went to
relaunches (D2), and the queue sat, which is what the guard fixes. `executor.quiet()` (src/pi/executor.ts:302) is the only silence detector, and it *reports once per silent
stretch* — it never frees the slot it reports.

Three defects follow from the same root, and each one was measured on 2026-11-10:

- **D1 — parked workers are never reaped.** A settled worker keeps its session, tab, and live entry forever
  (measured: 4 parked, 5.2 to 10.7 h). It costs no slot, so it does not starve the queue; it costs tabs, memory,
  and an honest panel. `executor.quiet()` (src/pi/executor.ts:302) is the only silence detector, and it
  *reports once per silent stretch*.
- **D2 — relaunch has no memory of the report.** `src/pi/extension.ts:310` relaunches on any `origin ===
  'crash'` with no look at the last report's state. After the operator freed the four slots by closing the
  panes (04:25:32Z), the engine relaunched all four tickets, including the two whose workers had reported the
  work shipped with a pull request open for review. Freed capacity went to work that was already done.
- **D3 — starvation is invisible, and unaged.** The tick publishes `running`, `parked` and `cap`, never the
  depth of labelled work waiting for a slot, and the launch order has no aging. A 45-hour wait reads as
  `running=8 cap=8`.

## Design

Four mechanisms, each one testable on its own, in the order that pays.

### L1 — liveness from an outside signal

> Status 2026-11-10: the guard (L2) shipped the same day; L1 is not yet built, and its value is now re-ranked —
> it reaps parked sessions and labels them honestly, it does not recover capacity.

The executor gains a second source of truth for "is this worker working": the pane it runs in. The host already
answers it — the agent table reports `working`, `idle`, `done`, `blocked` per pane, with the pane's cwd, which
is the worker's workspace.

```
verdict(worker) =
  'working'   if pane is working
  'awaiting'  if pane is blocked            // a person is the only blocker: park, do not reap
  'lost'      if pane is idle|done and no report arrived and quietSeconds > LOST_MINUTES
  'running'   otherwise (starting, between reports)
```

`lost` is terminal and the router acts on it: release the slot, stop the ticket with a new stop kind
`liveness`, and re-offer the work under L4. Default `LOST_MINUTES = 6`, one poll per tick, and the pane read is
one batched call for the whole fleet, not one per worker.

Why the pane and not a worker heartbeat: it needs no change to the worker prompt, it covers a worker killed by
the host, and it works for the panes that exist right now. A cooperative turn-end heartbeat (L1b) is strictly
better on precision and stays on the roadmap; it must not be the primary signal, for the same reason the
report is not.

### L2 — relaunch consults the last report

> **Shipped 2026-11-10** in this branch: a crash keeps the state the worker itself reported (`src/pi/executor.ts`
> crash path) and the relaunch reads it (`src/pi/extension.ts`), with two tests. The table below is the rule.

The crash branch reads what the dead worker last said:

| last report | action |
| --- | --- |
| `ready` | do not relaunch — announce, and let the ticket end on the receipt; the delivery exists |
| `blocked` / `waiting` | do not relaunch — park, the ticket is a question waiting for a person |
| `failed`, `lost`, or nothing | relaunch, bounded by L4 |

This is a six-line guard on `src/pi/extension.ts:310`, and it is the difference between a freed slot that frees
the queue and a freed slot that re-runs a shipped change.

### L3 — publish starvation, then card it

The load line becomes `running/cap parked queued starved oldestStarvedH` where `starved` counts board issues
labelled for the agent with no live ticket, and `oldestStarvedH` is the age of the longest-waiting one. A
starved count above zero for more than 30 minutes posts one board card naming the issues and the slot
arithmetic, rate-limited to one card per 12 hours. The operator learns the queue exists from the board, not
from an audit.

### L4 — bounded re-entry

Each ticket carries a relaunch budget (3), stored on the assignment, decremented by L1 and L2. Exhausted means
the ticket parks with a visible ask naming the cause of each attempt, and it never churns again without a human
reply. Without L4, L1's reaper turns a poison ticket into a worker factory.

## Metric definitions (shipped, live in the tick line)

Two numbers, because one number answered two questions silently and disagreed with an independent audit twice on
2026-11-10: PR 56 counted a spent grant label, PR 58 counted an open ticket as a worker.

- **`starved`** — open issues (labels obsolete, see the amendment) the engine has never put anyone on: no ticket, or a ticket whose only assignment
  is a queued launch. Answers *what would a free slot unblock?* Age is `oldestStarvedH`. An issue whose tickets have all
  ended is not starved: its work finished and waits on a person (until 2026-11-12 the count missed this, and a merged
  ask left open read as waiting for a slot).
  Measured 2026-11-10, that sentence overpromises for part of the queue: the mandate to launch comes from the
  one-shot `agent-requested` grant, and a standing `agent-ready` label whose grant was spent by earlier workers
  entitles the ask to nothing. Issue 274 sat 49.4 hours with 6 of 8 launch slots free for exactly that reason
  (one ticket, two assignments, both `ended`). So a free slot unblocks a queued-launch ask, and unblocks nothing
  for a grant-spent one; the panel cannot tell you which is which yet, which is the open ask in board issue 358.

- **`unanswered`** — open asks with no worker on them now. A live session, a queued launch, `ready` awaiting
  review, and `blocked` awaiting a person all clear it. Answers *what does the board still owe an answer to?*
- **`declined`** (2026-12-04, agent-inbox#1428) — open issues whose ask the judge has answered by refusing it: the
  last Decision on their thread is `ignore`, and nothing newer is with the judge. They are counted apart from
  `starved`, on the tick line and the panel, because the count is published and the operator reads it as work.
  Measured 2026-12-04: of fourteen asks one reading called starved, six were refusals the judge had already given,
  so 468 readings in six hours all read above zero and the oldest never moved. `unavailable` is the judge failing
  to answer, not an answer, so that ask stays starved; a new trigger on the thread puts the question back to the
  judge, and the ask is starved again from that moment. `unanswered` keeps counting a refusal: the issue is open
  and nobody is on it, which is what that number asks.
- The gap `unanswered - starved` is work that ran and ended on a ticket nobody reviewed. Capacity does not close
  it; only review does. Measured at deploy: `starved=2`, `unanswered=4`, oldest 46.9h.
- No label is counted: labels were deleted on 2026-11-11 (see `docs/design-decisions.md`, "Delete the labels").

## Invariants

Add to `formal/Ticket.tla` (names indicative):

- **I6 slot liveness.** Every assignment in `running` leaves `running` within `LOST` ticks, or the ticket is
  parked. No `running` state persists by silence.
- **I7 no queue starvation with free capacity.** If a labelled ask has no assignment and a slot is free, that
  ask gets an assignment within `K` ticks. This is the invariant the 45-hour starve violated.
- **I2 stays.** `running <= cap` at every tick, with `running` now defined by verdict, not by bookkeeping.

No vacuous proofs: I7 must be falsified by the current model (a worker that never reports), then shown true
under L1+L4.

## Tests

1. A worker that goes silent with a live pane reports `running`; at `LOST_MINUTES` with an `idle` pane it
   reports `lost`, the slot frees, and the tick's `running` drops.
2. A worker whose last report is `ready` and whose pane dies is not relaunched (D2 regression).
3. A ticket with an exhausted budget parks and posts the ask, naming the cause of each attempt.
4. `starved` counts a labelled issue with no live ticket, and the card fires once per 12 h.
5. Startup takeover: adopted panes are judged by verdict, so the startup relaunch (src/pi/extension.ts:896)
   cannot re-spawn a shipped ticket.

## Rollout

1. Land L1 in observe-only: compute and log the verdict, change nothing. One day of `verdict=lost` lines
   against real panes calibrates `LOST_MINUTES` and proves the pane read is affordable.
2. **Done 2026-11-10.** L2 shipped with the correction above: a crash keeps the worker's report, and the relaunch
   reads it. Safe to ship on its own, and it is the difference between a freed slot that frees the queue and a
   freed slot that re-runs a shipped change.
3. Turn L1 enforcement on behind the same flag; land L3 with the panel and card; land L4 with the budget field.
4. Add I6/I7 to the formal model with the falsification, and extend the operator guide with the queue line.

Estimated size: ~150 lines in `src/pi`, ~40 in the panel, 1 TLA+ invariant set, 5 tests. No protocol change, no
worker-prompt change, no new dependency.

## Interim (no engine change, available today)

The operator's lever for a leaked slot is the pane: closing the tab ends the session, and the engine's crash
path frees the slot. Proven 2026-11-10 at 04:25:32Z, four slots in one action. It relaunches, so pair it with a
look at the last report (L2 in human form) before closing the panes of tickets that already shipped.

The audit that produced this document is three scripts in the operator's local scripts directory — the ticket
census, the board/PR reconcile, and the stuck-ticket probe — and they are the scheduled check that L3 replaces.

## Approved policies, not yet implemented (2026-11-10)

The operator approved both of these. Nothing in the code implements them yet, so this section is the
handoff. Measured reason: 14 of 22 open tickets sat parked on one report summary, `the worker finished its
run without calling ticket_report`, and 5 standing asks sat 57 hours in the queue with 8 free slots.

### 1. A silent worker gets one nudge, then the failure a person owns

Today `worker-role.ts` files the failure on `agent_settled` whenever no `ticket_report` landed in that run
(`SILENT_FINISH`). New rule: the first silence writes a nudge into the worker's own inbox and files no
report; the second consecutive silence files the failure, which is the case a human owns.

- The nudge rides the inbox as a `.json` file with `{ text, mode: 'followUp' }`. `drain()` sends it, so no
  router change and no state machine change. `003-execution.md` still sees one report per assignment.
- **One nudge per worker, not per run.** A counter reset on `agent_start` lets a worker that finishes
  silently be nudged forever. Proved by test, and the reason the first implementation was reverted.
- Four tests encode the old rule and must be restated with it, not deleted: the refused-pull-request report
  (a refused report is no report, so the first silence nudges), the busy-events test (a `selfNudge` event
  joins the log), the reported-then-silent test (the next silent run is nudged), and the two inbox-listing
  tests (the nudge file is not a router input, so filter it out).
- **A freed session is not a silent worker (2026-11-24, agent-inbox#886).** A hand-over report
  (`ready`/`blocked`/`waiting`) frees the session, and the worker's own background task — a `tail -F` of a
  build log, a remote build finishing — keeps waking it. Measured 2026-11-14 to 21 over 1830 workers: 366
  nudges from 305 of them, all 46 repeats after a hand-over, and 12 `SILENT_FINISH` reports filed over real
  ones. A silent settle after a hand-over now logs `silentAfterHandover` and nudges nothing; a live worker
  gets `MAX_SELF_NUDGES` (2) nudges, then `selfNudgeExhausted` with the count, then the failure once.

### 2. A worker that ends its turn re-earns the launch, with a cap

*(Written when labels carried the grant; they are deleted, and the re-grant needs none.)* `agent-requested` was
spent by the first worker, so a standing `agent-ready` ask entitled nothing after it.
New rule: when a worker for an ask ends, the ask gets one fresh grant, and the cap is small (two per issue
per day). The queue sweep in `extension.ts` then starts it.

- The cap must be a stored counter with a date, not a label count: labels are the operator's surface, and a
  label the router adds and removes is a surface that lies.
- The starved metric must count a re-granted ask as entitled, or `starved=0` becomes a lie again; the gloss
  above this section is the one that fixes the reading, this section fixes the number.

## The reconcile pass (approved, same date)

Four sites release a worker, each with its own predicate: a closed pull request, the stalled-launch sweep,
the duplicate-worker sweep, and the 15-minute quiet rule. Fold them into one pass over live workers with a
named rule list, and delete the duplicated `awaitsAHuman` predicate (a closure copy and a module copy).
That file is 1496 lines and every liveness fix of this week landed in it; the fold is the seam for splitting
the tick loop from the rules. Behaviour must not change, so the tests pin each rule as it moves.

### What the fold shipped, and what it did not (2026-11-10; the call site shipped 2026-12-26)

Shipped: the duplicated predicate is gone. `awaitsAHumanState` is the one rule, exported, and the closure
in the router aliases it; `awaitsAHumanTop` and its copy of the body no longer exist. The stalled sweep and
the quiet rule now ask the same function the same question.

Shipped later (2026-12-26, agent-inbox#2034): the single call site, and the order with it. The liveness rules are
now data — `TICK_RULES` in `src/pi/extension.ts`, in the order
`[intake, stalled-launch, duplicate, launch-loop, quiet, overdue, idle-park, lease]` — and `tick()` iterates that
list; it is their only call site, and each pass publishes the names it ran as `rules=` on its own `tick` trail
line. The array above is a quote, for the reader who arrives here first: the list is the source, and
`test/tick-rule-order.spec.ts` asserts the sequence a pass ran and names the pair a move broke, so there is
no second source of truth to drift. The two facts the paragraph above had to state in prose are in the list
and its test — the stalled-launch and duplicate sweeps run after intake, and `quiet` runs after the launch
loop, because its release depends on the report it files in the same step. Each entry is the step of sweeps
that must move together: the blocked-in-child sweep heads `quiet` (`quiet` skips the tickets it speaks for)
and the swamp guard tails `idle-park`. The move is now provable without a splice — reorder a list entry, and
`npm test` goes red on the pair that broke.

## The ready sweep (2026-11-24, agent-inbox#963)

Every lane above reacts to something: a comment, a report, a crash, a label. Intake is activity-driven, so an
issue that has been quiet since its last comment produces no trigger and never gets a worker, however many slots
stand idle. Measured 2026-11-24: six ready issues — no ticket, nobody on them, no label parking them — idle 62 to
84 hours with five of eight slots free.

The tick now ends its intake stage with a pass that asks. Every tick, when `running < maxWorkers` and nothing is
queued for Eval, it reads the watched repo's open issues and keeps those with no live ticket, no `waiting-on-human`
label, and no activity newer than the sweep's stored cursor; it ranks them `priority:high` first, then oldest
`updated_at`; and it emits **one** synthetic trigger for the best, into the Eval path a person's message uses. The
judge decides, and `ignore` is an answer: the lane asks, it does not launch. One issue per day (`SWEEP_CAP`, the
re-grant counter's shape on its own key `router:sweep`), so a declined issue is asked about once a day and not once
a tick.

Two rules carry the weight, and each is pinned twice in code and once in a model:

- **A sweep trigger is never a person's request.** `SweepCandidate` has no `human` field and the emitter hard-codes
  `human: false`; `Intake.receive` throws `sweepNotHuman` for any trigger carrying `meta.sweep` that also claims
  `human` — that check sits on the one door every path walks through, because `resumes` inside it is what wakes a
  ticket its author stopped; and `formal/Intake.tla` C7 (`SweepClaimingHuman` is a model action, so the guard's
  absence is a witnessed violation) with `formal/Sweep.tla` SW1. The judge is told too: a swept candidate's prompt
  says the sweep sent it, and the gate admits it only as `inferred`, which cannot stop a ticket, resume one, or
  speak as an operator's order.
- **A stopped ticket is terminal, not merely absent.** `mandateWithdrawn` (a `stopped` outcome that did not come
  from the conversation closing) ends the thread's claim on a slot: the lane does not re-open work a person stopped.
  One ticket shape is not finished work: a thread whose every ticket its worker left `waiting` is a park, and the
  next section is about it.

### A thread whose tickets all ended is work nobody is on (2026-12-04)

The bullet above overreached: it made *any* ended ticket terminal, so an open, agent-ready issue whose worker had
finished, stalled, or died was walked past forever. Measured on the box at 20:20Z 2026-12-04,
`sweep.passed skipped=no-eligible-issue reasons={"liveTicket":10,"liveActivity":12,"ticketEnded":7,…}` with the lane
running **1 of 14 slots** — 7 issues with nobody on them and no path back into the lane. The operator's rule for
that: "if someone is working on an issue, then fine. But if no one is, then the superagent needs to get it moving."

- **An ended thread is eligible again**, through the same gate as a never-ticketed issue: past the cursor, in scope,
  not `waiting-on-human`, no live ticket, no mandate withdrawn, and no wake still ahead of it (`wakePending` keeps
  that skip, and `schedulesWake` is what keeps the appointment alive across the end).
- **Bounded at two re-arms per issue per day** (`SWEEP_REARM_BOUND`, `src/core/intake.ts:80-80`, counter key
  `router:sweep:rearm`, `src/pi/extension.ts:129-129`), so a hard issue cannot loop a worker into a slot every pass. Past
  the bound the pass reports the `rearmExhausted` reason (`src/core/intake.ts:231-231`), which shows up in the
  `sweep.passed` histogram beside the other reasons. The bound is per day, so the issue moves again tomorrow.
- **It spends its own counter, not the day's one ask** (`router:sweep`), so re-arming an ended thread does not eat
  another issue's one ask of the day. Its trigger id carries the attempt (`sweep:<thread>:<day>:rearm:<n>`) because
  the engine dedups trigger ids forever, and a re-arm of an ask the judge answered the same day is a `repeat`.
- **What a person is on stays untouched**, under the same skip names the janitor greps: `liveTicket` (a worker
  running, a `blocked` end, a standing question), `wakePending`, `waitingOnHuman`, `ticketStopped`, `liveActivity`.

`formal/Sweep.tla` checks the lane's own rules — capacity at the ask, one per day, the stopped and decided thread
skipped, quiet-past-cursor required, a quiet issue eventually asked about — and `formal/Intake.tla` checks the
trigger at the intake seam. The two are split because the product of the poll model's state space and the sweep's
does not close; every sweep step leaves the poll variables alone, so C1-C6 carry over unchanged.

The panel says so: `swept` joins the load line (issues the sweep asked the judge about today), and a ticket opened
by a swept ask shows `swept` in its `wonSlot` column, which is the answer to "why is this running?". The engine log
says the other half: a pass that emits nothing (`skipped` at `src/core/intake.ts:63-63`, `SweepResult` at `src/core/intake.ts:58-72`) writes
`sweep.passed` with its reason and the issues it went by counted per reason in first-met order (agent-inbox#1084),
next to the day's re-arm tallies, `rearmed=` (re-arms spent today) and `rearmExhausted=` (issues past the
`SWEEP_REARM_BOUND`, `src/core/intake.ts:80-80`, so the lane stopped putting them back in the lane). Both are read from
the day's counter row by `sweepPassFields` (`src/pi/extension.ts:155-158`), because a pass that re-arms returns
`swept` (`src/core/intake.ts:256-256`) and writes `sweep.emitted` instead — so a pass line that names no re-arm says the
lane re-armed nothing today either, which is what separates a re-armed issue from one that never had a ticket
(agent-inbox#1459).

## The park: a `waiting` end is work nobody is holding (2026-11-30, agent-inbox#1127)

Measured 2026-11-30 on the box: 19 open asks sitting at `waitsFor: a trigger` for 13 to 58 hours, the fleet at 3 of
8 slots. Every one of the 19 had `report.state == "waiting"` — the worker said what it was waiting for, the router
freed the worker, and the sweep walked past, because a ticket sat on the thread. 18 of the 19 had no `wakeAt` on the
report, and 0 of the 19 had a row in the wake table: nobody, machine or person, was watching.

- **A `waiting` end that names no appointment gets one.** Six hours out
  (`wake.defaulted ticket=… at=… state=waiting`, `PI_SUPERAGENT_WAKE_DEFAULT_HOURS`), on top of the wake the
  worker named. Every other report still ends the watch, which is the 2026-11-20 rule that stopped a ticket being
  re-read every 30 minutes for two days: `ready`, `blocked`, `failed`, `progress` and `dropped` all clear it.
- **A park past its wake is idle work.** The pass takes a thread when every ticket on it is parked waiting
  (`parkedWaiting`: the open park, or a ticket that ended with that last word), the wake has passed
  (`wakePassed` — the wake rides on the ticket, ended or not), and the thread has not been asked today. A thread
  with a ticket *open* gets its own worker back — `sweep.reasked thread=… ticket=… parked=true` — because a judge
  accept on a thread that already has an open ticket is overruled, so asking the judge would spend the day and
  start nobody. A thread whose ticket **ended** `waiting` is unowned work, and gets the judge ask
  (`sweep.emitted … parked=true`). One per pass, one per thread per day, oldest first: the same shape as the ask.
- **A `blocked` end, a standing question, and a person's stop stay stopped.** They ask a person. The pass reports
  them as `liveTicket` (open ticket) and `ticketStopped` (withdrawn mandate), and `Tickets.recall` refuses them, so
  neither lane can answer for the person. A `failed` or `ready` end is not in that set: it leaves no person's
  question standing, and the thread is re-armed under the section above.
- **The timer speaks as the router, never as a person.** The wake path used to fire with `human: true`, which is
  intake's `resumes` door — the one that wakes a ticket its author stopped. It fires with `human: false` and calls
  `Tickets.recall`, which opens only the two parks a timer is entitled to keep: the open `waiting` park, and a
  ticket its own pull requests ended with a check owed to it (2026-11-13, #387 — that one reopens, so the issue
  stays open until the check reports). A stop, a standing question, a running worker: refused, and the log says
  `wake.fired … recalled=false`.

## The lease: silence returns the slot, not the worker (2026-12-03, pi-superagent#192)

Measured 2026-12-03T00:03Z on the box: `running=4 cap=4 parked=0 open=121 starved=62 oldestStarvedH=53.8`, the daily
sweep `skipped=no-slots`, and the machine's load average 2.95. Four assignments counted as on-a-run and none parked,
so nothing launched, while the box sat mostly idle. The runs were `busy: true` and silent, which is the one shape
nothing reclaims: `quiet(15)` and `overdue(6)` report and leave the worker bound, and `idleParked(20)` only sees a
parked worker, `busy: false`.

- **A silent run gives its slot back.** `executor.lease(minutes)`, `PI_SUPERAGENT_WORKER_LEASE_MINUTES`, default 20,
  clears `busy` on a run that has emitted nothing for that long, so the launch gate opens. The worker keeps its
  session, tab, subscription, and checkout.
- **`0` disables it, and that is the rollback.** The example config and `RouterConfig` both sell `=0` as turning the
  rule off, and `configFrom` read it with the knob parser that refuses a non-positive number — the documented lever
  for a shipped rule threw at startup, so the router refused to boot and the watchdog restarted into the same
  `config.env`. `configFrom` now takes 0 for this knob and refuses garbage and negatives still; the tick passes 0 to
  `lease(0)`, which moves nothing.
- **The lease moves the slot, never the worker.** This is what separates it from `release`, and the reason it exists:
  2026-11-11 measured 6 of 10 late reports lost by a released worker, 4 of them `ready`. A report filed after the
  lease is still read, which the tests pin.
- **The worker takes its slot back on its next event**, and the lease clock restarts, so a long build that keeps
  emitting never loses anything.
- **A leased run is exempt from `idleParked`.** Releasing a mid-turn run is the loss that rule was written to avoid,
  and the lease now owns that case.
- **`running` can exceed `cap` while a leased run wakes.** The gate bounds launches; it does not cancel a worker
  resuming its own work. The alternative is a router that kills legitimate long runs, which the 2026-11 rules forbid.

## The judge's repeat drop (2026-12-04, agent-inbox#1417)

Measured on the box, 2026-12-03T23:18Z to 2026-12-04T05:18Z, from `engine.log` and the state db: **157 `eval.deliver`
and 140 `eval.decided`** in six hours — 101 `ignore`, 34 `accept`, 5 `unavailable` — and the judge's own words named
the copy on **94 of the 140** ("Standing ignore, fourth copy today", "Fifteenth copy of this thread"). Per thread,
the same ask arrived as 3 to 4 triggers in under an hour: board issue 1417 at 04:10:04Z came in as
`github:#1417:issue:8fc7ea39` plus three `grant`s `…:grant:7400fd54:2026-12-04.[1-3]`, and 26 threads carried 39
repeat rows in the window.

The ids differ, so intake's own dedupe cannot see it: `requestTrigger` hashes `title + updated_at`, and the router's
receipt comment on the issue moves `updated_at`; a grant adds its own name. The words never move.

- **Intake drops the restatement, for the day the answer was given.** `askSignature` (model.ts) is the ask's identity —
  thread, actor, `human`, text — and `Thread.decided` carries the signatures the last Decision answered. A trigger
  whose signature is in it, on the same engine day, is stored with a `repeat` disposition, emits `trigger.repeat` (the
  router logs one line per drop), and reaches no Eval, no ticket Input and no wake. `lastAt` stays where it was: a copy
  is not activity, and the sweep's cursor rule reads `lastAt`.
- **A person's new words are never the copy.** New text is a new signature, so a comment on any thread — open, closed,
  decided — passes, and on a closed thread it walks `resumes` and calls the worker back.
- **A Decision the queue never delivered covers nothing.** `unavailable` is the judge never having seen the candidate,
  so `Evals.record` clears the cover and the next restatement is judged.
- **The day ends the cover, because the lanes are per-day.** `regrantPlan` grants 2 a day (6 labelled) and `SWEEP_CAP`
  sweeps 1, and `refuses the second ask in a day, then grants the next day` is a standing pin. The drop leaves each
  thread one judge turn a day, which is where the 94 copies went.
- **The ready sweep needs no rule of its own:** its trigger id is `sweep:<thread>:<day>`, so the day lane already
  bounds it and it can never produce a restatement.
