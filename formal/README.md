# TLA+ models

A worker finishes just as the router restarts. Should the router start another worker, adopt the
one it finds, or close the tab? Small differences in timing matter here. These models let
TLC, the TLA+ model checker, explore the possible orderings within a set of bounds. Start with
the model closest to the code you’re changing.

| Configuration | Model | Code it models | Distinct states |
| --- | --- | --- | --- |
| [`Ticket.cfg`](Ticket.cfg) | [`Ticket.tla`](Ticket.tla) | Ticket lifecycle in `src/core/` | 924,784 |
| [`Intake.cfg`](Intake.cfg) | [`Intake.tla`](Intake.tla) | GitHub polling in `src/pi/source-github.ts`, and the ready sweep's trigger at `engine.receive` | 385,777 |
| [`IntakeGrant-shipped.cfg`](IntakeGrant-shipped.cfg) | [`IntakeGrant.tla`](IntakeGrant.tla) | Who may start a worker: `isAuthorizedIssue`, the poll's admit, and the ungated `commentTriggers` in `src/pi/source-github.ts` | 1,235 |
| [`IntakeGrant-comment.cfg`](IntakeGrant-comment.cfg) | [`IntakeGrant.tla`](IntakeGrant.tla) | Who may start a worker: `isAuthorizedIssue`, the poll's admit, and the ungated `commentTriggers` in `src/pi/source-github.ts` | 2,625 |
| [`IntakeGrant-comment-quiet.cfg`](IntakeGrant-comment-quiet.cfg) | [`IntakeGrant.tla`](IntakeGrant.tla) | Who may start a worker: `isAuthorizedIssue`, the poll's admit, and the ungated `commentTriggers` in `src/pi/source-github.ts` | 1,425 |
| [`IntakeGrant-opsoauto.cfg`](IntakeGrant-opsoauto.cfg) | [`IntakeGrant.tla`](IntakeGrant.tla) | Who may start a worker: `isAuthorizedIssue`, the poll's admit, and the ungated `commentTriggers` in `src/pi/source-github.ts` | 32 |
| [`IntakeGrant-nogate.cfg`](IntakeGrant-nogate.cfg) | [`IntakeGrant.tla`](IntakeGrant.tla) | Who may start a worker: `isAuthorizedIssue`, the poll's admit, and the ungated `commentTriggers` in `src/pi/source-github.ts` | 32 |
| [`Sweep.cfg`](Sweep.cfg) | [`Sweep.tla`](Sweep.tla) | The ready sweep's own rules in `Intake.sweep` (`src/core/intake.ts`) | 482 |
| [`TicketBudget-refill.cfg`](TicketBudget-refill.cfg) | [`TicketBudget.tla`](TicketBudget.tla) | The launch budget a ticket may spend: `standingAskEntitled` + `regrant` in `src/pi/extension.ts`, and `REGRANT_CAP`'s per-day window | 24 |
| [`TicketBudget-nofill.cfg`](TicketBudget-nofill.cfg) | [`TicketBudget.tla`](TicketBudget.tla) | The launch budget a ticket may spend: `standingAskEntitled` + `regrant` in `src/pi/extension.ts`, and `REGRANT_CAP`'s per-day window | 18 |
| [`Workers.cfg`](Workers.cfg) | [`Workers.tla`](Workers.tla) | Worker records and herdr tabs in `src/pi/herdr-workers.ts` | 94 |
| [`Triage.cfg`](Triage.cfg) | [`Triage.tla`](Triage.tla) | Triage, not labels: thread revisions, the Decision answered against them, source budgets, and sweep eligibility (`src/core/intake.ts`) | 104,128 |
| [`Triage-gated.cfg`](Triage-gated.cfg) | [`Triage.tla`](Triage.tla) | Triage, not labels: thread revisions, the Decision answered against them, source budgets, and sweep eligibility (`src/core/intake.ts`) | — (initial state) |
| [`Compaction.cfg`](Compaction.cfg) | [`Compaction.tla`](Compaction.tla) | An extension's compaction request against pi-core's own compaction in `pi-context` | 17 |
| [`CompactionLegacy.cfg`](CompactionLegacy.cfg) | [`Compaction.tla`](Compaction.tla) | An extension's compaction request against pi-core's own compaction in `pi-context` | 9 |
| [`GoalLifecycle.cfg`](GoalLifecycle.cfg) | [`GoalLifecycle.tla`](GoalLifecycle.tla) | Goal states, pauses, and who an abort blames in `pi-goal-x` | 14 |
| [`GoalLifecycleLegacy.cfg`](GoalLifecycleLegacy.cfg) | [`GoalLifecycle.tla`](GoalLifecycle.tla) | Goal states, pauses, and who an abort blames in `pi-goal-x` | 11 |

`TicketBudget.tla` answers a question the lifecycle specs above cannot: `Ticket.tla`'s R7 carries the escape
clause `\/ Len(tickets[k].asg) = MaxAsg`, so it is satisfied the moment a ticket runs out of launches and says
nothing about what follows. Measured 2026-12-07 04:43:31Z, one sweep pass on the box skipped 9 tickets for that
reason (`sweep.passed reasons={"rearmExhausted":9,...}`). Run it twice, once per configuration:

```sh
java -cp ~/.cache/tla2tools/tla2tools.jar tlc2.TLC -config TicketBudget-refill.cfg TicketBudget.tla   # passes
java -cp ~/.cache/tla2tools/tla2tools.jar tlc2.TLC -config TicketBudget-nofill.cfg TicketBudget.tla   # counterexample
```

Refill is `TRUE` in the configuration that matches the code, because `REGRANT_CAP` counts launches per issue per
**day**: the window reopening is what keeps a ticket alive. Set it `FALSE` and TLC returns the stranded ticket —
live, owing no person anything, two launches spent, and no worker ever again. Both configurations run in the gate:
each names its module (`\* SPEC TicketBudget`) in its own file, and `TicketBudget-nofill.cfg` declares the verdict
it must produce (`\* EXPECT "Temporal properties were violated"`), so `scripts/check-formal` requires the stranded
ticket and fails the run the day it stops reproducing. No JDK on the machine? The jar in
`~/.cache/tla2tools` runs in a JRE container:
`docker run --rm -v ~/.cache/tla2tools:/lib/tla2tools:ro -v "$PWD:/spec" -w /spec eclipse-temurin:17-jre java -cp /lib/tla2tools/tla2tools.jar tlc2.TLC -config TicketBudget-refill.cfg TicketBudget.tla`.

`IntakeGrant.tla` answers one question with five configurations and one property set, and the answer is
in [docs/design-intake-grant.md](../docs/design-intake-grant.md). Its whole argument is a modelling
choice written in the header: **`Label` carries no fairness**, so TLC may leave a person's label undone
forever — which is precisely the property under test, because a design must not depend on a human act
that nothing obliges a human to take. `IntakeGrant-shipped` is the deployed gate, and its result *is*
the counterexample (a person comments `fix it`, the engine reads it, no worker is ever launched, and the
last state of the trace is a stuttering one), so `check-formal` requires that violation;
`IntakeGrant-comment` fixes it; `IntakeGrant-opsoauto` and `IntakeGrant-nogate` price the two shortcuts
people reach for.

Each accompanying `.cfg` file sets the bounds and selects the properties to check.
[Property definitions and assumptions](../docs/formal-verification.md)

## Run the checks

From the repository root, run `scripts/check-formal`. All checks take about five minutes and
require a JDK. The script downloads the TLC jar on first use. To rerun just the intake model, run
this command from the `formal/` directory.

```sh
java -XX:+UseParallelGC -Xmx4g -cp ~/.cache/tla2tools/tla2tools.jar tlc2.TLC -config Intake.cfg Intake.tla
```

## Update a model

Each action names the implementation function it represents. When you change a transition or its
guards, update the corresponding action and rerun TLC. Keep the scope and exclusions in the model
header current. Choose bounds small enough to explore exhaustively during development.
