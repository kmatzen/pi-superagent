# Intake authorization: who may start a worker

> **Superseded (2026-12-21)** by [design-triage-not-labels.md](design-triage-not-labels.md). The operator
> rejected the design this note licensed — a listed human's comment granting the launch — because it keeps
> the shape the ruling rejects: *the launch waits on a human act.* Read this note for the model, the five
> configurations, and the price list; read that one for what the fleet is building. `formal/IntakeGrant.tla`
> stays, gains a `GrantTriage` configuration, and keeps every existing expectation, `nogate`'s S1
> counterexample included.

Filed by inbox#1796, measured
2026-12-21: the fleet's own bot opened the issue, the operator commented `fix it`, and three days
later no worker had run, no label had been added, and nothing on the issue said it was waiting.
The operator's verdict on the design was: *"it's critical that our system does not depend on labels
that a human needs to manually add."* This note is the model check that answers it.

## What the shipped code does

`PI_SUPERAGENT_REQUIRE_LABEL=agent-ready` with `PI_SUPERAGENT_LABEL_REQUIRED_FOR=<the bot login>`
(`fleet-infra/hosts/box/superagent/config.env`) makes **authorship the grant**: `isAuthorizedIssue`
(`src/pi/source-github.ts`) admits a human-opened issue with no ceremony and holds a bot-opened one
until a label appears. Both the poll's admit and the ready sweep read that one predicate, so a held
issue never becomes a thread the router can launch on.

The comment path carries no gate. `commentTriggers()` reads every comment, `scopeOf` listens to a
listed author, and `policyOf` admits a listed human at `explicit` strength. So the operator's words
**do** reach the engine — and the launch decision never asks the comment path anything. That
disconnection is the bug; the label is only how it stays hidden.

## What the model proves

`formal/IntakeGrant.tla` models the gate, the poll's admit, the ungated comment path, the launch,
and an optional notice. Five configurations run the same property set; `scripts/check-formal` runs
all five, and the three whose result *is* a counterexample declare it with `\* EXPECT`, so a
counterexample that stops reproducing fails the gate.

| Configuration | Design | Verdict |
| --- | --- | --- |
| `IntakeGrant-shipped` | the label, and only the label (as deployed) | **L1 and L2 violated** |
| `IntakeGrant-comment` | + a listed human's comment authorizes; a hold announces itself | every claim holds |
| `IntakeGrant-comment-quiet` | the grant, with no notice action | every claim holds |
| `IntakeGrant-opsoauto` | + the fleet's own issues self-grant on one bounded slot | **S4 violated** |
| `IntakeGrant-nogate` | no gate at all (the board before PR #269) | **S1 violated** |

The whole argument rests on one modelling choice, stated in the model header: **`Label` carries no
fairness.** A person adding a label is an act TLC may leave undone forever, because that is exactly
the property in question — a design must not depend on a human act that nothing obliges a human to
take. `Comment` carries `WF`: the operator does speak, and the ticket is the record that they did.

Under that reading, L1 (`a person's act on an open issue eventually gets a worker`) is not a wish.
It is a temporal property the shipped design fails, and TLC's counterexample is the ticket:

```
State 11: <ReadComment>          the engine has read the operator's comment on the bot's issue
  known  = {"ia", "ih"}          ia is open, ia is authorized by nothing the launch reads
  board  = {"ih"}                ia is not on the board
  launched = {"ih"}              ia has no worker
State 12: Stuttering             and it stays that way forever
```

`IntakeGrant-comment` satisfies L1, L2, L3, S1, S2 and S4 in the same bounds. The safety the label
gate was written to buy survives: `IntakeGrant-nogate` is the design that loses it (S1 — a launch no
person asked for), so "delete the gate" is not the fix, and `IntakeGrant-opsoauto` is the design
that trades it deliberately (S4 — work nobody asked for, on one slot).

`IntakeGrant-comment-quiet` is the surprising one: it passes with **no notice action in the model at
all**. Granting on the human act removes the permanent hold, and L2 is about the permanent hold, so
the loud notice is not what buys liveness. Keep it anyway, for the holds this model leaves out of
bounds: a crashed worker, a spent launch budget (`TicketBudget-nofill`'s stranded ticket), a machine
with no free slot. In those states the hold is real, and a silent one is the #1796 failure again.

## The change the proof licenses

1. `src/pi/source-github.ts` — make the launch-facing predicate read the human act the engine
   already holds. `commentTriggers()` records, per thread, that a listed human spoke;
   `isAuthorizedIssue` admits an automation-authored issue when that set names it, label included.
   One predicate, so `sweepBoard()` inherits it and the ready sweep reaches the same issues.
2. Keep the gate where it earns its keep: an automation-authored issue no person spoke on stays out
   of intake. That is S1/S4, and `IntakeGrant-nogate` is the checked-in proof of what it costs.
3. The loud hold, as the belt: one notice on a held issue naming the unblock, a `held=<n>` field on
   the tick line, and a panel row. Not required by L1; required by the out-of-bounds holds above.
4. The ops lane is a **separate decision**, not a freebie: `IntakeGrant-opsoauto` proves it drains
   the queue with no human act and proves the price (S4). Adopt it only as a declared, bounded,
   receipt-gated lane, and never with auto-merge in the ungated repositories.

Tests to write with 1: a human comment on a bot-authored issue admits it at the next poll; a
bot-authored issue nobody spoke on stays out of `poll()` and `sweepBoard()`; the label path is
unchanged.
