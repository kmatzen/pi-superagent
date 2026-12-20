--------------------- MODULE GoalLifecycle ---------------------
(* One goal, one run at a time, and the abort that ends a run has exactly three causes. Detail: docs/formal-verification.md#goal-lifecycle. *)
EXTENDS Integers, FiniteSets

CONSTANT limit          (* model value: the autonomous-run allowance *)
CONSTANT FixedRule      (* the shipped attribution, or the fixed one *)
Statuses == {"active", "pausedUser", "pausedAgent", "complete"}
Causes == {"none", "user", "compaction", "provider"}

(* `latch` is the model's name for the fact the fix keys on: a compaction started inside this run, so this run's abort is mechanical. *)
VARIABLES
  status, stopReason, autoContinue, runActive, latch,
  armed, userActed, cause, used, resumed, prevStatus, settledFlag

vars == <<status, stopReason, autoContinue, runActive, latch, armed, userActed, cause, used, resumed, prevStatus, settledFlag>>

Init ==
  /\ status = "active"
  /\ stopReason = "none"
  /\ autoContinue = TRUE
  /\ runActive = FALSE
  /\ latch = FALSE
  /\ armed = TRUE
  /\ userActed = FALSE
  /\ cause = "none"
  /\ used = 0
  /\ resumed = FALSE
  /\ prevStatus = "active"
  /\ settledFlag = FALSE

(* The scheduler spends an allowance on a run. *)
Claim ==
  /\ status = "active" /\ armed /\ ~runActive /\ used < limit
  /\ armed' = FALSE
  /\ runActive' = TRUE
  /\ used' = used + 1
  /\ latch' = FALSE /\ userActed' = FALSE /\ cause' = "none" /\ resumed' = FALSE
  /\ prevStatus' = status
  /\ settledFlag' = FALSE
  /\ UNCHANGED <<status, stopReason, autoContinue, settledFlag>>

(* A compaction begins inside the run, and pi stops this turn to write the summary. *)
CompactionStarts ==
  /\ runActive /\ latch' = TRUE
  /\ prevStatus' = status
  /\ UNCHANGED <<status, stopReason, autoContinue, runActive, armed, userActed, cause, used, resumed, settledFlag>>

(* The person presses Escape: the run stops by their hand. *)
Escape ==
  /\ runActive
  /\ runActive' = FALSE /\ userActed' = TRUE /\ cause' = "user"
  /\ prevStatus' = status
  /\ UNCHANGED <<status, stopReason, autoContinue, latch, armed, used, resumed, settledFlag>>

(* The provider drops the run: nobody in this model chose it. *)
ProviderAbort ==
  /\ runActive /\ ~latch
  /\ runActive' = FALSE /\ cause' = "provider"
  /\ prevStatus' = status
  /\ UNCHANGED <<status, stopReason, autoContinue, latch, armed, userActed, used, resumed, settledFlag>>

(* The work finished on its own: the run ends with nothing to attribute. *)
RunCompletes ==
  /\ runActive
  /\ runActive' = FALSE /\ cause' = "none"
  /\ prevStatus' = status
  /\ UNCHANGED <<status, stopReason, autoContinue, latch, armed, userActed, used, resumed, settledFlag>>

Settle ==
  /\ ~runActive
  /\ latch' = FALSE
  /\ status = "active"
  /\ prevStatus' = status
  /\ settledFlag' = TRUE
  /\ IF FixedRule
     THEN CASE cause = "user" -> status' = "pausedUser" /\ stopReason' = "user" /\ autoContinue' = FALSE /\ armed' = FALSE
            [] cause = "compaction" -> status' = "active" /\ armed' = TRUE /\ stopReason' = "none" /\ autoContinue' = autoContinue
            [] cause = "provider" -> status' = "active" /\ armed' = TRUE /\ stopReason' = stopReason /\ autoContinue' = autoContinue
            [] cause = "none" -> status' = "active" /\ armed' = TRUE /\ stopReason' = stopReason /\ autoContinue' = autoContinue
     ELSE CASE cause = "user" -> status' = "pausedUser" /\ stopReason' = "user" /\ autoContinue' = FALSE /\ armed' = FALSE
            [] cause \in {"compaction", "provider"} -> status' = "pausedUser" /\ stopReason' = "user" /\ autoContinue' = FALSE /\ armed' = FALSE
            [] cause = "none" -> status' = "active" /\ armed' = TRUE /\ stopReason' = stopReason /\ autoContinue' = autoContinue
  /\ UNCHANGED <<runActive, userActed, cause, used, resumed>>

(* The person resumes: the period renews and the scheduler may run again. *)
Resume ==
  /\ status \in {"pausedUser", "pausedAgent"}
  /\ status' = "active" /\ stopReason' = "none" /\ autoContinue' = TRUE
  /\ armed' = TRUE /\ used' = 0 /\ latch' = FALSE /\ userActed' = FALSE /\ cause' = "none"
  /\ resumed' = TRUE /\ runActive' = FALSE /\ prevStatus' = status /\ settledFlag' = FALSE

(* The allowance runs out: the scheduler pauses the goal itself. *)
AllowanceOut ==
  /\ status = "active" /\ used = limit /\ ~runActive
  /\ status' = "pausedAgent" /\ stopReason' = "agent" /\ autoContinue' = FALSE /\ armed' = FALSE
  /\ prevStatus' = status
  /\ UNCHANGED <<runActive, latch, armed, userActed, cause, used, resumed, settledFlag>>

Done == status = "complete" /\ UNCHANGED vars

Next ==
  \/ Done
  \/ Claim
  \/ CompactionStarts
  \/ Escape
  \/ ProviderAbort
  \/ RunCompletes
  \/ Settle
  \/ Resume
  \/ AllowanceOut

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK ==
  /\ status \in Statuses
  /\ stopReason \in {"none", "user", "agent"}
  /\ autoContinue \in BOOLEAN
  /\ runActive \in BOOLEAN
  /\ latch \in BOOLEAN
  /\ armed \in BOOLEAN
  /\ userActed \in BOOLEAN
  /\ cause \in Causes
  /\ used \in 0..limit
  /\ resumed \in BOOLEAN
  /\ prevStatus \in Statuses
  /\ settledFlag \in BOOLEAN

(* C1. The record blames a person only when a person acted in this run. *)
C1 == stopReason = "user" => userActed

(* C2. A settled run that leaves the goal active leaves a continuation armed: no strand. *)
C2 == (settledFlag /\ status = "active") => armed

(* C3. A paused goal never keeps the belief that it may continue on its own. *)
C3 == status \in {"pausedUser", "pausedAgent"} => ~autoContinue

(* C4. The allowance is a bound, not a suggestion. *)
C4 == used <= limit

(* C5. Only Resume brings a paused goal back. *)
C5 == (prevStatus \in {"pausedUser", "pausedAgent"} /\ status = "active") => resumed

(* C6. A user pause records the user's own act as its cause. *)
C6 == status = "pausedUser" => cause = "user"

=============================================================
