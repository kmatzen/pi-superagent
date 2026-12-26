# Thread lifecycle and mandate lifecycle: the door is an exception

*Written 2026-12-04 for [kmatzen/pi-superagent#110](https://github.com/kmatzen/pi-superagent/issues/110),
board ticket inbox#1196. This is a design-debt record, not a plan: no code changed to write it, and nothing
here is proposed for immediate merge. It is here so the reasoning, and the counts, outlive the issue.*

**Update 2026-12-26 (board inbox#2030): step 1 below is built.** `Tickets.end` records `ended.door`, derived from the
kind at that one write site, `mandateWithdrawn` reads the door, and the router's loop over stopped tickets asks the door
instead of naming a kind. `test/door-predicate.spec.ts` fails the build on any new `kind === '<act>'` comparison outside
`src/core/model.ts`, so the class cannot recur quietly. The counts, line numbers and the `kind !== 'conversation'` snippet
below are the 2026-12-04 snapshot of what it was built against; step 2 (split the axes) is still open, and so is the
`formal/Ticket.tla` side, whose guards still name the acts.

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
| `ended.by` | `stop()` / `end()` | **whose act** it was — `human`, `router`, `executor` (`src/core/model.ts:300`) |
| `ended.kind` | `stop()` | **which act** it was — `operator` (the panel), `loop` (the repeat guard), `conversation` (GitHub closed the thread) (`src/core/model.ts:311`) |
| `ended.door` | `end()`, from the kind (`stopDoor`) | **what re-asks** — `speech` (a person's next message), `timer` (a scheduled wake), `none` (a person's order reopens). Built 2026-12-26; a row written before it answers from its kind (`doorOf`) |

Nothing in the record said "the mandate stands, the thread is shut". `mandateWithdrawn`
(`src/core/model.ts:370`) reconstructed it:

```ts
ticket.ended?.outcome === 'stopped' && ticket.ended.kind !== 'conversation'
```

That one line was the whole exception: the `conversation` stop ended the *conduit*, so it withdrew nothing, and
the person who closed the issue is the one who reopens it. It reads `ended.door` now (see `doorOf`), and the exception
is the `speech` door. Every door — intake's resume, `wake`, `attachable`, `recall`, `parkedWaiting`, the owner rule,
the sweep — reads that one predicate. `docs/architecture.md:215`
lists it as a guarantee, and `formal/Ticket.tla:368` (I1) proves it.

## Current behaviour, as measured

Seven core readers go through the predicate, which is what commit `ce4f639` ("the stop record says whose act
it was, and every door reads one predicate") set out to achieve:

| Reader | Site |
| --- | --- |
| intake's resume rule | `src/core/intake.ts:117` |
| the ready sweep's pass reason | `src/core/intake.ts:178` |
| `attachable` | `src/core/tickets.ts:153` |
| `wake` | `src/core/tickets.ts:335` |
| `recall` (a timer's own wake-up) | `src/core/tickets.ts:362` |
| `followupOwners` (who decides a message) | `src/core/model.ts:100` |
| `parkedWaiting` | `src/core/model.ts:429` |

Four of the eight places that decided a door named the kind directly instead of calling it. The router's own loop
over stopped tickets reads the record — `src/pi/extension.ts:1940`, `stopped.ended?.kind !== 'conversation'` —
and the formal model names it in three guards (`formal/Ticket.tla:78`, `:272`, `:368`) plus three kind sets
(`:290`, `:340`, `:360`). The
tests are parametric tables that take a new kind as a row
(`test/core-engine.spec.ts:728`, `:771`, `:783`; `test/sqlite-engine.spec.ts:1672`, `:1681`).

The shape of the record was paid for three times before it settled:

- **2026-11-09** — absence from the open list stopped a live ticket whose issue was open all along, and the
  stopped ticket then took no comment (`src/pi/extension.ts:1877-1879`).
- **2026-11-10** — a thread's close recorded a *person's* stop, so the person who reopened the issue and
  replied met a refusal on all three doors; `#350`'s reply at 00:21:59 became an Input on a ticket nothing
  visited, and the ask died there with the label that spent it. That is the operator's
  "nobody is answering my comment" report (`test/core-engine.spec.ts:725-727`, `src/pi/extension.ts:1936-1938`).
- **2026-11-11** — the audit: `by: 'human'` recorded the router's acts, so every reader of the field had to
  know it lied (#108); `attachable()` kept the pre-door rule after intake and `wake` had learned it (#109).
  Both fixed in `ce4f639`.

## The failure mode this records

Not a defect. The cost of encoding two lifecycles in one record, in the three places it showed on 2026-12-04:

1. **The door is a comparison, not data.** *(Closed 2026-12-26 by step 1 below: the record carries `ended.door`.)*
   "Which stops have doors" lives in a `kind !== 'conversation'`
   test at five sites — two in code, three in the model. A second resumable kind is five guard edits, and one
   of the two code sites sits outside `core`, where the "one predicate is every door" comment in
   `src/core/model.ts:365` does not reach. Counted today: `src/core/model.ts:371`, `src/pi/extension.ts:1940`,
   `formal/Ticket.tla:78`, `:272`, `:368`.
2. **One expression still encodes both axes.** `intake.ts:117` is
   `trigger.human && !!ticket && !mandateWithdrawn(ticket) && !followed`: whose speech (thread), a ticket
   exists (index), the mandate stands (mandate), the thread is not context-only (thread). It is shorter than
   the four-term boolean #110 recorded, and it still interleaves the two axes. Step 1 leaves it: it is step 2's work.
3. **Consumers that read the record instead of the predicate recur.** `attachable()` was the first (#109,
   fixed); `src/pi/extension.ts:1940` was the second — it worked, and it was the class, not the bug. Two of them in
   the three weeks since the door landed. The router loop asks the door now, and the guard test makes a third one
   fail the build.

## The proposed rule, when this is taken up

Two steps, the first small and independent of the second.

1. **Make the door a property of the stop.** *(Built 2026-12-26, board inbox#2030.)* `stop()` records what its act permits —
   `ended.door: 'speech' | 'timer' | 'none'` — derived from the kind once, at the one write site, and every
   consumer reads the field. Naming a kind stops being policy: a second resumable kind is a new value in the
   union plus a row in the test tables, and zero guard edits. I1 becomes `door # "none"`, which is the fact it
   always checked.
   Built as: `Tickets.end` — the record's one write site, which `stop()` reaches through `stopDoor` — writes the door,
   `mandateWithdrawn` reads it through `doorOf`, and the router loop asks `doorOf(stopped.ended) === 'speech'`. A row
   written before the field answers from its act, so nothing migrates and nothing re-opens. The TLA side is **not**
   part of that change: `formal/Ticket.tla` still names the acts, so I1 is the remaining piece of step 1.
2. **Split the axes for real**, as [design-ask-vs-delivery.md](design-ask-vs-delivery.md) proposed for the
   ask/delivery pair (superseded there by PR #84, and never built for this pair): thread state and mandate
   state as independent fields, so `wake`, `attach`, `recall` and intake ask *"is work wanted?"* of the mandate
   and *"can this conversation still speak?"* of the thread, and neither answer is reconstructed from the
   other.

Step 1 was a half-day in `core` plus the TLA guards; the `core` half is in, the guards are not. Step 2 is the change that
 deletes the failure class, and
it is not owed until step 1 stops being enough.

## The signal that it is owed (the claim to test against)

From #110. A stop-related change that does any of these is the signal:

- adds a **second** act to the `!==` list in `mandateWithdrawn`, or a second value to `TicketStopDoor`'s opening door;
- adds a reader that special-cases one stop kind instead of asking the door — `test/door-predicate.spec.ts` fails the
  build on a `kind` compared to a stop-kind literal outside `src/core/model.ts`, so this signal now announces itself;
- touches the router's loop over stopped tickets to make it say something other than the predicate.

Measured 2026-12-04: five places decided a door by naming the kind (the predicate in `core`, one loop in the router,
three model guards), three more enumerated the kinds, and seven readers went through the predicate. After step 1
(2026-12-26): every consumer asks the door, the acts are named in `src/core/model.ts` and in `formal/Ticket.tla`
(three guards, three kind sets) only, and the guard test holds that line.

## The one risk

**The door is a safety property, and the fail-closed direction is "no door".**
`docs/architecture.md:215` promises a person's stop is final, and stops recorded before `kind` existed carry
no kind and read as withdrawn (`src/core/model.ts:367`) — deliberately, with no migration. A `door` field
derived the wrong way, or defaulted on read, re-opens a stop a person made final: a withdrawn mandate starts
answering comments and intake starts a worker on work someone stopped. So the derivation must keep the closed
reading as the default, and the change must keep the assertions that already prove the *refusals* —
`test/core-engine.spec.ts:728` and `:771` assert both directions for all three kinds. A door field that only
proves openings is how this class comes back.

Step 1 kept it: `doorOf` answers a record with no door from its act, and one with no act with nothing — so the legacy
row reads withdrawn, as before, with no migration — and `test/core-engine.spec.ts` asserts the refusal direction for
every act, for a door of `none`, and for a record with neither field.
