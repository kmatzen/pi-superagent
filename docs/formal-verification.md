# Formal verification

When is it safe to mark a GitHub comment as read? An early router saved its place as soon as it
read the comment. If it crashed before passing the message to the ticket engine, it restarted one
comment too far ahead. From the requester’s point of view, the worker had simply ignored them.

TLC found the precise sequence that lost the comment. It works by trying every ordering of events
allowed by a small model written in TLA+. That sequence became a regression test, and the router
now waits until the engine has received the comment before saving its place.

The project checks 17 configurations of nine models. The ticket model asks who owns each conversation and how
work can end. The intake model follows messages across polls and crashes. The worker model follows
terminal tabs as agents start, finish and leave tabs behind. The grant, triage, sweep and budget
models ask who may start a worker, what the triage lane may drop, when the ready sweep fires it,
and how many launches a ticket may spend. The compaction and goal models carry pi-context's deferred
compaction and pi-goal-x's abort attribution, one conversation and one goal apiece.

| Configuration | Model | States explored (distinct) | Claims | Verdict |
| --- | --- | --- | --- | --- |
| [`Ticket.cfg`](../formal/Ticket.cfg) | the engine's ticket lifecycle (`src/core`) | 924,784 | 7 | pass |
| [`Intake.cfg`](../formal/Intake.cfg) | the GitHub source (`source-github.ts`) | 385,777 | 6 | pass |
| [`IntakeGrant-shipped.cfg`](../formal/IntakeGrant-shipped.cfg) | intake authorization: the gate, the poll's admit, the comment path (`source-github.ts`) | 1,235 | 6 | Temporal properties were violated |
| [`IntakeGrant-comment.cfg`](../formal/IntakeGrant-comment.cfg) | intake authorization: the gate, the poll's admit, the comment path (`source-github.ts`) | 2,625 | 6 | pass |
| [`IntakeGrant-comment-quiet.cfg`](../formal/IntakeGrant-comment-quiet.cfg) | intake authorization: the gate, the poll's admit, the comment path (`source-github.ts`) | 1,425 | 6 | pass |
| [`IntakeGrant-opsoauto.cfg`](../formal/IntakeGrant-opsoauto.cfg) | intake authorization: the gate, the poll's admit, the comment path (`source-github.ts`) | 32 | 6 | Invariant S4_NoUnaskedAutomationStart is violated |
| [`IntakeGrant-nogate.cfg`](../formal/IntakeGrant-nogate.cfg) | intake authorization: the gate, the poll's admit, the comment path (`source-github.ts`) | 32 | 6 | Invariant S1_LaunchIsAskedFor is violated |
| [`Sweep.cfg`](../formal/Sweep.cfg) | the ready sweep's own rules (`Intake.sweep`, `src/core/intake.ts`) | 482 | 8 | pass |
| [`TicketBudget-refill.cfg`](../formal/TicketBudget-refill.cfg) | the launch budget a ticket may spend (`standingAskEntitled` + `regrant`, `REGRANT_CAP` in `src/pi/extension.ts`) | 24 | 3 | pass |
| [`TicketBudget-nofill.cfg`](../formal/TicketBudget-nofill.cfg) | the launch budget a ticket may spend (`standingAskEntitled` + `regrant`, `REGRANT_CAP` in `src/pi/extension.ts`) | 18 | 3 | Temporal properties were violated |
| [`Workers.cfg`](../formal/Workers.cfg) | worker records, tabs and agents (`herdr-workers.ts`) | 94 | 5 | pass |
| [`Triage.cfg`](../formal/Triage.cfg) | triage, not labels: thread revisions, the Decision answered against them, source budgets, sweep eligibility (`src/core/intake.ts`) | 104,128 | 6 | pass |
| [`Triage-gated.cfg`](../formal/Triage-gated.cfg) | triage, not labels: thread revisions, the Decision answered against them, source budgets, sweep eligibility (`src/core/intake.ts`) | — (initial state) | 6 | Invariant T5_EveryExclusionIsNamed is violated |
| [`Compaction.cfg`](../formal/Compaction.cfg) | pi-context's deferred compaction against pi-core's own, one conversation (`pi-context`) | 17 | 5 | pass |
| [`CompactionLegacy.cfg`](../formal/CompactionLegacy.cfg) | pi-context's deferred compaction against pi-core's own, one conversation (`pi-context`) | 9 | 5 | Invariant C1 is violated |
| [`GoalLifecycle.cfg`](../formal/GoalLifecycle.cfg) | pi-goal-x's abort attribution, one goal (`pi-goal-x`) | 14 | 6 | pass |
| [`GoalLifecycleLegacy.cfg`](../formal/GoalLifecycleLegacy.cfg) | pi-goal-x's abort attribution, one goal (`pi-goal-x`) | 11 | 6 | Invariant C1 is violated |

The States column carries the distinct-state count — each state counted once — that the last
complete `scripts/check-formal` run recorded in
[formal/last-run.json](../formal/last-run.json); that receipt also carries each configuration's
total states generated and its completion time. A `Verdict` cell that names a verdict is a
row whose result *is* a counterexample: `scripts/check-formal` requires that verdict and fails the
day it stops reproducing. A States cell of `—` is a counterexample TLC finds in the initial state
(`Triage-gated`): the run stops at that first state, so TLC prints no state counts to quote.
`test/formal-doc-table.spec.ts` compares this table, the count sentence
above, and [formal/README.md](../formal/README.md)'s state column against that receipt and against
the configurations on disk, so this page cannot quote a number no current model reaches. All listed
properties hold within the bounds below. TLC also caught two errors in the models themselves, one
that dropped a batch of requests and another that revived a stopped ticket.

## Running the checks

```sh
scripts/check-formal    # every specification, about five minutes
```

The script needs a JDK (`brew install openjdk`, or point `JAVA` at one) and downloads `tla2tools.jar` to
`~/.cache/tla2tools/` on first use. It exits 0 only when every specification is checked to completion.
It exits 1 and prints the reason if Java is missing, a specification fails to parse, TLC finds a
violation or a run ends early. A `.cfg` can declare two things about itself, on `\*` comment lines TLC
ignores: `\* SPEC <Module>` names the module it configures, which lets one model carry several
configurations, and `\* EXPECT "<TLC's line>"` names the verdict it must produce, so a configuration
whose result *is* a counterexample is checked in rather than quoted in prose — `TicketBudget-nofill.cfg`
fails the run the day the stranded ticket stops reproducing.

## What each specification proves

### `Ticket.tla`: the ticket lifecycle

- **I1 StopAbsorbing.** A ticket a person stopped is never live again.
- **I2 DoneFromReady.** Every completed ticket has a recorded *ready* report.
- **I3 OneRunning.** A ticket has at most one running assignment.
- **I4 NoSecondTicket.** No ticket is created for a thread that a live ticket already follows, in any
  interleaving, including a follow-up that arrives in the middle of an evaluation.
- **I5 OutboxOnce and I6 SentMonotonic.** Each acknowledgement is queued at most once and sent at most
  once, and a sent message stays sent.
- **LT_Delivered.** Under the stated fairness, every incoming message eventually reaches intake: intake
  never stalls.
- **R7 OrphanGetsAWorker.** A live ticket the fleet freed with nothing asked of a person (no question, no
  delivered pull request awaiting a merge) eventually runs a worker again, though no person speaks.

### `Intake.tla`: the GitHub source

- **C1 SeedSilence.** An issue that was open at the first look is never accepted unless it is closed and
  reopened.
- **C2 ReopenOnce.** An issue fires at most one request per open interval.
- **C3 NoGhostCommit.** The committed read position never passes a comment the engine has not accepted.
  This is the claim that found the bug: commit at read time, and TLC produces a crash that loses a request.
- **C4 NoDoubleAccept.** Acceptance is by id and permanent: a replayed trigger adds nothing, and nothing
  accepted is ever lost.
- **C5 BotNeverHuman.** A bot's comment is never accepted as a person's.
- **C6 NoLoss.** Through a crash, every posted comment is eventually accepted, and every issue opened
  after the first look eventually fires.
- **C7 SweepNeverHuman.** A sweep trigger never enters the engine as a person's request.
- **C8 OneSweepInFlight.** One sweep trigger is in flight at a time.

### `IntakeGrant.tla`: who may start a worker

Filed by inbox#1796: the fleet's own
bot opened the issue, the operator commented `fix it`, and three days later no worker had run and
nothing said the issue was waiting. One model, five configurations, one property set — see
[design-intake-grant.md](design-intake-grant.md) for the verdict, and
[design-triage-not-labels.md](design-triage-not-labels.md) for the design the operator accepted from it.

- **S1 LaunchIsAskedFor.** Every launch traces to something a person can point at: their own issue,
  their label, or their comment. Only the no-gate design breaks it, and that is its price.
- **S2 SlotBound.** The automation lane takes one slot at a time, so auto-granting it cannot fill the box.
- **S4 NoUnaskedAutomationStart.** Every automation-authored issue that started work has a human act on
  that issue. This is the guarantee the label gate exists to buy, stated for the class it guards.
- **L1 IntentLeadsToWork.** A person's act on an open issue eventually gets a worker, and no label is
  owed for it. **The shipped gate fails this**, and the counterexample is the ticket: the engine reads
  the comment, the issue never reaches the board, no worker is launched, and the trace's last state
  stutters forever.
- **L2 NoSilentHold.** A hold is never silent: an open issue the engine holds a person's act for, and
  has not launched, eventually says so to a person. The shipped gate fails this too.
- **L3 HumanOpenNoWait.** A human-opened issue never waits on a label — every design keeps it.

`Label` carries **no fairness** in any configuration: a person adding a label is an act the model may
leave undone forever, because the property under test is exactly that a design must not depend on it.
`Comment` carries `WF` — the operator does speak, and the ticket is the record that they did.

`IntakeGrant-comment-quiet` is the result worth reading twice: it passes with no notice action in the
model at all. Granting on the human act removes the permanent hold, and L2 is about the permanent hold,
so the loud notice buys no liveness here. It stays in the design for the holds this model leaves out of
bounds — a crashed worker, a spent launch budget (`TicketBudget-nofill`'s stranded ticket), no free slot.

### The accepted design pays S1, and says so

The operator's ruling (2026-12-21) is that no launch may depend on an act a person has to remember to
take. Every grant the five configurations offer is such an act — a label, a comment, a human-opened issue —
so the accepted design is `Gate = FALSE`, which is `IntakeGrant-nogate`, whose checked-in expectation is
`\* EXPECT "Invariant S1_LaunchIsAskedFor is violated"`. **That line stays.** The model is not edited to
make the new design look safe; a configuration is added, and the property it proves is named differently:

- **S1′ LaunchIsSourced.** Every launch traces to a source the operator declared — the author carries write
  access (`scopeOf`) or sits on `PI_SUPERAGENT_ALLOWED` — and no automation login spends more than
  `TRIAGE_SOURCE_STAFF_BOUND` launches in a day. S1 points at a person; S1′ points at a feed and a rate.

`GrantTriage` must turn S1′, L1, L2, L3, S2 and T5 (every drop counted) green with **no** `Label` act and
**no** `Comment` act in bounds — L1 is then liveness with the human act removed from the premise, which is
the whole claim. `formal/Triage.tla` carries the revision ledger, the budget, and T1-T6.

### `Workers.tla`: tabs, records and the sweep

- **W1 OneLive.** A ticket has at most one live worker.
- **W2 SweepKeepsLiveAgents and W4 NoTabLossUnderWork.** A worker whose record is live and whose agent is
  alive always keeps its tab. The sweep's liveness check makes this an invariant rather than a race.
- **W3 NoResurrect.** A record only moves forward, from free to live to ended, and returns to free only
  when it is retired. An ended record never becomes live again.
- **W5 ZombieTabsGone.** After any finite number of launches, every dead agent's tab is eventually closed:
  the workspace cannot fill up with abandoned tabs.

### `Sweep.tla`: the ready sweep's own rules

`Sweep.tla` models the sweep pass by itself — the cursor, the gates, the day's cooldown — so its
claims are about the emitter, not the intake path that receives it (the careless-emitter action is
in the model on purpose; `Intake.receive` is what refuses its emission).

- **SW1 SweepNeverHuman.** A sweep trigger never enters the engine as a person's request.
- **SW2 SweepOncePerDay.** A thread is swept at most once per day; only the day boundary renews it.
- **SW3 SweepWithinCapacity.** The sweep never asks when it has no slot.
- **SW4 SweepSkipsDecided.** A thread that already had work on it is never swept.
- **SW5 SweepSkipsLiveActivity.** A thread whose activity is newer than the sweep's read position
  is left to the comment path.
- **SW6 StopIsTerminal.** A person's stop is terminal: nothing here makes a stopped thread work again.
- **SW7 QuietIssueIsSwept.** Liveness: a thread that stays quiet, unowned and slot-backed is
  eventually asked for.
- **CursorMonotonic.** The read position never runs backwards, and never past what the sweep read.

### `TicketBudget.tla`: the launch budget a ticket may spend

`TicketBudget.tla` answers the question `Ticket.tla` cannot — does EVERY ticket have liveness,
forever? — and the answer depends on the per-day `REGRANT_CAP` window, modelled as `Refill`.

- **N1 NoIdlingWhileBudgetRemains.** A live ticket that owes no person and still holds grants
  gets a worker.
- **Liveness.** In the end, always, a worker runs — with the refill the code has.
- **The no-refill counterexample.** With `Refill = FALSE` the ticket strands: live, owing no
  person anything, launches spent, no worker ever again. `TicketBudget-nofill.cfg` declares that
  verdict with `\* EXPECT`, so the suite requires the stranded ticket to keep reproducing.

### `Triage.tla`: triage, not labels

`Triage.tla` carries the revision ledger, the source budget, and the sweep's eligibility — the
design the operator accepted in [design-triage-not-labels.md](design-triage-not-labels.md). Two
configurations run: `Triage` (the accepted design) and `Triage-gated`, whose required `T5`
counterexample is the retired gate dropping open threads from intake with no reason word
(agent-inbox#1826: 8 of 10 open issues, 2.7 days).

- **T1 Liveness.** The repaired SW7: a thread on the code's own eligible path is eventually
  evaluated.
- **T2 OneAnswerPerRevision.** One answer per revision, and no cooldown in front of a newer
  question.
- **T3 NoInventedSpeech.** The revision, sweep, and grant emissions never write a human voice
  they have no right to.
- **T4 BudgetIsABound.** An over-budget thread is never chosen ahead of an in-budget one: the
  budget is a bound, not a door.
- **T5 EveryExclusionIsNamed.** No thread that is open, unowned, unstopped, quiet and unspent is
  dropped from intake unnamed — the gated configuration keeps this as a required counterexample.
- **T6 StopIsTerminal.** A stop stays terminal, per thread; a revision is not a person changing
  their mind.

### Compaction

`Compaction.tla` models one conversation with two compactors: an extension that defers its
compaction to the settle boundary, and pi-core, which compacts between turns once
`contextTokens > contextWindow - reserveTokens`. Neither sees the other's intent.

- **C1 TruthfulCancel.** A reported cancellation means nothing was applied.
- **C2 TruthfulApplied.** A reported application means a summary covering the target exists.
- **C3 NoSilentLoss.** A settled request always tells the person something.
- **C4 SingleCompaction.** One request compacts the history at most once, whichever machine acts.
- **C5 NoReadWhileWriting.** The guard reports only after the run it read has stopped.

Measured on Boxframe session `01a2903a` 2026-12-20: the projected context crossed 204,800
(245,760 minus a 40,960 reserve) at 205,643 tokens, pi-core compacted 2m33s after an extension
asked for a compaction, and the extension's guard classified the resulting `compaction` entry
and re-primed `system` message as "the conversation advanced". It reported *No compaction was
applied* over a history it had just shrunk to 63,772 tokens. `CompactionLegacy.cfg` models that
shipped rule and `scripts/check-formal` requires TLC to find the C1 violation in it, so the
model keeps proving the bug is real rather than only describing the fix.

### Goal lifecycle

`GoalLifecycle.tla` models one goal through runs, pauses, and the abort that ends a run, whose
cause is one of three: a person, a compaction, or the provider.

- **C1 Attribution.** The record blames a person only when a person acted in that run.
- **C2 NoStrand.** A settled run that leaves the goal active leaves a continuation armed.
- **C3 PauseClearsAutoContinue.** A paused goal does not keep believing it may continue alone.
- **C4 AllowanceBound.** The autonomous-run allowance is a bound.
- **C5 OnlyResumeReactivates.** Only Resume brings a paused goal back.
- **C6 UserPauseFromUserCause.** A user pause records the user's act as its cause.

The same 2026-12-20 abort reached pi-goal-x, whose handlers treat any signalled abort as a
person pressing Escape. The goal file recorded `stopReason: "user"`, auto-continue off, for an
operator who pressed nothing; the ledger pairs show `goal_paused reason=user` at 19:51:00.128
and the scheduler's `Scheduling paused` 33 ms later. `GoalLifecycleLegacy.cfg` models that
attribution, and the checker requires its C1 violation.

## Interpreting the results

Each action names the function whose guards it mirrors. A change to that function may change which
states the implementation can reach. Update the model and rerun the check when a transition changes.
For example, I1 depends on every path that might resume a ticket checking `ended.by === 'human'`.

The ticket model has two threads, two ticket slots and four messages. The intake model has two
issues, two comments and one crash. The worker model has two workers and three launches. These
bounds let TLC explore every ordering in minutes. Each model header records its exclusions.

The eventual-delivery and cleanup properties (LT_Delivered, C6 and W5) also depend on fairness.
An action that stays enabled must eventually run. The bounds on crashes and launches give the
system a chance to finish delivery or cleanup.

## Maintaining the models

- Put temporal formulas such as `[][A]_vars` under `PROPERTY`. Use `INVARIANT` for state predicates.
- Pass a tuple such as `<<x, y>>` to `UNCHANGED`. If an action assigns `x'`, omit `x` from that
  tuple unless the assignment really must preserve its value. Use `-coverage 1` to spot disabled actions.
- Give a model with a valid terminal state an explicit stuttering step (`Terminate == UNCHANGED vars`).
  This lets TLC distinguish normal termination from a deadlock. Liveness checks still detect stuck work.
- The intake model uses the state name `opened` because `open` caused a parse error.

## Scope

The models describe control flow. The judge’s decisions, GitHub API behavior, SQLite, herdr and network
failures have their own behavior outside these bounds. Integration tests cover review routing,
closing a conversation, checking for a previous post before retrying, and notifying the thread
when a worker’s run ends. Consult the test suite for those cases and the model headers for the
assumptions behind each property.
