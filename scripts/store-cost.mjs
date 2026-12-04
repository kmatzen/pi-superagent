// Control measurement for the beads evaluation (agent-inbox#1391 / pi-superagent#194):
// what the router's own store costs at the scale beads' trial reported (~1,200 issues),
// on this box, using the router's real SqliteRepositories (its schema and PRAGMAs).
import { DatabaseSync } from 'node:sqlite'
import { rmSync, statSync } from 'node:fs'

const N = 1200
const file = '/tmp/store-cost.db'
rmSync(file, { force: true }); rmSync(file + '-wal', { force: true }); rmSync(file + '-shm', { force: true })

const iso = (i) => new Date(Date.parse('2026-01-01T00:00:00Z') + i * 60000).toISOString()
const ticket = (i) => ({
  id: `t${i}-${'x'.repeat(8)}`, title: `Add a merge floor to link ${i} of the stack`, decisionId: `d${i}`,
  mandate: { text: 'Done when the change the ask names is in and works as stated, proved by the checks the repository defines for it, with the command and its result named in the report.', strength: 'asked', policyVersion: 1, basis: 'trigger', actor: 'kmatzen', scope: `work item ${i}`, bar: `Done when link ${i} of the stack lands with its test named.` },
  channels: [{ kind: 'github', id: `kmatzen/pi-superagent#${1000 + i}` }],
  assignments: [{ id: `a${i}`, state: i % 3 === 0 ? 'ended' : 'running', startedAt: iso(i), worker: 'herdr:1' }],
  inputs: [{ id: `i${i}`, text: 'Carry on with the mandate.', at: iso(i), human: false, delivered: true }],
  undelivered: [], follows: [{ thread: `github:pull:${2000 + i}`, own: true }],
  createdAt: iso(i), updatedAt: iso(i), origin: { triggerId: `tr${i}`, triggerIds: [`tr${i}`] },
  execution: { name: `link-${i}`, dir: `/state/jobs/${i}/worktree`, brief: 'Do the work.' },
  ...(i % 4 === 0 ? { ended: { at: iso(i), by: 'person', outcome: 'merged', reason: 'pull request merged' } } : {}),
})

// SCHEMA and PRAGMAs copied verbatim from src/pi/store.ts so this stays honest about what it measures.
const db0 = new DatabaseSync(file)
db0.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=5000;')
db0.exec(`
CREATE TABLE IF NOT EXISTS trigger (id TEXT PRIMARY KEY, value TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS disposition (id TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS thread (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ticket (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS decision (id TEXT PRIMARY KEY, thread TEXT NOT NULL, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS decision_thread ON decision (thread);
CREATE TABLE IF NOT EXISTS trigger_thread (
  thread TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, human INTEGER NOT NULL,
  PRIMARY KEY (thread, id)
);
CREATE INDEX IF NOT EXISTS trigger_thread_order ON trigger_thread (thread, at, id);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS edge (kind TEXT NOT NULL, src TEXT NOT NULL, dst TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (kind, src, dst));
`)
const repos = {
  atomic: (work) => { db0.exec('BEGIN IMMEDIATE'); try { const r = work(); db0.exec('COMMIT'); return r } catch (e) { db0.exec('ROLLBACK'); throw e } },
  tickets: {
    save: (t) => db0.prepare('INSERT INTO ticket (id, seq, value) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM ticket), ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value').run(t.id, JSON.stringify(t)),
    open: () => db0.prepare("SELECT value FROM ticket WHERE COALESCE(json_extract(value, '$.ended'), 0) = 0 ORDER BY seq").all(),
    list: () => db0.prepare('SELECT value FROM ticket ORDER BY seq').all(),
  },
  edges: { list: () => db0.prepare('SELECT value FROM edge ORDER BY seq').all() },
  close: () => db0.close(),
}
let one = 0
const t0 = performance.now()
for (let i = 0; i < N; i++) repos.atomic(() => repos.tickets.save(ticket(i)))
one = performance.now() - t0
const bytes = statSync(file).size
const openMs = (() => { const s = performance.now(); repos.tickets.open(); return performance.now() - s })()
const frontMs = (() => { const s = performance.now(); repos.tickets.list(); repos.edges.list(); return performance.now() - s })()
repos.close()

// Eight writers at once: the fleet's shape. Separate connections, the router's own PRAGMAs, BEGIN IMMEDIATE.
const conns = Array.from({ length: 8 }, () => {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY;')
  return db
})
const perWriter = []
for (const [w, db] of conns.entries()) {
  const s = performance.now()
  for (let i = 0; i < 100; i++) {
    db.exec('BEGIN IMMEDIATE')
    db.prepare('INSERT INTO ticket (id, seq, value) VALUES (?, (SELECT COALESCE(MAX(seq),0)+1 FROM ticket), ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value')
      .run(`w${w}-${i}`, JSON.stringify(ticket(w * 1000 + i)))
    db.exec('COMMIT')
  }
  perWriter.push((performance.now() - s) / 100)
}
for (const db of conns) db.close()
const bytes8 = statSync(file).size
const mb = (b) => (b / 1048576).toFixed(1)
console.log(`rows=${N}  size=${mb(bytes)}MB  single_write=${(one / N).toFixed(2)}ms  open()=${openMs.toFixed(1)}ms  list()=${frontMs.toFixed(1)}ms`)
console.log(`8 writers (800 more txns): per-write ms per connection = ${perWriter.map(m => m.toFixed(1)).join(', ')}; size=${mb(bytes8)}MB`)
rmSync(file, { force: true }); rmSync(file + '-wal', { force: true }); rmSync(file + '-shm', { force: true })
