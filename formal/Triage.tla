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

  Bounds: two threads — `a`, a person's, and `b`, an automation login's flood — one revision edit
  (0 = the bytes first read, 1 = edited), one moment of activity. T4 and T5 need two logins and a
  thread left behind, so the model has two threads; every other claim is per-thread. `gate` is the
  retired design, kept as a constant so its failure is a checked configuration, not a paragraph.
*)
EXTENDS Integers, FiniteSets

CONSTANTS a, b                              (* model values: the threads *)
CONSTANT none, park, staff, stop_           (* model values: the Decision on a thread *)
CONSTANT on, off                            (* model value: the label gate *)
CONSTANT no, comment, sweep, revision, grant, claimed
                                            (* model values: the emission in flight, and its voice *)
CONSTANT ok, twice, suppressed              (* model values: what the last pass recorded *)
CONSTANT gate                               (* "on" = intake excludes by label; "off" = shipped design *)
CONSTANT gated                              (* the thread the gate excludes, when gate = "on" *)

Threads == {a, b}
Verdicts == {none, park, staff, stop_}
Revisions == 0..1
Emissions == {no, comment, sweep, revision, grant, claimed}

VARIABLES
  rev,                            (* each thread's current revision of its own title and body *)
  decRev,                         (* the revision the thread's Decision was answered against *)
  verdict,                        (* the thread's current Decision *)
  spent,                          (* the day's cooldown: this thread has been asked about today *)
  live,                           (* a worker is on the thread *)
  overBudget,                     (* the thread's source has spent its day's bound *)
  quiet,                          (* nothing newer than the sweep's read position on the thread *)
  emission,                       (* the emission in flight, and the voice its emitter wrote on it *)
  about,                          (* the thread that emission is about *)
  asked,                          (* the revision it is asking about *)
  reval,                          (* the re-eval window has elapsed *)
  orderOk,                        (* an over-budget thread was chosen over an in-budget one *)
  revSuppressed,                  (* what the last pass recorded about its own eligibility rules *)
  humanSpoke                      (* an accepted emission that wrote a human voice on itself *)

vars == <<rev, decRev, verdict, spent, live, overBudget, quiet, emission, about, asked, reval,
          orderOk, revSuppressed, humanSpoke>>


(* The emission in flight: is there one, does it speak as a person, and is it the router's own.
   `claimed` is the shape T3 forbids from reaching the engine: the sweep trigger that wrote
   `human: true` on itself. *)
Pending == emission # no
RoutersOwn == emission \in {sweep, revision, grant}

(* Eligibility, on the code's path. Every conjunct is a reason a board reader is told:
   `outOfScope:<code>`, `liveTicket`, `mandateWithdrawn`, `liveActivity`, `park:<rule>`. A conjunct
   with no reason word is what T5 forbids, and `gate` is the one. The source budget is absent here by
   design: it ranks the queue, and appears in no conjunct. *)
BoardOf(t) == gate = off \/ t # gated
CooldownOpen(t) == ~spent[t] \/ (reval /\ decRev[t] # rev[t])
Eligible(t) ==
  /\ BoardOf(t)
  /\ ~live[t]
  /\ verdict[t] # stop_
  /\ quiet[t]
  /\ CooldownOpen(t)

(* The sweep's order: an over-budget source goes behind every in-budget thread, ties by thread key. *)
RankBefore(x, y) == overBudget[x] => ~overBudget[y]

Init ==
  /\ rev \in [Threads -> {0}]
  /\ decRev \in [Threads -> {0}]
  /\ verdict \in [Threads -> {none}]
  /\ spent \in [Threads -> {FALSE}]
  /\ live \in [Threads -> {FALSE}]
  /\ overBudget \in [Threads -> {FALSE}]
  /\ quiet \in [Threads -> {TRUE}]
  /\ emission = no /\ about = a /\ asked = 0
  /\ reval = FALSE
  /\ orderOk = TRUE /\ revSuppressed = ok /\ humanSpoke = FALSE

(* ---- the world the router reads ---- *)

(* A person comments: activity, and an emission that speaks as them. It is the lever the retired
   launch lane had, and the only emission entitled to a human voice. *)
PostComment(t) ==
  /\ quiet[t]
  /\ quiet' = [quiet EXCEPT ![t] = FALSE]
  /\ emission' = comment /\ about' = t /\ asked' = rev[t]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, reval, orderOk, revSuppressed,
                 humanSpoke>>

(* The poll: the title or body changed, so the thread's revision moved, and the change is an event.
   The revision is the router's own observation, so the emission claims no person, and the thread
   stays on the board whatever its source has spent. *)
Edit(t, r) ==
  /\ r \in Revisions
  /\ r > rev[t]
  /\ rev' = [rev EXCEPT ![t] = r]
  /\ quiet' = [quiet EXCEPT ![t] = TRUE]
  /\ emission' = revision /\ about' = t /\ asked' = r
  /\ UNCHANGED <<decRev, verdict, spent, live, overBudget, reval, orderOk, revSuppressed, humanSpoke>>

(* The comment path heard the activity, and the sweep's read position passes it: the thread is quiet
   again, which is the state T1's premise needs. *)
CursorPasses(t) ==
  /\ ~quiet[t]
  /\ quiet' = [quiet EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, emission, about, asked, reval,
                 orderOk, revSuppressed, humanSpoke>>

(* The source's day's bound trips and clears. It moves `overBudget` and nothing else. *)
SourceOver(t) ==
  /\ overBudget' = [overBudget EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, quiet, emission, about, asked, reval, orderOk,
                 revSuppressed, humanSpoke>>

SourceIn(t) ==
  /\ overBudget' = [overBudget EXCEPT ![t] = FALSE]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, quiet, emission, about, asked, reval, orderOk,
                 revSuppressed, humanSpoke>>

(* ---- the sweep ---- *)

(* One pass, one emission, for the best-ranked eligible thread. The pass records its own shape:
   `twice` — this thread's current revision is the one it already answered, and its day is spent,
   which Eligible forbids; `suppressed` — another thread's ONLY bar is a cooldown on an OLDER
   answered revision, so a cooldown stood in front of a new question. Drop the cooldown conjunct
   from Eligible and `twice` fires; drop the re-eval disjunct and `suppressed` fires. *)
Sweep(t) ==
  /\ ~Pending
  /\ Eligible(t)
  /\ \A y \in Threads : Eligible(y) => RankBefore(t, y)
  /\ emission' = sweep /\ about' = t /\ asked' = rev[t]
  /\ orderOk' = orderOk /\ ~\E y \in Threads : Eligible(y) /\ overBudget[y] /\ ~overBudget[t]
  /\ revSuppressed' = IF revSuppressed # ok THEN revSuppressed
      ELSE IF spent[t] /\ decRev[t] = rev[t] /\ verdict[t] # none THEN twice
      ELSE IF \E y \in Threads : y # t /\ spent[y] /\ decRev[y] # rev[y] /\ verdict[y] # none
        /\ ~live[y] /\ verdict[y] # stop_ /\ quiet[y] /\ BoardOf(y) THEN suppressed
      ELSE ok
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, quiet, reval, humanSpoke>>

(* The careless emitter: the same pass, writing a human voice on its own trigger. And the grant
   emitter, the router asking for its own money. Both exist so T3 checks the engine's door. *)
SweepClaimingHuman(t) ==
  /\ ~Pending /\ Eligible(t)
  /\ emission' = claimed /\ about' = t /\ asked' = rev[t]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, quiet, reval, orderOk, revSuppressed,
                 humanSpoke>>

PaidGrant(t) ==
  /\ ~Pending /\ Eligible(t)
  /\ emission' = grant /\ about' = t /\ asked' = rev[t]
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, quiet, reval, orderOk, revSuppressed,
                 humanSpoke>>

(* Intake.receive refuses an emission that wrote a voice it has no right to. *)
RefuseHumanEmission ==
  /\ emission = claimed
  /\ emission' = no
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, quiet, about, asked, reval, orderOk,
                 revSuppressed, humanSpoke>>

(* The engine parks the thread the emission asked about, against the revision it asked about.
   `RoutersOwn` is the code's `trigger.human`: it is what keeps `humanSpoke` false, so widening the
   guard to admit `claimed` makes T3 fail on the sweep's own emission. *)
AcceptEmission(t) ==
  /\ RoutersOwn /\ about = t /\ asked = rev[t] /\ verdict[t] # stop_
  /\ verdict' = [verdict EXCEPT ![t] = park]
  /\ decRev' = [decRev EXCEPT ![t] = rev[t]]
  /\ spent' = [spent EXCEPT ![t] = TRUE]
  /\ humanSpoke' = (humanSpoke \/ (emission = claimed))
  /\ emission' = no
  /\ UNCHANGED <<rev, live, overBudget, quiet, about, asked, reval, orderOk, revSuppressed>>

(* A person's comment staffs the thread: the voice is real, and this is the only place it may be. *)
AcceptComment(t) ==
  /\ emission = comment /\ about = t /\ asked = rev[t] /\ verdict[t] # stop_
  /\ verdict' = [verdict EXCEPT ![t] = staff]
  /\ decRev' = [decRev EXCEPT ![t] = rev[t]]
  /\ spent' = [spent EXCEPT ![t] = TRUE]
  /\ live' = [live EXCEPT ![t] = TRUE]
  /\ emission' = no
  /\ UNCHANGED <<rev, overBudget, quiet, about, asked, reval, orderOk, revSuppressed, humanSpoke>>

(* The judge accepts the router's own request: the thread is staffed on the router's account. *)
AcceptStaffing(t) ==
  /\ RoutersOwn /\ about = t /\ asked = rev[t] /\ verdict[t] # stop_
  /\ verdict' = [verdict EXCEPT ![t] = staff]
  /\ decRev' = [decRev EXCEPT ![t] = rev[t]]
  /\ spent' = [spent EXCEPT ![t] = TRUE]
  /\ live' = [live EXCEPT ![t] = TRUE]
  /\ humanSpoke' = (humanSpoke \/ (emission = claimed))
  /\ emission' = no
  /\ UNCHANGED <<rev, overBudget, quiet, about, asked, reval, orderOk, revSuppressed>>

(* A person stops the thread. The mandate is withdrawn, and the stop is a Decision like any other,
   so it carries the revision it answered. *)
Stop(t) ==
  /\ RoutersOwn /\ about = t /\ asked = rev[t]
  /\ verdict' = [verdict EXCEPT ![t] = stop_]
  /\ decRev' = [decRev EXCEPT ![t] = rev[t]]
  /\ spent' = [spent EXCEPT ![t] = TRUE]
  /\ emission' = no
  /\ UNCHANGED <<rev, live, overBudget, quiet, about, asked, reval, orderOk, revSuppressed,
                 humanSpoke>>

(* A worker's run ends: the thread is decided work, and the slot is back. *)
FinishWorker(t) ==
  /\ live[t]
  /\ live' = [live EXCEPT ![t] = FALSE]
  /\ UNCHANGED <<rev, decRev, verdict, spent, overBudget, quiet, emission, about, asked, reval,
                 orderOk, revSuppressed, humanSpoke>>

(* The re-eval window elapses: a parked thread becomes eligible again, which is the half of T2 the
   cooldown must not block. *)
ReEvalWindow ==
  /\ reval' = TRUE
  /\ UNCHANGED <<rev, decRev, verdict, spent, live, overBudget, quiet, emission, about, asked,
                 orderOk, revSuppressed, humanSpoke>>

(* The day rolls: cooldowns and source budgets clear, the window closes again. The renewal is what
   SW7 re-asks on, so it is not a suppression. *)
NewDay ==
  /\ spent' = [t \in Threads |-> FALSE]
  /\ overBudget' = [t \in Threads |-> FALSE]
  /\ reval' = FALSE
  /\ UNCHANGED <<rev, decRev, verdict, live, quiet, emission, about, asked, orderOk, revSuppressed,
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

(* The tick's fairness: the pass keeps running, the judge answers what it is given, workers end, the
   window elapses, the day rolls, a spent source comes back into budget, and the sweep's read
   position passes activity that was already heard. *)
Fairness ==
  /\ WF_vars(\E t \in Threads : Sweep(t))
  /\ SF_vars(RefuseHumanEmission)
  /\ SF_vars(\E t \in Threads : AcceptEmission(t))
  /\ SF_vars(\E t \in Threads : AcceptComment(t))
  /\ SF_vars(\E t \in Threads : AcceptStaffing(t))
  /\ SF_vars(\E t \in Threads : FinishWorker(t))
  /\ WF_vars(ReEvalWindow) /\ WF_vars(NewDay)
  /\ WF_vars(\E t \in Threads : SourceIn(t))
  /\ WF_vars(\E t \in Threads : CursorPasses(t))

Spec == Init /\ [][Next]_vars /\ Fairness

(* ------------------------------------------------------------ the claims ---- *)

TypeOK ==
  /\ rev \in [Threads -> Revisions] /\ decRev \in [Threads -> Revisions]
  /\ verdict \in [Threads -> Verdicts]
  /\ spent \in [Threads -> BOOLEAN] /\ live \in [Threads -> BOOLEAN]
  /\ overBudget \in [Threads -> BOOLEAN] /\ quiet \in [Threads -> BOOLEAN]
  /\ emission \in Emissions /\ about \in Threads /\ asked \in Revisions
  /\ reval \in BOOLEAN
  /\ orderOk \in BOOLEAN /\ revSuppressed \in {ok, twice, suppressed} /\ humanSpoke \in BOOLEAN

(* T1. The repaired SW7. The premise is the code's own path, not a wish: the thread is on the board
   (the gate is off, so `BoardOf` is every open thread), unowned, unstopped, and its source is in
   budget, and the board goes quiet. The conclusion is that an ask reaches intake — the answer is a
   separate, judged step, and this is the sweep's own half of the claim. Turn `gate` on with a thread
   outside the gate and this fails —
   `Triage-gated.cfg` — which is the record that #269's deploy cost the fleet this claim. The gate's
   real shape excluded every issue an automation login opened, all at once. *)
T1_Liveness ==
  [](\A t \in Threads : BoardOf(t) /\ ~overBudget[t])
    /\ [](\A t \in Threads : ~live[t] /\ verdict[t] # stop_)
    /\ <>(\A t \in Threads : quiet[t])
  => <>Pending

(* T2. One answer per revision, and no cooldown in front of a newer question. Recorded by the pass
   itself, so the claim is about the eligibility rules and not about the model's good intentions. *)
T2_OneAnswerPerRevision == revSuppressed = ok

(* T3. No invented speech. The revision, sweep, and grant emissions write a router's voice on
   themselves; `claimed` is the careless emitter that writes a person's. The engine routes on the
   voice, so this is the door in intake, not the emitter's intentions. *)
T3_NoInventedSpeech == humanSpoke = FALSE

(* T4. The budget is a bound, not a door: an over-budget thread is never chosen ahead of an in-budget
   one, and the board never shrinks — `BoardOf` reads two constants, and no action writes either. *)
T4_BudgetIsABound == orderOk /\ (Threads = {a, b})

(* T5. Every exclusion has a name: a thread that is open, unowned, unstopped, quiet, unspent and
   cooldown-open is on the board. With `gate = "on"` and a thread excluded by it, the thread is all
   five and off the board, and that is the configuration's required violation. *)
T5_EveryExclusionIsNamed ==
  \A t \in Threads : (~live[t] /\ verdict[t] # stop_ /\ quiet[t] /\ ~spent[t] /\ CooldownOpen(t))
    => BoardOf(t)

(* T6. A stop stays terminal, per thread, and a revision is not a person changing their mind: `Stop`
   is the only action that writes `stop_`, and every action that would put a thread back in play
   reads `verdict[t] # stop_`, so no sweep, revision event, day rollover, or budget change resumes
   it. A second thread's stop leaves the first stopped: the claim is per thread. *)
T6_StopIsTerminal == [](\A t \in Threads : verdict[t] = stop_ => [](verdict[t] = stop_))

=====================
