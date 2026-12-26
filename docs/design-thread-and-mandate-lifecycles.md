# Thread lifecycle and mandate lifecycle: the door is an exception

*Written 2026-12-04 for [kmatzen/pi-superagent#110](https://github.com/kmatzen/pi-superagent/issues/110),
board ticket inbox#1196. This is a design-debt record, not a plan: no code changed to write it, and nothing
here is proposed for immediate merge. It is here so the reasoning, and the counts, outlive the issue.*

Measured against this repository at `776efc4` (2026-12-04); re-measured at `f8f21ff` (2026-12-26) for
[matzen_adobe/agent-inbox#2121](https://github.com/matzen_adobe/agent-inbox/issues/2121), which turned the
counts below into a test: `test/stop-kind-contract.spec.ts` reads the kind set out of the model, the kind sets
out of `formal/Ticket.tla`, the sites out of `src/` and `formal/`, and the list below, and fails when they
disagree. Every code reference in this record is by name, because the line numbers in the first version had
all drifted by the second.

**The claim in one line: a ticket's `ended` record states a fact about the *thread* and a fact about the
*mandate* in the same fields, and every door is derived from that record. The condition this record was
written to watch for has arrived. Two stop kinds are exceptions now, not one: `conversation` in
`mandateWithdrawn`, and `duplicate` in `stoppedAsDuplicate`. The day the sentence below named is the day
today, and the split in "The proposed rule" is what is owed — the decision of when to take it is the
maintainer's, and this record does not schedule it.**

> The sentence this record carried from 2026-12-04 to 2026-12-26, kept because being wrong is the record's
> value: "The derivation works today because exactly one stop kind is the exception. The day a second one
> appears is the day to split the axes." It had already gone false when #2121 was filed and nothing said so.
> `duplicate` was in `TicketStopKind`, `formal/Ticket.tla`'s `TypeOK` set was not told, so the proof behind
> "a person's stop is final" quantified over a kind set the code had outgrown, and the counted list named
> lines that no longer name a kind.

## The two lifecycles, and where they cross

A thread closes when a person closes the issue. A mandate ends when the work is done, withdrawn, delivered,
or stopped. Those are two facts with two deciders, and `Tickets.stop()` writes one record for both:

| Field | Written by | What it means |
| --- | --- | --- |
| `ended.outcome` | `Tickets.end` in `src/core/tickets.ts` | how the ticket ended: `completed`, `merged`, `closed`, `dropped`, `stopped` |
| `ended.by` | `stop()` / `end()` | **whose act** it was — `human`, `router`, `executor` (`TicketEndBy`, `src/core/model.ts`) |
| `ended.kind` | `stop()` | **which act** it was — `operator` (the panel), `loop` (the repeat guard), `conversation` (GitHub closed the thread), `duplicate` (the router closed a second ticket on a thread an older live ticket owns) (`TicketStopKind`, `src/core/model.ts`) |

Nothing in the record says "the mandate stands, the thread is shut". `mandateWithdrawn`
(`src/core/model.ts`) reconstructs it:

```ts
ticket.ended?.outcome === 'stopped' && ticket.ended.kind !== 'conversation'
```

That one line is the exception the record was written about: the `conversation` stop ended the *conduit*, so
it withdrew nothing, and the person who closed the issue is the one who reopens it. Every door — intake's
resume, `wake`, `attachable`, `recall`, `parkedWaiting`, the owner rule, the sweep — reads that
reconstruction. `docs/architecture.md` lists it as a guarantee ("a person's stop is final"), and
`formal/Ticket.tla` proves it as I1.

The second carve-out is narrower and newer. `stoppedAsDuplicate` names the `duplicate` kind, and
`threadMandateWithdrawn` composes the two; intake's sweep reads *it*, so a dedupe stop closes its own
ticket's doors and leaves the thread's mandate standing — the older ticket is what the thread keeps. That is
the second axis-telling predicate, and it is why the sentence above is gone.

Every predicate here is a name a maintainer has to know, so the record lists them, and
`test/stop-kind-contract.spec.ts` fails when the code exports one the record does not:

```door-predicates
mandateWithdrawn | the door: which stops a later message may walk through. Every reader below calls this.
threadMandateWithdrawn | the thread's door: mandateWithdrawn, less the dedupe stop, which leaves the thread's mandate standing. intake's sweep alone calls this.
```

(`stoppedAsDuplicate` is the kind test `threadMandateWithdrawn` is built from, not a third door; the spec
checks it as a door site, in the list below.)

## The list, and what it costs

Seven sites decide something by naming a stop kind: four in code, three in the model. The block is the list,
and it is the count — a row per site, `file | source text | how many | what it decides`, matched against
`src/` and `formal/` by `test/stop-kind-contract.spec.ts`. A new site is a new row here in the same change.

```door-sites
src/core/tickets.ts | const by: TicketEndBy = kind === 'operator' | 1 | the write side: a person's stop records `by: human`, every router stop records `by: router`
src/core/model.ts | ticket.ended.kind === 'duplicate' | 1 | `stoppedAsDuplicate`, the dedupe carve-out on the thread axis
src/core/model.ts | ticket.ended.kind !== 'conversation' | 1 | `mandateWithdrawn`, the door
src/pi/extension.ts | stopped.ended?.kind !== 'conversation' | 1 | the router's undelivered loop, reading the record instead of calling the predicate
formal/Ticket.tla | tickets[k].stopKind = "conversation" | 2 | the model's `Deliver` and `Wake` guards
formal/Ticket.tla | tickets[k].stopKind # "conversation" | 1 | the model's I1
```

Four of them are doors, one is the write side, three are the model's reading of the same rule. The formal
model enumerates the kinds in three more places — the `StopByRouter` guard, the `kind` quantifier in `Next`,
and `TypeOK`'s `stopKind` set — and `test/stop-kind-contract.spec.ts` requires the union and `TypeOK` to be
one set and every kind in the union to be produced by a stop action, so I1 is proved over the kinds the code
can record and not over a subset it happens to have reached.

The tests that take a kind as a row are the parametric tables in `test/core-engine.spec.ts` and
`test/sqlite-engine.spec.ts`, which assert both directions of each door for `operator`, `loop` and
`conversation`. **`duplicate` has no row in those tables.** It is covered where it is decided
(`test/ready-sweep.spec.ts`, the sweep refusing a thread whose ticket was deduped) and not covered as a door
kind, so the tables are the gap this record leaves open.

## Current behaviour, as measured

Seven core readers go through the predicate, which is what commit `ce4f639` ("the stop record says whose act
it was, and every door reads one predicate") set out to achieve:

| Reader | Where |
| --- | --- |
| intake's resume rule | `receive`, `src/core/intake.ts` |
| the ready sweep's pass reason | `sweep`, `src/core/intake.ts` — through `threadMandateWithdrawn` and `stoppedAsDuplicate` |
| `attachable` | `src/core/tickets.ts` |
| `wake` | `src/core/tickets.ts` |
| `recall` (a timer's own wake-up) | `src/core/tickets.ts` |
| `followupOwners` (who decides a message) | `src/core/model.ts` |
| `parkedWaiting` | `src/core/model.ts` |

The shape of the record was paid for three times before it settled:

- **2026-11-09** — absence from the open list stopped a live ticket whose issue was open all along, and the
  stopped ticket then took no comment (`src/pi/extension.ts`).
- **2026-11-10** — a thread's close recorded a *person's* stop, so the person who reopened the issue and
  replied met a refusal on all three doors; `#350`'s reply at 00:21:59 became an Input on a ticket nothing
  visited, and the ask died there with the label that spent it. That is the operator's
  "nobody is answering my comment" report (`test/core-engine.spec.ts`, the resume and attach tables).
- **2026-11-11** — the audit: `by: 'human'` recorded the router's acts, so every reader of the field had to
  know it lied (#108); `attachable()` kept the pre-door rule after intake and `wake` had learned it (#109).
  Both fixed in `ce4f639`.

## The failure mode this records

Not a defect. The cost of encoding two lifecycles in one record, in the places it shows today:

1. **The door is a comparison, not data.** "Which stops have doors" lives in a `kind !== 'conversation'`
   test. A second resumable kind is one guard edit per site in the list above, and one of the code sites sits
   outside `core`, where the "one predicate is every door" comment on `mandateWithdrawn` does not reach.
2. **One expression still encodes both axes.** intake's resume rule is
   `trigger.human && !!ticket && !mandateWithdrawn(ticket) && !followed`: whose speech (thread), a ticket
   exists (index), the mandate stands (mandate), the thread is not context-only (thread). It is shorter than
   the four-term boolean #110 recorded, and it still interleaves the two axes.
3. **Consumers that read the record instead of the predicate recur.** `attachable()` was the first (#109,
   fixed); the router's undelivered loop in `src/pi/extension.ts` is the second, and it is alive today — it
   works, and it is the class, not the bug. A third has since appeared in a different shape:
   `threadMandateWithdrawn`, a second exported predicate that answers the mandate question *for a thread*,
   which is a real fact and not a duplicate of `mandateWithdrawn` — and it is exactly the kind of thing a
   maintainer reads the record to find.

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
   other. `threadMandateWithdrawn` is what the split looks like when it is done one predicate at a time.

Step 1 is a half-day in `core` plus the TLA guards. Step 2 is the change that deletes the failure class, and
it is not owed until step 1 stops being enough.

## The signal that it is owed (the claim to test against)

From #110, with the counts the spec now keeps. A stop-related change that does any of these is the signal:

- adds a **second** kind the door carves out, in `mandateWithdrawn` or beside it — **fired 2026-12-26:
  `duplicate` is the second kind, carved out by `stoppedAsDuplicate` and read by intake's sweep**;
- adds a reader that special-cases one stop kind instead of calling the predicate — fired once before, by
  `attachable()` (#109), and the list above is where the next one shows up;
- touches the router's undelivered loop in `src/pi/extension.ts` to make it say something other than the
  predicate.

Today: two carve-outs, in two exported predicates; seven sites decide something by naming the kind (the
door in `core`, the write side in `core`, one loop in the router, three model guards) and three more
enumerate the kinds; seven readers go through the predicate, one of them through the thread-shaped one.

## The one risk

**The door is a safety property, and the fail-closed direction is "no door".**
`docs/architecture.md` promises a person's stop is final, and stops recorded before `kind` existed carry
no kind and read as withdrawn (`mandateWithdrawn` on `kind === undefined`) — deliberately, with no
migration. A `door` field derived the wrong way, or defaulted on read, re-opens a stop a person made final: a
withdrawn mandate starts answering comments and intake starts a worker on work someone stopped. So the
derivation must keep the closed reading as the default, and the change must keep the assertions that already
prove the *refusals* — the resume and attach tables in `test/core-engine.spec.ts` assert both directions for
every kind they list. A door field that only proves openings is how this class comes back.
