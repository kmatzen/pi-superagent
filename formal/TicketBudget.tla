------------------------------ MODULE TicketBudget ------------------------------
(* The question formal/Ticket.tla cannot answer: does EVERY ticket have liveness, forever?

   R7_OrphanGetsAWorker in Ticket.tla carries the escape clause
   `\/ Len(tickets[k].asg) = MaxAsg`, and its own comment says the code's bound is
   `REGRANT_CAP a day`. So that suite is satisfied the moment a ticket's launch budget runs
   out, and it asserts nothing about what happens afterwards. Measured 2026-12-07 04:43:31Z,
   the router's own sweep pass on the box skipped 9 tickets for exactly that reason:
   sweep.passed reasons={"rearmExhausted":9,"ticketStopped":2,...}.

   This module isolates the mechanism that decides it: a launch budget, and whether that budget
   refills. Cap is PI_SUPERAGENT_REGRANT_CAP (2). Two configurations, one property:

     Refill = FALSE  the budget is a lifetime quota  -> Liveness is FALSE
     Refill = TRUE   a day boundary restores it, as the code's per-day window does
                     (fairness on Refill is the statement that days keep passing) -> Liveness holds

   The scheduler here is eager: it never idles while budget remains, so a liveness failure can
   only come from the budget, which is what the ticket asks about. *)

EXTENDS Integers

CONSTANTS Cap, Refill

ASSUME CapAssume == Cap \in Nat /\ Cap > 0

(* ---- state ----
   state   : the ticket's lifecycle, as `state` in formal/Ticket.tla
   worker  : "run" while a worker Session holds the slot (Ticket.tla's `working`)
   asks    : "human" when the last report asked a person (Ticket.tla's asksAHuman); the ticket
             is then owed nothing by the fleet, which is the one escape Liveness grants
   launches: grants spent in the current window (REGRANT_CAP's counter) *)
VARIABLES state, worker, asks, launches

vars == <<state, worker, asks, launches>>

OwedToUs == state = "live" /\ asks # "human"

Init ==
  /\ state = "live"
  /\ worker = "none"
  /\ asks = "none"
  /\ launches = 0

(* Grant a worker: the sweep's re-grant (standingAskEntitled + regrant in extension.ts) and the
   launch that follows it. The budget guard is the code's `launchesToday < REGRANT_CAP`;
   Ticket.tla writes the same guard as Len(asg) < MaxAsg. *)
Launch ==
  /\ OwedToUs
  /\ worker = "none"
  /\ launches < Cap
  /\ worker' = "run"
  /\ launches' = launches + 1
  /\ UNCHANGED <<state, asks>>

(* The worker's turn ends with the work unfinished and nothing asked of a person: a quiet
   release, a dead Session the sweep freed, a router restart. The ticket stays live. *)
Release ==
  /\ worker = "run"
  /\ worker' = "none"
  /\ UNCHANGED <<state, asks, launches>>

(* The worker reports and the report needs a person: a blocked report, or a ready report whose
   pull request a person has not merged. Out of the fleet's hands, so out of this claim. *)
AskHuman ==
  /\ worker = "run"
  /\ asks' = "human"
  /\ UNCHANGED <<state, worker, launches>>

(* A person stops the ticket from the panel, or the repeat guard stops it: absorbing, and the
   one way a ticket leaves the fleet's obligations by force. *)
Stop ==
  /\ state = "live"
  /\ state' = "stopped"
  /\ UNCHANGED <<worker, asks, launches>>

(* A day boundary: the per-day window in REGRANT_CAP opens. Present only when Refill, and fair,
   which is the modelling of "days keep passing". *)
RefillDay ==
  /\ Refill
  /\ launches' = 0
  /\ UNCHANGED <<state, worker, asks>>

(* Stutter, so a stopped ticket is a terminal state the checker accepts rather than a deadlock. *)
Idle == UNCHANGED vars

Next ==
  \/ Idle
  \/ Launch
  \/ Release
  \/ AskHuman
  \/ Stop
  \/ RefillDay

(* Fairness is the fleet's own diligence, and nothing a person decides. WF on Launch and RefillDay says
   the sweep keeps granting and days keep passing; WF on Release says a worker's turn ends. Stop and
   AskHuman are DELIBERATE choices, so they are not fair: making them fair is what makes every stuck
   ticket vacuously live, which is the modelling trap in this question (measured on the first run, where
   WF(Stop) satisfied every liveness claim for the lifetime-budget configuration). *)
Fairness ==
  /\ WF_vars(Launch)
  /\ WF_vars(Release)
  /\ WF_vars(RefillDay)

Spec == Init /\ [][Next]_vars /\ Fairness

(* ------------------------------------------------------------------- the claims ---- *)

TypeOK ==
  /\ state \in {"live", "stopped"}
  /\ worker \in {"none", "run"}
  /\ asks \in {"none", "human"}
  /\ launches \in 0..Cap

(* N1. Unspent budget is never idle: a live ticket that owes no person and still holds grants gets a
   worker. The eager scheduler makes this the weakest claim that speaks of starvation, so a failure
   here names the budget, not a scheduler that forgot to look. *)
N1_NoIdlingWhileBudgetRemains ==
  [](OwedToUs /\ launches < Cap => <>(worker = "run" \/ state = "stopped" \/ asks = "human"))

(* Liveness. The answer to "do all tickets have liveness": always, in the end, a worker runs. No
   escape clause, so the budget's own exhaustion cannot satisfy it. *)
Liveness == []<>(worker = "run" \/ ~OwedToUs \/ state = "stopped")

(* N2. With a refill, the fleet keeps working the ticket: unspent budget is restored, so the
   ticket is never permanently out of grants. *)
N2_BudgetIsRestored == []<>(launches < Cap \/ ~OwedToUs \/ state = "stopped")

=============================================================================
