# beads as a task layer: the evaluation

*Written 2026-12-04 for [kmatzen/pi-superagent#194](https://github.com/kmatzen/pi-superagent/issues/194),
board ticket inbox#1391. This is an evaluation, not a plan: nothing here is adopted, and no code changed to write it.
It is here so the reasoning outlives the ticket.

Measured against beads `main` at `c9d5848` (2026-12-01), read from a blobless clone of
`github.com/steveyegge/beads`, and against this repository at `255c797` (2026-12-04).

**Verdict: keep beads out of the fleet. It is a good tracker for an agent that owns its own work list;
it is not a task layer for a router that hands work to workers it spawns. The three ideas worth taking
from it are already landed here, and the one that was not — a compaction pass over ended tickets — is a
weekend, not a dependency.**

## What beads does

`bd` is a Go CLI over [Dolt](https://github.com/dolthub/dolt) — a version-controlled SQL database with
cell-level merge — holding a dependency graph of issues ("beads") that agents read and write. At the
commit above: 4,240 Go files, 119 documented top-level commands, npm shim `@beads/bd@1.3.4`
(18 KB unpacked; the real thing is the Go binary and the Dolt engine it embeds).

Its loop is five verbs: `bd create` → `bd dep add` (blocks / parent-child) → `bd ready` (open, no
active blockers) → `bd update <id> --claim` (atomic claim: assignee + `in_progress`) → `bd close`, at
which point released blockers reappear in `bd ready`. Around that loop sits the part that is really its
own:

- **Storage.** Embedded by default — Dolt in-process under `.beads/embeddeddolt/`, documented as
  *single writer*. Server mode (`.beads/dolt/` plus an external `dolt sql-server`) is what the docs
  name "for multiple concurrent writers". Cross-machine sync is `bd dolt push`/`pull` against
  `refs/dolt/data` on the git remote; `.beads/issues.jsonl` is an export, explicitly "not the source of
  truth or a backup".
- **Compaction.** Closed tasks are summarised and their text folded away (`bd compact`, `bd restore`) to
  keep the agent's context window small. `bd prime` prints the workflow context plus stored memories
  (`bd remember`) for the agent that starts next.
- **Coordination primitives.** `bd gate` — async wait conditions typed `human`, `timer`, `gh:run`,
  `gh:pr`, `bead`, with waiters that get woken when a gate closes; `bd merge-slot` — an exclusive slot
  bead per rig, `metadata.holder` plus a priority-ordered `metadata.waiters` queue, "prevents monkey
  knife fights where multiple polecats race to resolve conflicts".
- **GitHub Issues sync.** `bd github sync`/`pull`/`push`, matching beads to issues by issue URL, for
  the one repository named by `github.owner` / `github.repo`.
- **Everything else.** Jira, Linear, Notion and ADO adapters, an MCP server, an experimental HTTP
  backend (`bd serve`) with a published divergence ledger, federation, formulas, mail, audit.

Two things to know before comparing. The coordination vocabulary is Gas Town's — rigs, polecats,
`gt:slot`, `routes.jsonl`, `BEADS_ACTOR` — so `bd gate` and `bd merge-slot` arrive with that model of a
fleet. And `bd gate`'s own help marks `gh:run` and `gh:pr` as *Phase 3* and `bead` gates as *Phase 4*:
the gate types a router needs most are the ones labelled as not yet there.

## What it would replace here

| beads | pi-superagent today | verdict |
| --- | --- | --- |
| `bd ready` (blocker-aware front) | `src/core/graph.ts` + `front.ts`, served at `GET /api/ready-front` and in `tickets_ready_front` (#201) | **Already ours.** Same answer, same store as the tickets. |
| `bd merge-slot` | `src/core/lock.ts` + `src/pi/merge-stack.ts` (#202) | **Already ours, and better bounded.** A lease with an `until` deadline, so a worker that died on the floor stops holding it (`PI_SUPERAGENT_MERGE_FLOOR_MIN`, default 45). `bd merge-slot` documents a holder and a release verb and no expiry. The chain rebase lock that landed after this evaluation began (`stack.ts`) rides the same lease table, which is the fourth coordination primitive taken from beads and put on our own store. |
| `--acceptance` criteria | `src/core/bar.ts`: every mandate gets a pass bar, and the accept gate refuses one with no bar to aim at (#190) | **Already ours, and stricter.** beads' `acceptance_criteria` is documented *optional* in beads' own architecture doc, its `docs/architecture/index.md` (the schema section). See the correction below. |
| `bd github sync` | `src/pi/source-github.ts`, `pulls.ts`, the intake label machinery | **Ours is wider.** beads syncs one repository per database, matched by issue URL; the router polls N repositories and the board mirrors many, and the router's contract is the human conversation, not a row that mirrors it. |
| `bd update --claim` | assignment + capacity/liveness (`docs/design-capacity-liveness.md`) | **Different job.** beads hands work to an agent that already exists and polls. The router *makes* the worker: checkout, tab, credential preflight, slot, and the reply that tells a person what happened. |
| `bd find-duplicates` | trigger-id idempotency at intake (`intake.ts:83`) plus the judge, which refuses a duplicate before a ticket exists | **Not the same job.** beads compares closed text after the fact; the router drops a repeat at the only point where it costs nothing. |
| `bd prime`, `bd remember`, `bd compact` | nothing. `pruneClosedTickets` deletes ended rows; the thread's memory is GitHub | **The real gap**, and the one worth stealing later. |
| `bd gate` (typed waits, wake the waiters) | ticket `attention` (a person), `follows` (its pull requests), quiet detection | Partially ours; beads' `gh:pr` gate is the shape we hand-code today. |

What beads would not replace is the shape of this repository: `Trigger`, `Thread`, `Decision`, `Ticket`
are four objects with four lifecycles, so a conversation can stay open after its mandate ends and a
mandate can be re-granted without reopening a thread. A bead is one row carrying title, description,
design, acceptance criteria, notes, status, assignee, dependencies and memories. Adopting beads inherits
the collapse that `docs/design-ask-vs-delivery.md` was written to analyse.

## What moving would cost

1. **A second runtime, and a daemon with it.** Go binary plus embedded Dolt, a schema-version guard
   that runs at every store open, and a documented migration protocol in which exactly one clone runs
   `bd migrate schema` and pushes while the others `bd bootstrap`. Eight to twelve workers writing at
   once is not embedded mode — the docs name embedded as single writer — so the fleet shape means
   running, securing, backing up and version-pinning a `dolt sql-server`, and the experimental HTTP
   backend's divergence ledger lists which verbs (including `bd close --claim-next`) are refused over
   the wire.
2. **A third copy of every ticket**: GitHub issue → ticket → bead, each with its own sync loop. Two of
   the three (the issue and the ticket) are already load-bearing. The bead's is the one that has to be
   debugged at 3 a.m. by the same agents that fill it.
3. **Store cost, measured.** Today, on this 4-core laptop, using the router's own schema and PRAGMAs
   (`journal_mode=WAL`, `synchronous=FULL`, `busy_timeout=5000`) at the scale #194's beads trial used:

   | | 1,200 tickets, one writer | eight writers at once |
   | --- | --- | --- |
   | this repository's store | 1.5 MB, ~0.1 ms/write, `open()` ~2 ms | 0.1–0.5 ms/write |
   | beads, as measured in #194 | 52 MB for ~1,200 issues, 1.2 s/write | 10.3 s/write |

   Read that honestly: part of the gap is the feature — Dolt keeps history and cell-level merge, this
   store keeps one JSON row per ticket and prunes closed ones. The durable part of the finding is that
   the router's arbitration cost is nowhere near its ceiling at fleet scale, so beads buys a capability
   (multi-writer, merged, replicated task state) that nothing here is short of.
4. **The engine's proof.** 55 spec files and 1,088 tests run against `src/core`, and `formal/` models
   its states in TLA+. That evidence does not follow a bead into a Dolt database.

Against that, beads' front and merge slot — the two reasons this was asked about — are 119 lines (`graph.ts` + `front.ts`)
and 129 (`lock.ts` + `merge-stack.ts`), in the store the tickets already live in.

## Recommendation

**Skip beads as the task layer. Keep the three ideas, all of which are now code here** — the pass bar
(`bar.ts`, #190), the parent/child graph and ready front (`graph.ts`/`front.ts`, #201), the merge floor
with a leased lock (`lock.ts`/`merge-stack.ts`, #202). Take one more from beads when the closed history
starts to hurt: a compaction pass that *summarises* ended tickets into the thread instead of
`pruneClosedTickets` deleting them, which is `bd compact` applied to a store that already knows when a
ticket ended and why. Do not take the store, the daemon, the rig vocabulary, or the collapse of thread
and mandate into one row.

## The one risk that would change this

**That the fleet stops being one router arbitring one SQLite file.** Every coordination primitive here —
the ready front, the merge floor's lease, the assignee — is a read-model over a store one router process
writes, and `docs/architecture.md` is exact about the reach of that: the floor works across "a second
router on the same directory", which means the same machine and the same file. A fleet spread over
machines has no shared file to arbitrate against. Then the front is a stale read, the floor is a lease on
a local file, and two routers wake the same next link. That is precisely the problem Dolt's multi-writer
server and cell-level merge exist for, and rebuilding a replicated, conflict-merging task store is not a
weekend — it is the reason beads exists.

Tripwire, so this is falsifiable and not a mood: reopen beads (or Dolt itself, which may be the cheaper of
the two) when **either** (a) routers on two machines must arbitrate the same ticket set, **or** (b) ticket
state has to be recovered from a corrupted store twice in a rolling month, **or** (c) a write against the
router's store passes ~50 ms at fleet writer count, measured the way it is measured above. Today: one
router, zero recoveries, ~0.3 ms per write at eight
writers, 0.1–0.5 across two runs.

## Method, and two corrections to #194

Reproduce the store numbers with `scripts/store-cost.mjs` (added with this document):

```sh
node scripts/store-cost.mjs   # schema + PRAGMAs copied verbatim from src/pi/store.ts; writes only to /tmp
```

beads facts above are from `main` at `c9d5848`: `README.md` (storage modes, sync, GitHub sync, schema
guard), `docs/architecture/index.md` (the bead's fields), `docs/cli-reference/{ready,merge-slot,gate,
find-duplicates,github}.md`. Read, not run: this laptop has no beads binary, and installing a Go toolchain
plus a Dolt server to re-measure a tracker this repository will not adopt is not a cheap check. The
52 MB / 1.2 s / 10.3 s figures are #194's, from a beads trial on a real machine, and are attributed as
inherited, not re-measured.

- **#194: "a task with no acceptance criteria is rejected at write time."** Not in current beads.
  `acceptance_criteria` is documented optional, and `bd create --acceptance` is a flag like the others.
  The requirement is a convention a rig can enforce, not a write-time rule of the store. The pass bar in
  `bar.ts` is stricter than beads, not a copy of a beads guarantee.
- **#194: the 0.33-against-0.5 similarity score.** The mechanism checks out — `bd find-duplicates` is
  Jaccard over tokens of title and description, default threshold 0.5, with an optional LLM pass — so
  the number is credible. The comparison was not: that is a *post-hoc report over stored text*, and the
  router's dedupe is idempotency by trigger id plus a judge that refuses before a ticket row exists.
  beads has no intake judge to compare with. The conclusion (dedupe is not a reason to move) survives;
  the evidence behind it should be read as "beads has no answer at that point in the pipeline".
