--------------------- MODULE IntakeGrant ---------------------
(*
  Who may start a worker, and what a person sees when the answer is no.

  Mirrors src/pi/source-github.ts: isAuthorizedIssue (the gate), issueTriggers (the poll's
  admit), commentTriggers (the comment path, which carries no gate), and the launch the
  router reaches once a thread is on the board.

  Measured 2026-12-21 on agent-inbox#1796: the bot opened the issue, the operator commented
  "fix it", and 3 days later no worker had run. The gate keys on the AUTHOR
  (PI_SUPERAGENT_REQUIRE_LABEL + PI_SUPERAGENT_LABEL_REQUIRED_FOR, PR kmatzen/pi-superagent#269),
  the comment path is ungated, and policyOf admits a listed human at explicit strength — so
  the operator's words reach the engine as a trigger and the launch decision never reads them.

  The knobs select a design, and one configuration IS the shipped code:
    GrantLabel    the label grants            (shipped: the only grant an automation author gets)
    GrantComment  a listed human's comment grants   (the proposal)
    GrantAutoOps  the fleet's own ops class grants itself, on a bounded slot
  Gate is FALSE only when all three are off: that is the no-gate design, where every open
  issue enters intake as it did before PR 269.

  THE MODELLING DECISION THAT CARRIES THE PROOF: Label carries NO fairness. A person adding a
  label is an act the model may leave undone forever, because that is the property under test —
  a design must not depend on a human act that nothing obliges a human to take. Comment carries
  WF: the operator does speak, and the ticket is the record that they did.

  Leaves out: the read cursor and its crash replay (Intake.tla C3, C6), trigger dedup, the
  judge's decisions, the ticket lifecycle (Ticket.tla), the sweep's capacity rules (Sweep.tla),
  reviews, and pull requests. Bounds: three issues (two automation-authored, one human),
  two person comments, one ops slot.
*)
EXTENDS Integers, FiniteSets

CONSTANTS ia, ia2, ih, c1, c2          (* model values: issues, and the operator's comments *)
CONSTANTS GrantLabel, GrantComment, GrantAutoOps, NoticeHeld, Slots

Issues == {ia, ia2, ih}
Comments == {c1, c2}
IsAuto(i) == i = ia \/ i = ia2

(* The comment path's fixed facts: c1 on the automation issue the operator spoke on, c2 on the
   human-opened one. Both carry write access, which is what scopeOf checks. *)
CmOf(c) == [issue |-> IF c = c1 THEN ia ELSE ih]

(* ---- the design under test ---- *)

Gate == GrantLabel \/ GrantComment \/ GrantAutoOps

VARIABLES
  opened, labeled, posted,                        (* the world: issues, the label, the comments *)
  board, known, launched, running, noticed,       (* the router: intake, comment path, work, notices *)
  slotFree                                        (* the one ops slot *)

vars == <<opened, labeled, posted, board, known, launched, running, noticed, slotFree>>

(* What the code accepts as authorization, in the design the configuration selects. A human's
   own issue passes everywhere: the gate has always keyed on automation authorship. *)
Authorized(i) ==
  \/ ~Gate
  \/ ~IsAuto(i)
  \/ (GrantLabel /\ i \in labeled)
  \/ (GrantComment /\ i \in known)
  \/ GrantAutoOps

(* What a person can point at and say "this was asked for". GrantAutoOps is deliberately
   absent: an automation issue starting with no human act on it is exactly what S1 counts. *)
AskedFor(i) == ~IsAuto(i) \/ i \in labeled \/ i \in known

Unasked(i) == IsAuto(i) /\ i \notin known /\ i \notin labeled

(* Open, holding a person's act, and not launched: the state the fleet is in right now on
   agent-inbox#1796, and the state that must not be silent. *)
Held == {i \in opened : i \in known /\ i \notin launched}

Init ==
  /\ opened = {} /\ labeled = {} /\ posted = {}
  /\ board = {} /\ known = {} /\ launched = {} /\ running = {} /\ noticed = {}
  /\ slotFree = TRUE

(* ---- the world ---- *)

Open(i) ==
  /\ i \notin opened
  /\ opened' = opened \cup {i}
  /\ UNCHANGED <<labeled, posted, board, known, launched, running, noticed, slotFree>>

(* The operator speaks on an open issue. *)
Comment(c) ==
  /\ c \notin posted
  /\ CmOf(c).issue \in opened
  /\ posted' = posted \cup {c}
  /\ UNCHANGED <<opened, labeled, board, known, launched, running, noticed, slotFree>>

(* The label a person may add. It carries NO fairness, in every configuration: the proof is
   about a design that may not count on this act happening. *)
Label(i) ==
  /\ i \in opened
  /\ i \notin labeled
  /\ labeled' = labeled \cup {i}
  /\ UNCHANGED <<opened, posted, board, known, launched, running, noticed, slotFree>>

(* ---- the router ---- *)

(* issueTriggers: the poll lists the open issues, and the gate sits HERE, so an unauthorized
   issue never becomes a thread the router holds, sweeps, or can launch on. *)
Poll ==
  /\ {i \in opened : Authorized(i)} \ board # {}
  /\ board' = {i \in opened : Authorized(i)}
  /\ UNCHANGED <<opened, labeled, posted, known, launched, running, noticed, slotFree>>

(* commentTriggers: every comment the source reads becomes a trigger, with no authorization
   check anywhere in the path. `known` is the engine holding a person's act. *)
ReadComment(c) ==
  /\ c \in posted
  /\ CmOf(c).issue \notin known
  /\ known' = known \cup {CmOf(c).issue}
  /\ UNCHANGED <<opened, labeled, posted, board, launched, running, noticed, slotFree>>

(* The launch: a thread on the board, authorized, and — for an unasked automation start —
   the one ops slot. *)
Launch(i) ==
  /\ i \in board
  /\ i \notin launched
  /\ Authorized(i)
  /\ (Unasked(i) => slotFree)
  /\ launched' = launched \cup {i}
  /\ running' = IF Unasked(i) THEN running \cup {i} ELSE running
  /\ slotFree' = IF Unasked(i) THEN FALSE ELSE slotFree
  /\ UNCHANGED <<opened, labeled, posted, board, known, noticed>>

Finish(i) ==
  /\ i \in running
  /\ running' = running \ {i}
  /\ slotFree' = TRUE
  /\ UNCHANGED <<opened, labeled, posted, board, known, launched, noticed>>

(* The loud hold: the router tells a person the issue is waiting and what unblocks it.
   The shipped source has no such action, so NoticeHeld = FALSE IS that code. *)
Notice(i) ==
  /\ NoticeHeld
  /\ i \in Held
  /\ i \notin noticed
  /\ noticed' = noticed \cup {i}
  /\ UNCHANGED <<opened, labeled, posted, board, known, launched, running, slotFree>>

Terminate == UNCHANGED vars

Next ==
  \/ Terminate
  \/ \E i \in Issues : Open(i)
  \/ \E c \in Comments : Comment(c)
  \/ \E i \in Issues : Label(i)
  \/ Poll
  \/ \E c \in Comments : ReadComment(c)
  \/ \E i \in Issues : Launch(i)
  \/ \E i \in Issues : Finish(i)
  \/ \E i \in Issues : Notice(i)

Fairness ==
  /\ \A i \in Issues : WF_vars(Open(i))
  /\ \A c \in Comments : WF_vars(Comment(c)) /\ SF_vars(ReadComment(c))
  /\ SF_vars(Poll)
  /\ \A i \in Issues : SF_vars(Launch(i)) /\ SF_vars(Finish(i)) /\ SF_vars(Notice(i))

Spec == Init /\ [][Next]_vars /\ Fairness

(* ------------------------------------------------------------ the claims ---- *)

TypeOK ==
  /\ opened \in SUBSET Issues /\ labeled \in SUBSET Issues /\ posted \in SUBSET Comments
  /\ board \in SUBSET Issues /\ known \in SUBSET Issues
  /\ launched \in SUBSET Issues /\ running \in SUBSET launched
  /\ noticed \in SUBSET Issues /\ slotFree \in BOOLEAN

(* S1. Every launch traces to something a person can point at: their own issue, their label,
   or their comment. Only the no-gate design breaks it, and that is its price. *)
S1_LaunchIsAskedFor == launched \subseteq {i \in Issues : AskedFor(i)}

(* S2. The automation lane takes one slot at a time, so auto-granting it cannot fill the box. *)
S2_SlotBound == Cardinality(running) <= Slots

(* S4. Every automation-authored issue that started work has a human act ON THAT ISSUE — a label
   or a comment. This is the guarantee the label gate exists to buy, stated for the class it
   guards: the shipped gate and the comment design keep it, the auto-grant lane and the no-gate
   design trade it away, knowingly. *)
S4_NoUnaskedAutomationStart == {i \in launched : IsAuto(i)} \subseteq (known \cup labeled)

(* L1. THE CLAIM CALLED CRITICAL: a person's act on an open issue eventually gets a worker, and
   no label is owed for it. Shipped fails it, and the counterexample IS agent-inbox#1796:
   comment, no label, no worker, forever. *)
L1_IntentLeadsToWork == []<>(known \subseteq launched)

(* L2. A hold is never silent: an open issue the engine holds a person's act for, and has not
   launched, eventually says so to a person. *)
L2_NoSilentHold == []<>(Held \subseteq noticed)

(* L3. A human-opened issue never waits on a label: today's behaviour, kept by every design. *)
L3_HumanOpenNoWait == []<>({i \in opened : ~IsAuto(i)} \subseteq launched)

=====================
