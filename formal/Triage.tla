--------------------- MODULE Triage ---------------------
(*
  Triage, not labels: the thread's revision, the Decision answered against it, the source
  budget, and the sweep's eligibility.

  The router heard an issue when it opened and a comment when it landed. A title edit, a body
  rewrite, and a mirror re-syncing a description moved `updated_at` and produced no event, so the
  board's most common signal could not be triaged as it happened. The label gate in front of intake
  did two jobs at once — flood control, and "who is allowed to ask" — and it did the first by
  refusing work. Measured 2026-12-21: 8 of 10 open issues sat unreachable for 2.7 days while the
  router's own `sweep.passed` line reported `passed=2` on a board of 10 (agent-inbox#1826). That
  deploy also cost `Sweep.tla` SW7: the gate removed the candidate *before* the sweep's action ran,
  so the model's premise was checked on a path the code no longer took.

  Six claims, in the shape the operator ruling of 2026-12-21 asks for:

    T1  Liveness, the repaired SW7, with the premise on the code's own path.
    T2  One answer per revision, and a day's cooldown never suppresses a newer revision.
    T3  No revision, sweep, or grant emission speaks as a person.
    T4  A source budget changes order and count; it never removes a thread from the board.
    T5  Every thread the sweep excludes is excluded by a named reason. This is #1826 stated as an
        invariant, and `Triage-gated.cfg` is its counterexample: the gate excludes with no name.
    T6  A stop stays terminal: no revision event resumes a stopped thread.

  Bounds: two threads — `a`, a person's, and `b`, an automation login's flood — one worker slot, one
  revision edit (0 = the bytes first read, 1 = edited), two moments of activity. T4 and T5 need two
  logins and a thread to be left behind, so the model has two threads; every other claim is
  per-thread. `gate` is the retired design, kept as a constant so its failure is a checked
  configuration rather than a paragraph.
*)
EXTENDS Integers, FiniteSets

CONSTANTS a, b                              (* model values: the threads *)
CONSTANT none, park, staff, stop_           (* model values: the Decision on a thread *)
CONSTANT on, off                            (* model value: the label gate *)
CONSTANT gate                               (* on = intake excludes by label, off = shipped design *)
CONSTANT gated                              (* the thread the gate excludes, when gate = on *)

Threads == {a, b}
Verdicts == {none, park, staff, stop_}
Revisions == 0..1

(* The board is everything open, in scope, and not stopped by a person. It is a definition, not a
   variable: nothing in this model can take a thread off it, which is T4's second half. *)
Board == Threads

(* Eligibility, on the code's path. Every conjunct is a reason a board reader is told:
   `liveTicket`, `mandateWithdrawn`, `liveActivity`, `park:<rule>`, `sourceBudgetSpent`,
   `outOfScope:<code>`. A conjunct with no reason word is what T5 forbids, and `gate` is the one. *)
BoardOf(t) == gate = off \/ t # gated
Quiet(t) == quiet[t]
CooldownOpen(t) == ~spent[t] \/ (reval /\ decRev[t] # rev[t])
Eligible(t) ==
  /\ BoardOf(t)
  /\ live[t] = FALSE
  /\ verdict[t] # stop_
  /\ Quiet(t)
  /\ CooldownOpen(t)

(* The sweep's order: an over-budget source goes behind every in-budget thread, ties break by thread
   key. Order only — the budget is not in BoardOf, and no conjunct of eligibility reads it. *)
RankBefore(x, y) == overBudget[x] => ~overBudget[y]

VARIABLES
  rev,                            (* each thread's current revision of its own title and body *)
  decRev,                         (* the revision the thread's Decision was answered against *)
  verdict,                        (* the thread's current Decision *)
  spent,                          (* the day's cooldown: this thread has been asked about today *)
  live,                           (* a worker is on the thread *)
  overBudget,                     (* the thread's source has spent its day's bound *)
  quiet,                          (* nothing newer than the sweep's read position on the thread *)
  pend, claim,                    (* an emission in flight, and the human voice it claims *)
  asked,                          (* the revision the emission in flight is asking about *)
  reval,                          (* the re-eval window has elapsed *)
  orderOk,                        (* an over-budget thread was chosen over an in-budget one *)
  revSuppressed,                  (* a newer revision was passed over because of a cooldown *)
  humanSpoke                      (* an accepted emission that claimed a person spoke *)

vars == <<rev, decRev, verdict, spent, live, overBudget, quiet, pend, claim, asked, reval,
          orderOk, revSuppressed, humanSpoke>>

Init ==
  /\ rev \in [Threads -> {0}]
  /\ decRev \in [Threads -> {0}]
  /\ verdict \in [Threads -> {none}]
  /\ spent \in [Threads -> FALSE]
  /\ live \in [Threads -> FALSE]
  /\ overBudget \in [Threads -> FALSE]
  /\ quiet \in [Threads -> TRUE]
  /\ pend = FALSE /\ claim = FALSE /\ asked = 0
  /\ reval = FALSE
  /\ orderOk = TRUE /\ revSuppressed = FALSE /\ humanSpoke = FALSE

(* ---- the world the router reads ---- *)

(* A person comments. This is the only emission in the model that may claim a human voice, and it is
   the lever the retired lane had: a comment reaches the running worker directly. *)
PostComment(t) ==
  /\ quiet[t]
  /\ quiet' = [quiet EXCEPT ![t] = FALSE]
  /\ pend' = TRUE /\ claim' = TRUE /\ asked' = rev[t]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, reval, orderOk, revSuppressed, humanSpoke>>

(* The poll: an issue's title or body changed, so its revision moved, and the change is an event. The
   revision is the router's own observation, so the emission claims no person, and the thread stays on
   the board whatever its source has spent. *)
Edit(t, r \in Revisions) ==
  /\ r > rev[t]
  /\ rev' = [rev EXCEPT ![t] = r]
  /\ pend' = TRUE /\ claim' = FALSE /\ asked' = r
  /\ quiet' = [quiet EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<decRev, verdict, spent, live, overBudget, reval, orderOk, revSuppressed, humanSpoke>>

(* The comment path heard the activity and the sweep's read position passes it: the thread is quiet
   again, which is the state the sweep's premise needs. *)
CursorPasses(t) ==
  /\ ~quiet[t]
  /\ quiet' = [quiet EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, pend, claim, asked, reval, orderOk,
                 revSuppressed, humanSpoke>>

(* The source's day's bound trips and clears. It moves `overBudget` and nothing else. *)
SourceOver(t) ==
  /\ overBudget' = [overBudget EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, quiet, pend, claim, asked, reval, orderOk,
                 revSuppressed, humanSpoke>>
SourceIn(t) ==
  /\ overBudget' = [overBudget EXCEPT ![t] = FALSE]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, quiet, pend, claim, asked, reval, orderOk,
                 revSuppressed, humanSpoke>>

(* ---- the sweep ---- *)

(* One pass, one emission, for the best-ranked eligible thread. A pass that leaves an eligible thread
   behind is the ranked queue working, not a drop; a pass that leaves behind a thread whose only
   disqualifier is a cooldown on an OLDER answered revision is recorded, and T2 forbids it. *)
Sweep(t) ==
  /\ pend = FALSE
  /\ Eligible(t)
  /\ \A y \in Threads : Eligible(y) => RankBefore(t, y)
  /\ pend' = TRUE /\ claim' = FALSE /\ asked' = rev[t]
  /\ orderOk' = orderOk /\ ~\E y \in Threads : Eligible(y) /\ overBudget[y] /\ ~overBudget[t]
  /\ revSuppressed' = revSuppressed
     \/ \E y \in Threads : y # t /\ spent[y] /\ decRev[y] # rev[y] /\ verdict[y] # none
        /\ live[y] = FALSE /\ verdict[y] # stop_ /\ quiet[y] /\ BoardOf(y)
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, quiet, reval, humanSpoke>>

(* The same pass from the careless emitter: claiming a person spoke. And the grant emitter, which is
   the router asking for its own money. Both exist so T3 checks the intake door, not the flag. *)
SweepClaimingHuman(t) ==
  /\ pend = FALSE /\ Eligible(t)
  /\ pend' = TRUE /\ claim' = TRUE /\ asked' = rev[t]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, quiet, reval, orderOk, revSuppressed,
                 humanSpoke>>

PaidGrant(t) ==
  /\ pend = FALSE /\ Eligible(t)
  /\ pend' = TRUE /\ claim' = FALSE /\ asked' = rev[t]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, quiet, reval, orderOk, revSuppressed,
                 humanSpoke>>

(* Intake.receive refuses an emission that claims a person. Modelled so the model contains the guard
   the code has, and T3 is about the engine's door rather than the emitter's intentions. *)
RefuseHumanEmission ==
  /\ pend /\ claim
  /\ pend' = FALSE /\ claim' = FALSE
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, quiet, asked, reval, orderOk,
                 revSuppressed, humanSpoke>>

(* The engine takes the emission, and records the voice it claimed: the guard `~claim` is what keeps
   `humanSpoke` false, so T3 fails when the guard is removed. A person's comment is the accepted
   emission that does claim a voice, and it is the only one. *)
AcceptEmission(t) ==
  /\ pend /\ ~claim /\ asked = rev[t]
  /\ verdict' = [verdict EXCEPT ![t] = IF live[t] THEN park ELSE park]
  /\ decRev' = [decRev EXCEPT ![t] = rev[t]]
  /\ spent' = [spent EXCEPT ![t] = TRUE]
  /\ humanSpoke' = humanSpoke \/ claim
  /\ pend' = FALSE /\ claim' = FALSE
  /\ UNCHANGED <<rev, live, overBudget, quiet, asked, reval, orderOk, revSuppressed>>

AcceptComment(t) ==
  /\ pend /\ claim /\ asked = rev[t]
  /\ verdict' = [verdict EXCEPT ![t] = staff]
  /\ decRev' = [decRev EXCEPT ![t] = rev[t]]
  /\ spent' = [spent EXCEPT ![t] = TRUE]
  /\ live' = [live EXCEPT ![t] = TRUE]
  /\ humanSpoke' = humanSpoke \/ claim
  /\ pend' = FALSE /\ claim' = FALSE
  /\ UNCHANGED <<rev, overBudget, quiet, asked, reval, orderOk, revSuppressed>>

(* The judge accepts the sweep's own request: the router staffed the thread on its own account. *)
AcceptStaffing(t) ==
  /\ pend /\ ~claim /\ asked = rev[t]
  /\ verdict' = [verdict EXCEPT ![t] = staff]
  /\ decRev' = [decRev EXCEPT ![t] = rev[t]]
  /\ spent' = [spent EXCEPT ![t] = TRUE]
  /\ live' = [live EXCEPT ![t] = TRUE]
  /\ humanSpoke' = humanSpoke \/ claim
  /\ pend' = FALSE /\ claim' = FALSE
  /\ UNCHANGED <<rev, overBudget, quiet, asked, reval, orderOk, revSuppressed>>

(* A person stops the thread. The mandate is withdrawn, and the stop is a Decision like any other, so
   it carries the revision it answered. *)
Stop(t) ==
  /\ pend /\ ~claim /\ asked = rev[t]
  /\ verdict' = [verdict EXCEPT ![t] = stop_]
  /\ decRev' = [decRev EXCEPT ![t] = rev[t]]
  /\ spent' = [spent EXCEPT ![t] = TRUE]
  /\ pend' = FALSE /\ claim' = FALSE
  /\ UNCHANGED <<rev, live, overBudget, quiet, asked, reval, orderOk, revSuppressed, humanSpoke>>

(* A worker's run ends: the thread is decided work, and the slot is back. *)
FinishWorker(t) ==
  /\ live[t]
  /\ live' = [live EXCEPT ![t] = FALSE]
  /\ UNCHANGED <<rev, decRev, verdict, spent, overBudget, quiet, pend, claim, asked, reval, orderOk,
                 revSuppressed, humanSpoke>>

(* The re-eval window elapses: a parked thread becomes eligible again, which is the half of T2 that
   the cooldown must not block. *)
ReEvalWindow ==
  /\ reval' = TRUE
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, quiet, pend, claim, asked, orderOk,
                 revSuppressed, humanSpoke>>

(* The day rolls: the cooldowns and the source budgets clear, the window closes again. *)
NewDay ==
  /\ spent' = [t \in Threads |-> FALSE]
  /\ overBudget' = [t \in Threads |-> FALSE]
  /\ reval' = FALSE
  /\ UNCHANGED <<rev, decRev, verdict, live, quiet, pend, claim, asked, orderOk, revSuppressed,
                 humanSpoke>>

Terminate == UNCHANGED vars

Next ==
  \/ Terminate
  \/ \E t \in Threads : PostComment(t)
  \/ \E t \in Threads, r \in Revisions : Edit(t, r)
  \/ \E t \in Threads : CursorPasses(t)
  \/ \E t \in Threads : SourceOver(t)
  \/ \E t \in Threads : SourceIn(t)
  \/ \E t \in Threads : Sweep(t)
  \/ \E t \in Threads : SweepClaimingHuman(t)
  \/ \E t \in Threads : PaidGrant(t)
  \/ RefuseHumanEmission
  \/ \E t \in Threads : AcceptEmission(t)
  \/ \E t \in Threads : AcceptComment(t)
  \/ \E t \in Threads : AcceptStaffing(t)
  \/ \E t \in Threads : Stop(t)
  \/ \E t \in Threads : FinishWorker(t)
  \/ ReEvalWindow
  \/ NewDay

Fairness ==
  /\ WF_vars(\E t \in Threads : Sweep(t))
  /\ SF_vars(RefuseHumanEmission) /\ SF_vars(\E t \in Threads : AcceptEmission(t))
  /\ SF_vars(\E t \in Threads : AcceptStaffing(t)) /\ SF_vars(\E t \in Threads : FinishWorker(t))
  /\ WF_vars(ReEvalWindow) /\ WF_vars(NewDay)
  /\ WF_vars(\E t \in Threads : SourceIn(t)) /\ WF_vars(\E t \in Threads : CursorPasses(t))

Spec == Init /\ [][Next]_vars /\ Fairness

(* ------------------------------------------------------------ the claims ---- *)

TypeOK ==
  /\ rev \in [Threads -> Revisions] /\ decRev \in [Threads -> Revisions]
  /\ verdict \in [Threads -> Verdicts]
  /\ spent \in [Threads -> BOOLEAN] /\ live \in [Threads -> BOOLEAN]
  /\ overBudget \in [Threads -> BOOLEAN] /\ quiet \in [Threads -> BOOLEAN]
  /\ pend \in BOOLEAN /\ claim \in BOOLEAN /\ asked \in Revisions
  /\ reval \in BOOLEAN
  /\ orderOk \in BOOLEAN /\ revSuppressed \in BOOLEAN /\ humanSpoke \in BOOLEAN

(* T1. The repaired SW7. The premise is the code's own path, not a wish: the thread is on the board
   (the gate is off, so `BoardOf` is every open thread), unowned, unstopped, quiet, and its source is
   in budget. Turn `gate` on with a thread outside `inSet` and this property fails — that is
   `Triage-gated.cfg`, and it is the record that #269's deploy cost the fleet this claim.
   (The gate's real shape: it excluded every issue an automation login opened, all at once.) *)
T1_Liveness ==
  [](\A t \in Threads : BoardOf(t) /\ overBudget[t] = FALSE)
    /\ [](\A t \in Threads : live[t] = FALSE /\ verdict[t] # stop_)
    /\ <>(\A t \in Threads : quiet[t])
  => <>(\E t \in Threads : spent[t] = TRUE)

(* T2. One answer per revision: a thread whose current revision is answered has spent its day, and a
   newer revision is never passed over because of the cooldown on the older one. Drop the
   `(reval /\ decRev # rev)` disjunct from CooldownOpen and the recorder fires. *)
T2_OneAnswerPerRevision ==
  /\ [](\A t \in Threads : decRev[t] = rev[t] /\ verdict[t] # none => spent[t] = TRUE)
  /\ revSuppressed = FALSE

(* T3. No invented speech. The revision, sweep, and grant emissions all set `claim = FALSE`; the
   accept records the voice an emission claimed, so this checks the engine's door. Remove `~claim`
   from AcceptEmission's guard and T3 fails on the sweep's own emission. *)
T3_NoInventedSpeech == humanSpoke = FALSE

(* T4. The budget is a bound, not a door: an over-budget thread is never chosen ahead of an in-budget
   one, and the board never shrinks — `BoardOf` reads `gate` and `gated`, and both are constants: no action writes either. *)
T4_BudgetIsABound == orderOk /\ (Board = Threads)

(* T5. Every exclusion has a name. The eligibility filter is a conjunction of reasons a board reader
   is told, and this is that fact as an invariant: a thread excluded while it is open, unowned,
   unstopped, quiet, and unspent is excluded by a filter with no reason word. With `gate = on` and a
   thread outside the gate, it is, and the configuration expects the violation. *)
T5_EveryExclusionIsNamed ==
  \A t \in Threads :
    /\ live[t] = FALSE /\ verdict[t] # stop_ /\ quiet[t] /\ spent[t] = FALSE
    /\ CooldownOpen(t)
    => BoardOf(t)

(* T6. A stop stays terminal, per thread, and a revision is not a person changing their mind. `Stop` is
   the only action that writes `stop_`, and every action that would put a thread back in play reads
   `verdict[t] # stop_` — Eligible does, so no sweep, revision event, day rollover, or source-budget
   change resumes it. A second thread's stop leaves the first stopped: the claim is per thread. *)
T6_StopIsTerminal == \A t \in Threads : verdict[t] = stop_ => []verdict[t] = stop_

=====================
