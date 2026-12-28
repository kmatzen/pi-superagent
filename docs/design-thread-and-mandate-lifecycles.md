# Thread lifecycle and mandate lifecycle: the door is an exception

*Written 2026-12-04 for [kmatzen/pi-superagent#110](https://github.com/kmatzen/pi-superagent/issues/110),
board ticket inbox#1196. This is a design-debt record, not a plan: no code changed to write it, and nothing
here is proposed for immediate merge. It is here so the reasoning, and the counts, outlive the issue.*

Measured against this repository at `776efc4` (2026-12-04).

**The claim in one line: a ticket's `ended` record states a fact about the *thread* and a fact about the
*mandate* in the same fields, and every door is derived from that record. The derivation works today because
exactly one stop kind is the exception. The day a second one appears is the day to split the axes.**

## The two lifecycles, and where they cross

A thread closes when a person closes the issue. A mandate ends when the work is done, withdrawn, delivered,
or stopped. Those are two facts with two deciders, and `Tickets.stop()` writes one record for both:

| Field | Written by | What it means |
| --- | --- | --- |
| `ended.outcome` | `Tickets.end` (`src/core/tickets.ts:457`) | how the ticket ended: `completed`, `merged`, `closed`, `dropped`, `stopped` |
| `ended.by` | `stop()` / `end()` | **whose act** it was — `human`, `router`, `executor` (`src/core/model.ts:324`) |
| `ended.kind` | `stop()` | **which act** it was — `operator` (the panel), `loop` (the repeat guard), `conversation` (GitHub closed the thread) (`src/core/model.ts:334`) |

Nothing in the record says "the mandate stands, the thread is shut". `mandateWithdrawn`
(`src/core/model.ts:387`) reconstructs it:

```ts
ticket.ended?.outcome === 'stopped' && ticket.ended.kind !== 'conversation'
```

That one line is the whole exception: the `conversation` stop ended the *conduit*, so it withdrew nothing, and
the person who closed the issue is the one who reopens it. Every door — intake's resume, `wake`, `attachable`,
`recall`, `parkedWaiting`, the owner rule, the sweep — reads that reconstruction. The guarantee is
`mandateWithdrawn`'s row in `docs/architecture.md:233`, and `I1_StopAbsorbing` (`formal/Ticket.tla:368`) proves it.

## Current behaviour, as measured

Seven core readers go through the predicate, which is what commit `ce4f639` ("the stop record says whose act
it was, and every door reads one predicate") set out to achieve:

| Reader | Site |
| --- | --- |
| `resumes` (intake's resume rule) | `src/core/intake.ts:194` |
| `skipped` (the ready sweep's pass reason) | `src/core/intake.ts:76` |
| `attachable` | `src/core/tickets.ts:145` |
| `wake` | `src/core/tickets.ts:327` |
| `recall` (a timer's own wake-up) | `src/core/tickets.ts:362` |
| `followupOwners` (who decides a message) | `src/core/model.ts:100` |
| `parkedWaiting` | `src/core/model.ts:447` |

Four of the eight places that decide a door name the kind directly instead of calling it. The router's own loop
over stopped tickets reads the record — `src/pi/extension.ts:2096`, `stopped.ended?.kind !== 'conversation'` —
and the formal model names it in three guards (`stopKind` at `formal/Ticket.tla:78`, `:272`, `:368`) plus three kind sets
(`:290`, `:340`, `:360`). The
tests are parametric tables that take a new kind as a row
(`test/core-engine.spec.ts:728`, `:771`, `:783`; `test/sqlite-engine.spec.ts:1672`, `:1681`).

The shape of the record was paid for three times before it settled:

- **2026-11-09** — absence from the open list stopped a live ticket whose issue was open all along, and the
  stopped ticket then took no comment (`src/pi/extension.ts:1877-1879`).
- **2026-11-10** — a thread's close recorded a *person's* stop, so the person who reopened the issue and
  replied met a refusal on all three doors; `#350`'s reply at 00:21:59 became an Input on a ticket nothing
  visited, and the ask died there with the label that spent it. That is the operator's
  "nobody is answering my comment" report (`test/core-engine.spec.ts:725-727`, the `human` gate at `src/pi/extension.ts:1841`).
- **2026-11-11** — the audit: `by: 'human'` recorded the router's acts, so every reader of the field had to
  know it lied (#108); `attachable()` kept the pre-door rule after intake and `wake` had learned it (#109).
  Both fixed in `ce4f639`.

## The failure mode this records

Not a defect. The cost of encoding two lifecycles in one record, in the three places it shows today:

1. **The door is a comparison, not data.** "Which stops have doors" lives in a `kind !== 'conversation'`
   test at five sites — two in code, three in the model. A second resumable kind is five guard edits, and one
   of the two code sites sits outside `core`, where `mandateWithdrawn` (`src/core/model.ts:387`) does not
   reach. Counted today: `mandateWithdrawn` (`src/core/model.ts:388`), the router's own comparison of
   `stopped.ended?.kind` (`src/pi/extension.ts:2469`), and the model's guards at `stopKind` (`formal/Ticket.tla:78`, `:272`, `:368`).
2. **One expression still encodes both axes.** `resumes` at `src/core/intake.ts:194` is
   `trigger.human && !!ticket && !mandateWithdrawn(ticket) && !followed`: whose speech (thread), a ticket
   exists (index), the mandate stands (mandate), the thread is not context-only (thread). It is shorter than
   the four-term boolean #110 recorded, and it still interleaves the two axes.
3. **Consumers that read the record instead of the predicate recur.** `attachable()` was the first (#109,
   fixed); the router's `stopped.ended?.kind` at `src/pi/extension.ts:2469` is the second, and it is alive
   today — it works, and it is the class, not the bug. Two of them in the three weeks since the door landed.

## The proposed rule, when this is taken up

Two steps, the first small and independent of the second.

1. **Make the door a property of the stop.** `stop()` records what its act permits —
   `ended.door: 'speech' | 'timer' | 'none'` — derived from the kind once, at the one write site, and every
   consumer reads the field. Naming a kind stops being policy: a second resumable kind is a new value in the
   union plus a row in the test tables, and zero guard edits. I1 becomes `door # "none"`, which is the fact it
   always checked.
2. **Split the axes for real**, as [design-ask-vs-delivery.md](design-ask-vs-delivery.md) proposed for the
   ask/delivery pair (superseded there by PR #84, and never built for this pair): thread state and mandate
   state as independent fields, so `wake`, `attach`, `recall` and intake ask *"is work wanted?"* of the mandate
   and *"can this conversation still speak?"* of the thread, and neither answer is reconstructed from the
   other.

Step 1 is a half-day in `core` plus the TLA guards. Step 2 is the change that deletes the failure class, and
it is not owed until step 1 stops being enough.

## The signal that it is owed (the claim to test against)

From #110, with today's counts attached. A stop-related change that does any of these is the signal:

- adds a **second** kind to the `!==` list at `src/core/model.ts:371`;
- adds a reader that special-cases one stop kind instead of calling the predicate;
- touches `src/pi/extension.ts:1940` to make it say something other than the predicate.

Today: one exception; five places decide a door by naming the kind (the predicate in `core`, one loop in the
router, three model guards) and three more enumerate the kinds; seven readers go through the predicate.

## The one risk

**The door is a safety property, and the fail-closed direction is "no door".**
`docs/architecture.md:233`'s `mandateWithdrawn` row promises a person's stop is final, and stops recorded before
`kind` existed carry no kind and read as withdrawn by `mandateWithdrawn` (`src/core/model.ts:388`) — deliberately,
with no migration. A `door` field
derived the wrong way, or defaulted on read, re-opens a stop a person made final: a withdrawn mandate starts
answering comments and intake starts a worker on work someone stopped. So the derivation must keep the closed
reading as the default, and the change must keep the assertions that already prove the *refusals* —
`test/core-engine.spec.ts:728` and `:771` assert both directions for all three kinds. A door field that only
proves openings is how this class comes back.
