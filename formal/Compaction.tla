--------------------- MODULE Compaction ---------------------
EXTENDS Integers, FiniteSets

CONSTANTS compactionEntry, systemReprime, userMessage, toolResult   (* model values: entry kinds *)
CONSTANT FixedRule                                                  (* the shipped rule, or the fixed one *)

Kinds == {compactionEntry, systemReprime, userMessage, toolResult}

(* What the shipped guard called movement: every entry, including pi-core's own. *)
Advanced(e) == IF FixedRule THEN e = userMessage ELSE TRUE

VARIABLES
  req,        (* "none" | "pending" | "settled": the extension's request lifecycle *)
  tail,       (* entry kinds appended after the request, as the guard sees them *)
  compacted,  (* a summary covering the target exists in history *)
  compactions,(* how many summaries landed for this request: the double-compaction counter *)
  runAborted, (* the harness stopped the running turn to compact *)
  report      (* "none" | "applied" | "cancelled": what the extension tells the person *)

vars == <<req, tail, compacted, compactions, runAborted, report>>

Init ==
  /\ req = "none"
  /\ tail = {}
  /\ compacted = FALSE
  /\ compactions = 0
  /\ runAborted = FALSE
  /\ report = "none"

(* ---- the extension's request ---- *)

Request ==
  /\ req = "none"
  /\ req' = "pending" /\ tail' = {} /\ compacted' = FALSE
  /\ compactions' = compactions /\ runAborted' = FALSE /\ report' = "none"

(* ---- pi-core compacts under the extension ---- *)

HarnessCompacts ==
  /\ req = "pending"
  /\ compactions = 0
  /\ compacted' = TRUE
  /\ compactions' = compactions + 1
  /\ runAborted' = TRUE
  /\ tail' = tail \cup {compactionEntry, systemReprime}
  /\ UNCHANGED <<req, report>>

OutsideMessageArrives ==
  /\ req = "pending"
  /\ tail' = tail \cup {userMessage}
  /\ UNCHANGED <<req, compacted, compactions, runAborted, report>>

(* The extension's own result, kept in its tool step. *)
ToolResultLands ==
  /\ req = "pending"
  /\ tail' = tail \cup {toolResult}
  /\ UNCHANGED <<req, compacted, compactions, runAborted, report>>

(* The extension's own compaction lands at the settle boundary. *)
ExtensionCompacts ==
  /\ req = "pending"
  /\ compactions = 0
  /\ compacted' = TRUE
  /\ compactions' = compactions + 1
  /\ report' = "applied"
  /\ req' = "settled"
  /\ UNCHANGED <<tail, runAborted>>

(* ---- the guard, run once, at the settle boundary ---- *)

SettleCheck ==
  /\ req = "pending"
  /\ runAborted
  /\ req' = "settled"
  /\ report' =
      IF FixedRule
      THEN IF compacted THEN "applied" ELSE "cancelled"
      ELSE IF \E e \in tail : Advanced(e) THEN "cancelled" ELSE IF compacted THEN "applied" ELSE "cancelled"
  /\ UNCHANGED <<tail, compacted, compactions, runAborted>>

(* A settled request is terminal: the machine stops and the report stands. *)
Done == req = "settled" /\ UNCHANGED vars

Next ==
  \/ Done
  \/ Request
  \/ HarnessCompacts
  \/ OutsideMessageArrives
  \/ ToolResultLands
  \/ ExtensionCompacts
  \/ SettleCheck

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK ==
  /\ req \in {"none","pending","settled"}
  /\ tail \subseteq Kinds
  /\ compacted \in BOOLEAN
  /\ compactions \in 0..2
  /\ runAborted \in BOOLEAN
  /\ report \in {"none","applied","cancelled"}

(* ---- the claims ---- *)

(* C1. A cancellation is a true statement: nothing was applied. *)
C1 == report = "cancelled" => ~compacted

(* C2. "Applied" is a true statement. *)
C2 == report = "applied" => compacted

(* C3. A settled request always tells the person something. *)
C3 == req = "settled" => report # "none"

(* C4. One request compacts the history at most once, whichever machine does it. *)
C4 == compactions <= 1

(* C5. Nothing settles without the run having stopped: the guard reads history that is not still being written. *)
C5 == req = "settled" => runAborted \/ report = "applied"

=============================================================
