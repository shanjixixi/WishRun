// Deterministic lifecycle state machine for infinite-code task cards (zero external dependencies).

export const TODO_PHASES = Object.freeze([
  'todo',
  'queued',
  'confirm',
  'building',
  'reviewing',
  'merging',
  'review',
  'failed',
  'done',
  'closed',
])

const PHASE_SET = new Set(TODO_PHASES)

export const TODO_TRANSITIONS = Object.freeze({
  todo: Object.freeze({
    ENQUEUE: 'queued',
    START_BUILD: 'building',
    PLAN_READY: 'confirm',
    ASK_QUESTION: 'confirm',
    COMPLETE: 'done',
    CLOSE: 'closed',
  }),
  queued: Object.freeze({
    START_BUILD: 'building',
    ASK_QUESTION: 'confirm',
    CANCEL: 'todo',
    CLOSE: 'closed',
  }),
  confirm: Object.freeze({
    ENQUEUE: 'queued',
    CONFIRM_PLAN: 'building',
    ANSWER_QUESTION: 'building',
    ANSWER_AT_GATE: 'review',
    START_BUILD: 'building',
    REQUEST_CHANGES: 'building',
    CANCEL: 'todo',
    CLOSE: 'closed',
  }),
  building: Object.freeze({
    ASK_QUESTION: 'confirm',
    PLAN_READY: 'confirm',
    BUILD_COMPLETED: 'review',
    START_REVIEW: 'reviewing',
    BUILD_FAILED: 'failed',
    CANCEL: 'todo',
    CLOSE: 'closed',
  }),
  reviewing: Object.freeze({
    REVIEW_APPROVED: 'review',
    REVIEW_CHANGES_REQUESTED: 'review',
    REQUEST_CHANGES: 'building',
    ASK_QUESTION: 'confirm',
    BUILD_FAILED: 'failed',
    CANCEL: 'review',
    CLOSE: 'closed',
  }),
  merging: Object.freeze({
    MERGE_COMPLETED: 'done',
    APPROVE_MERGE: 'done',
    MERGE_FAILED: 'failed',
    BUILD_FAILED: 'failed',
    CANCEL: 'review',
  }),
  review: Object.freeze({
    ENQUEUE: 'queued',
    START_REVIEW: 'reviewing',
    START_MERGE: 'merging',
    APPROVE_MERGE: 'done',
    COMPLETE: 'done',
    REQUEST_CHANGES: 'building',
    START_BUILD: 'building',
    ASK_QUESTION: 'confirm',
    CLOSE: 'closed',
  }),
  failed: Object.freeze({
    ENQUEUE: 'queued',
    START_BUILD: 'building',
    START_REVIEW: 'reviewing',
    RETRY_CONTINUE: 'building',
    RETRY_FRESH: 'building',
    RETRY_MERGE: 'review',
    COMPLETE: 'done',
    REOPEN: 'todo',
    CLOSE: 'closed',
  }),
  done: Object.freeze({
    ENQUEUE: 'queued',
    REOPEN: 'todo',
    START_BUILD: 'building',
  }),
  closed: Object.freeze({
    ENQUEUE: 'queued',
    REOPEN: 'todo',
    START_BUILD: 'building',
  }),
})

export function isValidPhase(phase) {
  return PHASE_SET.has(String(phase || ''))
}

export function isTerminalPhase(phase) {
  return phase === 'done' || phase === 'closed'
}

export function isActivePhase(phase) {
  return phase === 'queued' || phase === 'building' || phase === 'reviewing' || phase === 'merging'
}

export function allowedEvents(phase) {
  const table = TODO_TRANSITIONS[phase]
  return table ? Object.keys(table) : []
}

export function canTransition(currentPhase, eventType) {
  const table = TODO_TRANSITIONS[currentPhase]
  return Boolean(table && Object.hasOwn(table, eventType))
}

export function transitionPhase(currentPhase, eventType) {
  if (!PHASE_SET.has(currentPhase)) {
    throw new Error(`Invalid todo phase: ${String(currentPhase)}`)
  }
  const table = TODO_TRANSITIONS[currentPhase]
  if (!table || !Object.hasOwn(table, eventType)) {
    throw new Error(`Transition ${String(eventType)} is not allowed from phase "${currentPhase}"`)
  }
  return table[eventType]
}

export const transitionTodoPhase = transitionPhase
