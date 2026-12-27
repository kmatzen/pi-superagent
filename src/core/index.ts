/** Reusable proactive-agent core: model, ports, engine and in-memory repositories. */
export * from './model.ts'
export * from './ports.ts'
export { Engine, type EngineForExecutor, type EngineForMainSession, type EngineForPeople, type EngineForSettings, type EngineForSources,
  type EngineOptions, type Outcome, type ReceiveResult, type Reply, type ReplyRequest, type WorkerReport,
  type SweepCandidate, type SweepPass, type SweepResult } from './engine.ts'
export { UserError, USER_ERRORS, type UserErrorCode } from './errors.ts'
export { REASONS, reasonText, said, type Reason, type ReasonCode } from './reasons.ts'
export { passBar, statedBar } from './bar.ts'
export { MemoryRepositories } from './memory.ts'
export { canRetry, ticketStage, type TicketStage } from './stage.ts'
export { readyFront, type ReadyFrontEntry } from './front.ts'
export { routingCoverage, formatCoverage, cascadeRecord, ruleMatched, triageCounts, triageState, TRIAGE_STATES,
  type TriagePlacement,
  CASCADE_RULE, CASCADE_BOUND, CASCADE_MIN_CHARS,
  type CascadeAnswered, type CoverageRow, type CoverageReport, type CoverageVerdict, type TriageState } from './coverage.ts'
export { declineMessage, declineNoticeId, declineText, isDecline, ownerOnThread } from './declines.ts'
export { Graph } from './graph.ts'
export { Locks, lockKey, fenceKey, type LockLease, type LockStore } from './lock.ts'
export { axisGate, evaluateWakeGate, wakeGateMain, WAKE_GATE_RC,
  type AxisSpec, type FireCheck, type VerificationClaim, type WakeGateInput, type WakeGateIo, type WakeGateOptions, type WakeGateVerdict } from './wake-gate.ts'
export { key } from './ids.ts'
export { checkDependencyRowsForWrite, dependencyRowSchema, dependencyRowWriteErrors, dependencyRowDueMs,
  dependencyRowsMain, evaluateDependencyRows, validateAgainstSchema, DEPENDENCY_ROWS_RC,
  type DependencyRow, type DependencyRowsIo, type DependencyRowsVerdict, type WakeRowsInput } from './dependency-rows.ts'
