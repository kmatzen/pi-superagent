# Triage, not labels: every issue revision gets an answer

Status: accepted (2026-12-21); implemented 2026-12-26 (§1-§6 on `main`; §7's box restart and the
`github-mirror` doc-check are deployment steps, recorded in the pull request). Supersedes
[design-intake-grant.md](design-intake-grant.md) (whose model, `formal/IntakeGrant.tla`, this design
extends). Owner: the router's operator. Affects `src/pi/source-github.ts`, `src/core/intake.ts`,
`src/pi/extension.ts` (config, tick line, panel), `formal/`, and the fleet box's
`hosts/box/superagent/config.env`. Closes agent-inbox#1826 and #1796's intake half.

**This design restores an operator ruling the fleet lost.** On 2026-11-10 the operator retired the intake
labels ("These labels are obsolete"; "unlabeled issues should absolutely be processed"), and the ruling is
recorded in [design-decisions.md](design-decisions.md) under **Delete the labels**: *"the source reads no
label and writes none."* Thirty-six days later pi-superagent#269 put a label back in front of intake
(`PI_SUPERAGENT_REQUIRE_LABEL` + `PI_SUPERAGENT_LABEL_REQUIRED_FOR`, live on the box since 2026-12-17 01:28
UTC, fleet-infra `ef18b39`), and the fleet lost a property it had already proved: `formal/Sweep.tla` SW7,
*"a thread that stays quiet, unowned and slot-backed is eventually asked about."* The model still passes.
The code no longer reaches the action the model checks.

## The problem, measured

| Measured | Value | Where |
| --- | --- | --- |
| Open issues on the watched board | 10 | `agent-inbox`, 2026-12-21 20:57 UTC |
| Carrying the required label, so the router can see them | **2** | #1807, #1808 |
| Invisible to intake **and** to the ready sweep | **8** | `isAuthorizedIssue` returns false for their author |
| The sweep's own report, every 45 s pass | `passed=2 skipped=no-eligible-issue` | box `engine.log`, 2026-12-21 21:00 UTC |
| The fleet's health in the same breath | `running=0 cap=8 starved=10 unanswered=13 drained=true` | box `engine.log` tick, 2026-12-20 20:28 UTC |
| Time five mirrored asks sat with zero comments and zero workers | 2.7 days | agent-inbox#1826 (#1806–#1810, #1803) |
| What ended that | a person's label, 2026-12-21 17:33 UTC | agent-inbox#1826 |
| Fires of the defect in #1796, in one session, while nobody could be staffed on it | 49 | agent-inbox#1796 |

The gate has three defects, and only the first is about labels:

1. **It is a label gate**, so it contradicts the standing ruling, and it is the only place in the router
   where a label decides admission. The sweep's own test pins the opposite principle:
   `test/ready-sweep.spec.ts:212` — *"does not skip an issue flagged `waitingOnHuman`: labels never bypass
   the judge."*
2. **It is silent.** Nothing counts what it drops. `starved` counts asks nobody was put on; a gated issue
   is not counted at all. The tick line, the panel, and `verify.sh` all read healthy while 8 of 10 open
   issues were unreachable, which is why this took a person reading the board by hand to find.
3. **It drops the issue before the sweep's rules run**, so every bound the sweep carries — slots, eval
   queue, cooldown, re-arm, wake, priority — is bypassed, and no `sweep.passed` reason is recorded. The
   drop leaves no trace in the artefact a human reads.

## The model checked this already, and the answer changed the question

A note filed from #1796 earlier today, [design-intake-grant.md](design-intake-grant.md), model-checked
four designs in `formal/IntakeGrant.tla` — the gate, the ungated comment path, the launch, and an optional
notice — against `L1` (a person's act on an open issue eventually gets a worker), `L2` (a hold is never
silent), `L3` (a human-opened issue never waits on a label), `S1`/`S2`/`S4`. Five configurations run in
`scripts/check-formal`; the three whose result *is* a counterexample declare it with `\* EXPECT`:

| Configuration | Design | Verdict |
| --- | --- | --- |
| `IntakeGrant-shipped` | the label, and only the label | **L1, L2 violated** |
| `IntakeGrant-comment` | + a listed human's comment grants the launch | every claim holds |
| `IntakeGrant-nogate` | no gate (the board before PR #269) | **S1 violated** |
| `IntakeGrant-opsoauto` | + the fleet's own ops class self-grants, one slot | **S4 violated** |

Its licensed fix — a listed human's comment on a bot's issue grants the launch — passes every claim, and it
is not the design the operator asked for. It keeps the shape the ruling rejects: **the launch still waits on
a human act.** The model's central choice is why that matters — `Label` carries *no fairness*, because
nothing obliges a person to act, and `Comment` carries `WF` only because the ticket is the record that one
person did. A mirrored ask nobody comments on is held again under that design, in exactly the state #1826
measured at 2.7 days. Any design whose grant is a human act is only as live as the person.

So this design is `Gate = FALSE`, the configuration whose checked-in expectation reads
`\* EXPECT "Invariant S1_LaunchIsAskedFor is violated"`. Naming the trade precisely:

| | the model's S1 | this design's S1′ |
| --- | --- | --- |
| Statement | `launched ⊆ {i : AskedFor(i)}`, `AskedFor(i)` = a person's act **on that issue** (their issue, their label, their comment) | every launch traces to a source the operator declared, at a rate the operator set |
| Authority | a person pointed at this issue | a person built the feed this issue came from (`scopeOf`: write access, or `PI_SUPERAGENT_ALLOWED`) and set `TRIAGE_SOURCE_STAFF_BOUND` |
| Cost | a board that drains only as fast as a person reads it | an individual launch no person named |

S1′ is a weaker claim about each launch and a stronger one about the fleet. The operator chose it on
2026-12-21 — *"it's critical that our system does not depend on labels that a human needs to manually
add"*, and, on the trade-off, *fully automatic, labels ignored* — after the model priced the alternative.
This is not the model being quietly repaired: `IntakeGrant-nogate.cfg` keeps its EXPECT line, S1 stays
violated on record, and `IntakeGrant.tla` gains a `GrantTriage` configuration that turns **S1′** green with
zero label acts and zero comments inside the bounds, alongside S2 (the slot bound), L1, L2, L3 and T5.

What survives from that note unchanged: the loud hold (its `IntakeGrant-comment-quiet` run proves liveness
does not need a notice, and the note is right that the out-of-bounds holds — a crashed worker, a spent
launch budget, no free slot — do need one; §3 is that notice), and its rule that the automation lane is
**declared, bounded, receipt-gated, and never auto-merge in an ungated repository**, which §4 adopts whole.

## What the gate was for, and where each job goes

#269's motive was real: separate the asks a person writes from the feeds a machine writes (mirrors,
sentry, log-monitor). A label is the wrong instrument for that job, because a label's whole meaning is "a
person said go" — and the fleet already rules that a scheduled job which adds `agent-ready` is drift
(`fleet-infra` `bin/lib/common.sh:3540`, and `bin/sentry-triage.sh` refuses to run on such a declaration).
A design that keeps the label keeps that contradiction.

| The gate's job | The instrument that does it here | Notes |
| --- | --- | --- |
| Keep strangers off the machine | `scopeOf` (`src/pi/router.ts:409`) — author must be `OWNER`/`MEMBER`/`COLLABORATOR`, or on `PI_SUPERAGENT_ALLOWED` | Unchanged. This is the safety control; it sits in front of the judge, and `Intake.sweep` asks it per candidate (`src/core/intake.ts:231`) |
| Keep a machine feed from looping workers | the per-login **source budget** (§4), the payload cascade (`src/core/coverage.ts`), `SWEEP_REARM_BOUND`, `REGRANT_CAP`, `REPORT_CAP`, the eval bound, the sweep cadence | All existing except the budget, which is one counter |
| Send ops alerts off the work board | `PI_SUPERAGENT_ALERT_REPO` (shipped in #269, keep it) | This is the half of #269 that works; keep it |
| Say what is urgent | the judge's own answer plus the age tiebreak in `sweepRank` | The `priority:high` lane goes. A person who wants the next slot comments; a person's comment is an `explicit` trigger and outranks every inferred ask, which a label never could |
| Buy paid model spend | deployment config, not the board (§5) | The label grant is the one label with a dollar meaning; it leaves with the rest |

## 1. Labels leave the router

`isAuthorizedIssue` (the label gate, since deleted from `src/pi/source-github.ts`) is gone, with its two call sites (the intake loop at
`:281`, `sweepBoard` at `:189`) and its two knobs (`extension.ts:3973-3975`, `:4013-4014`, `:459-460`). The
source reads no label and writes none: `PRIORITY_LABEL`, `HUMAN_LABEL`, `priorityOf`, `paidLabelsOf`,
`SweepCandidate.priority`, `SweepCandidate.waitingOnHuman` and `paidByThread` go with it.

Two consequences are wanted, not tolerated:

- **The priority lane closes.** Ranking becomes `sweepRank`'s age rule alone, plus a person's comment,
  which is stronger than a label: it carries the author's identity, it is `explicit` strength, and it
  reaches the thread's worker rather than a queue.
- **A board of labels stops being an interface.** Nothing in this design reads a label as advice to the
  judge either. An advisory label is the gate with extra steps: the judge's answer bends to the vocabulary
  on the card, that vocabulary is unversioned and untested, and the judge cannot tell a person's grant from
  a mirror's carried copy — the exact confusion the fleet diagnosed on 2026-11-09, when a trigger credited
  the issue's author and hardcoded `human: true` and eight label triggers read as the operator asking again
  (design-decisions.md, "Check the label's author and its moment").

## 2. An issue's own state change is an event

This is the part the label gate could not deliver by construction, and it is a gap in the source, not in
the gate: **an issue's edit produces no trigger at all.** Intake hears an issue when it opens
(`issueTriggers`), and hears a comment when it lands (`commentTriggers`). A title edit, a body rewrite, a
reopened issue with a paragraph added, a mirror re-syncing a description with new measurements — none of
them produce an event, so none of them can be triaged "as their state changes". The board's `updated_at`
moves and the source ignores it: `seen` suppresses the issue, and `updatedAt` appears only in the trigger
id of an issue that was already unseen.

Add one fact, from the read the poll already makes:

```
revision(issue) = sha1(title ‖ body)          // no new request: the poll's listing has both
```

- The source stores the revision per thread. When it changes, the thread is **triage-eligible now**: the
  day's cooldown does not apply, because the cooldown exists to stop the router re-asking one question, and
  a new revision is a new question. This is the assessor's own rule, stated for a different surface:
  `a new trigger id on the thread is a new question and goes to the judge` (`src/pi/assessor.ts:19`).
- The trigger is built like the sweep's, with `human: false` and `meta.via: 'revision'`. **Never a
  person's speech**: a listing carries no actor for an edit, so a revision event cannot claim one. The
  person's door stays the comment, where GitHub names the author, and `Intake.tla` C5 (a bot's comment is
  never taken for a person's) and the `resumes` rule are untouched.
- Reopen already fires (the `seen` set drops a closed issue), close already ends the thread, comment and
  review already fire. With the revision event, every state change the board can make has exactly one
  path, and none of them needs a label.

**Cadence.** The ready sweep *is* the continuous triage; it needs no new timer. Its gates stay: a free
slot, an eval queue under `sweepEvalBound`, one emission per 45 s pass, and the re-evaluation clock
(`PI_SUPERAGENT_SWEEP_REEVAL_MINUTES`, default 60) for threads whose state has not moved. The ceiling this
puts on triage is one judge call per pass, and the standing rate is one per open issue per re-eval window
— on the box's 10 open issues, far inside the 25 GitHub requests per tick the poll already makes.

## 3. Every drop is answered, in the same words the judge already uses

No verdict vocabulary is introduced. The judge answers four kinds — `accept`, `ignore`, `stop`,
`unavailable` (`src/core/evals.ts:25`) — and its reason codes already say *park*, *needs a person*, and
*out of scope* in plain language: `noPassBar` ("the ask names no way to tell done from not-done, so no
worker started"), `directionUnsettled` ("a product/design decision is still required"), `noRuleMatched`,
`senderNotMember`, plus the cascade record for one ask filed as several issues.

Two changes make those answers the record the board is missing:

1. **The Thread stores the revision its last Decision answered.** `thread.decided` already holds
   `{ at, decisionId, kind, signatures }` and intake already reads it for repeat suppression
   (`src/core/intake.ts:25`). Add `revision`. A thread is eligible when its revision is newer than the
   stored one, and is not eligible when it is not — the cooldown then does what it does today.
2. **A skip names the Decision, and the pass line counts it.** Today `sweep.passed` prints
   `reasons={"liveTicket":1,"wakePending":1}`, and an issue the gate dropped prints nothing. Every skip
   becomes a counted reason that carries the judge's word: `park:noPassBar`,
   `needsHuman:directionUnsettled`, `duplicate:cascade`, `outOfScope:senderNotMember`. The tick line gains
   `triage={staffed,parked,needsHuman,duplicate,outOfScope}` and the panel's idle-slot block prints the
   same five numbers.

That is the whole of the "held pool" agent-inbox#1826 asked to be surfaced, and it is stronger than a
counter: the number names the reason, the reason names the Decision, and the Decision is quotable on the
issue.

**One receipt per revision, at most.** The first `park`/`needsHuman`/`reject` answer on a revision posts
one comment: *"The fleet read this issue and decided <verdict>, because <the judge's reason>. It will read
it again when it changes."* Nothing posts on a repeat. A board where silence is the only signal is the
state this design exists to end.

## 4. The flood valve is a budget, not a gate

The gate never protected capacity — capacity lives in the sweep's gates, which the gate sat in front of.
What a label-less board needs that it does not have is a bound on how many launches one *feed* can cause
in a day, which today no code expresses:

- `TRIAGE_SOURCE_STAFF_BOUND`, default 4 per actor login per day, spent when an inferred `accept` starts a
  ticket, counted per `actor.id`. A person's own ask is exempt, and so is a comment on a thread that
  already has a ticket.
- It is a budget, not a door: exhaustion changes the queue order and prints
  `sourceBudgetSpent=<login>`; it never deletes the issue from the board, and it never makes the sweep
  unable to see a thread. When the lane is starved, the starved line names it, because a bound that
  silently drops work is the defect this design is fixing.
- Three conditions ride on it, taken from the intake-grant note's `IntakeGrant-opsoauto` verdict (the
  configuration that self-grants the fleet's own ops class and pays for it with S4): the automation lane is
  **declared** in config, **bounded** as above, and **receipt-gated** — its work delivers a pull request
  with a test receipt and merges under the repository's own lane rules (`bin/automerge-lane.sh`), and it
  never arms auto-merge in a repository the lane does not list as armable.
- The 2026-11-09 flood the fleet already killed (26-31 label triggers per completed tick) cannot recur
  through this path: label triggers no longer exist, and a revision trigger requires a changed title or
  body, whose trigger id is the revision hash — so GitHub replaying the same listing buys nothing.

## 5. Money leaves labels too

`paidLabelsOf` reads `paid-model=<model>:<usd>` off the board and grants paid delegation from it
(today `PAID_MODEL_LABEL` in `src/pi/delegation.ts:6`, `paidBrief` in `src/pi/router.ts:239`). Under §1 that read goes, and the
grant moves to deployment config: a declared model list per deployment, with `PI_SUPERAGENT_PAID_MODEL_LIMIT_USD`
(the daily ceiling, default $5) and the fail-closed spend guard in `paid-mint.ts` unchanged. Net effect is
tighter, not looser: today a label on any issue on the board buys money, and the box's board accepts
issues the fleet's own mirrors write.

## 6. Formal

One module, `formal/Triage.tla`, modelling the thread's revision, the Decision answered against it, the
source budget, and the sweep's eligibility; `Intake.tla` gains the revision event in its poll, and C1-C8
are re-checked unchanged (C5, C7, C8 are the pins that must not move).

| Claim | What it forbids |
| --- | --- |
| **T1 Liveness (the repaired SW7)** | a thread that stays open, in scope, unowned, quiet, and slot-backed is eventually asked about — with the premise checked on the *code's* path, so a filter that removes the candidate before the sweep's action runs fails it |
| **T2 One answer per revision** | a revision is triaged at most once per re-eval window; the day's cooldown cannot suppress a newer revision |
| **T3 No invented speech** | no revision, sweep, or grant trigger carries `human: true` — the C5/C7 door, asserted over the new events too |
| **T4 Budget is a bound, not a door** | source-budget exhaustion changes order and count, and never removes a thread from the sweep's board |
| **T5 Every drop is counted** | every candidate the sweep passes over appears in exactly one counted reason; a drop with no reason is a violation (this is the state #1826 measured, stated as an invariant) |
| **T6 A stop stays terminal** | `mandateWithdrawn` and `threadMandateWithdrawn` keep a stopped thread out of triage, and no revision event resumes it |

## 7. Migration

1. **Land the source change with the knobs intact.** §2 (revision events), §3 (revision on the Decision,
   counted reasons, tick line, panel), §4 (budget). Behaviour is unchanged on a board where the gate is
   on, so the fleet box keeps running and the numbers become readable first. This step alone answers
   agent-inbox#1826's acceptance: the held pool becomes a number with a reason.
2. **Delete the gate on the box.** Remove `PI_SUPERAGENT_REQUIRE_LABEL` and
   `PI_SUPERAGENT_LABEL_REQUIRED_FOR` from `fleet-infra` `hosts/box/superagent/config.env`. apply installs
   the file, stages `superagent-restart-pending`, and the 5-minute apply cycle runs the guarded restart
   when live workers fall to `PI_SUPERAGENT_RESTART_MAX_WORKERS` (2) — the lane #269's own deploy uses, with
   no person in it and `verify.sh` printing `superagent restart pending` until the loaded config matches.
   **This step shipped first, on the operator's direction of 2026-12-21** (the `drop-agent-ready-gate`
   branch of `fleet-infra`), so the box runs ungated — the state it ran in from 2026-11-11 to 2026-12-17 —
   and step 1 lands the counters and the budget on top of it. Between the two, an automation-opened issue
   enters intake with no rate bound.
3. **Delete the knobs.** The config parsing and the two env names go in the same release train, so no
   deployment is left half-gated, and `verify.sh` gains a check that a declared config naming them is
   drift.
4. **Docs that currently promise the gate.** `github-mirror/README.md` ("What the fleet does with a
   mirror", the seed paragraph) returns to the promise it made before #269 — a mirror becomes a ticket and
   gets a worker — and a doc-check fails if that table ever states again that a launch waits on a label.
   `fleet-infra` README gained the row on 2026-12-21; the Plane 1/2/3 separation it documents lived, before
   that, only in a commit message (`ef18b39`) and two env lines.

## Acceptance

- An unlabelled issue opened by the automation login gets a worker on a board where nothing carries
  `agent-ready`. Proven by `test/ready-sweep.spec.ts` with a board of bot-authored issues and a fake judge.
- Editing an issue body makes it eligible inside one tick, with no cooldown, and the same listing polled
  twice does not. `test/source-github.spec.ts`, `test/ready-sweep.spec.ts`.
- The tick line prints the five triage counts; a parked, a duplicate, and an out-of-scope issue each move
  exactly one of them, and no open in-scope issue moves none. `test/extension.spec.ts`.
- One park receipt per revision, never on a repeat. `test/extension.spec.ts`.
- `formal/Triage.tla` with T1-T6 green in `scripts/check-formal`, and `Intake.tla` C1-C8 green with the
  revision event added.
- The `priority:high`, `waiting-on-human` and `paid-model=` reads are gone: a test asserts a board labelled
  with each of them behaves exactly as the unlabelled board.
- The box's `sweep.passed` line, read live after step 2, reports a `passed` count equal to the open issues
  the sweep can see — the number that was 2 out of 10 on 2026-12-21.
- `formal/IntakeGrant.tla` gains `GrantTriage`: S1′, L1, L2, L3, S2 and T5 green with `Label` and `Comment`
  both carrying no act inside the bounds, and the five existing configurations' expectations unchanged —
  including `nogate`'s S1 counterexample, which stays on the record as the price of this design.

## Non-goals

No new store (the Thread record carries the revision), no new timer (the tick and the re-eval clock exist),
no new verdict vocabulary (the judge's four kinds and their reason codes exist), no auto-closing of issues
(the `IssueCloser` and the board-close rules are untouched), and no human-facing digest — a digest of
unstaffed asks is what this design makes unnecessary, because the answer is on the issue.
