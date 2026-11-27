// FILE: orchestrationEngineLifecycle.ts
// Purpose: Single declaration of the orchestration engine admission and command lifecycles.
// Layer: Server orchestration utility
// Exports: both transition tables, their guards, and the admission partitions.
// Depends on: nothing (pure declarations; the engine owns the Refs).
//
// ENGINE ADMISSION (One Ref holds the phase and the outstanding count)
//
//   running ─┬─> quiescing ──> draining ──> stopped
//            └─────────────────^    │
//                                   └─> draining   (a second stop during shutdown is a no-op)
//
//   running     admits every command
//   quiescing   admits only settlement traffic (the engine checks the command type)
//   draining    admits nothing; accepted commands are still finishing
//   stopped     terminal: nothing admits, and no phase leaves it
//
// COMMAND EXECUTION (per dispatch envelope)
//
//   queued ─> in-flight ─> in-flight   (a redelivered envelope stays in flight)
//      │
//      └─> abandoned                   (the queue deadline fired before the worker started it)
//   abandoned: nothing moves it; the worker skips it exactly once.
//
// `abandoned` is not a failure: the caller times out, but the command may still commit if the
// worker already started it. That is why in-flight never moves to abandoned.

export const ORCHESTRATION_ENGINE_PHASES = [
  "running",
  "quiescing",
  "draining",
  "stopped",
] as const;

export type OrchestrationEnginePhase = (typeof ORCHESTRATION_ENGINE_PHASES)[number];

export const ORCHESTRATION_ENGINE_PHASE_TRANSITIONS = {
  running: ["quiescing", "draining"],
  quiescing: ["draining"],
  // Stop is idempotent while the drain is still finishing.
  draining: ["draining", "stopped"],
  stopped: [],
} as const satisfies Record<OrchestrationEnginePhase, ReadonlyArray<OrchestrationEnginePhase>>;

export function canTransitionOrchestrationEnginePhase(
  from: OrchestrationEnginePhase,
  to: OrchestrationEnginePhase,
): boolean {
  return (
    ORCHESTRATION_ENGINE_PHASE_TRANSITIONS[from] as ReadonlyArray<OrchestrationEnginePhase>
  ).includes(to);
}

/** The phase still takes new commands; `quiescing` additionally filters by command type. */
export function isAcceptingOrchestrationCommands(phase: OrchestrationEnginePhase): boolean {
  return phase === "running" || phase === "quiescing";
}

/** The engine has fully stopped; only a new process may run commands. */
export function isTerminalOrchestrationEnginePhase(phase: OrchestrationEnginePhase): boolean {
  return ORCHESTRATION_ENGINE_PHASE_TRANSITIONS[phase].length === 0;
}

export const ORCHESTRATION_COMMAND_EXECUTION_STATES = [
  "queued",
  "in-flight",
  "abandoned",
] as const;

export type OrchestrationCommandExecutionState =
  (typeof ORCHESTRATION_COMMAND_EXECUTION_STATES)[number];

export const ORCHESTRATION_COMMAND_EXECUTION_TRANSITIONS = {
  queued: ["in-flight", "abandoned"],
  "in-flight": ["in-flight"],
  abandoned: ["abandoned"],
} as const satisfies Record<
  OrchestrationCommandExecutionState,
  ReadonlyArray<OrchestrationCommandExecutionState>
>;

export function canTransitionOrchestrationCommandExecution(
  from: OrchestrationCommandExecutionState,
  to: OrchestrationCommandExecutionState,
): boolean {
  return (
    ORCHESTRATION_COMMAND_EXECUTION_TRANSITIONS[from] as ReadonlyArray<
      OrchestrationCommandExecutionState
    >
  ).includes(to);
}

/** The queue deadline fired before the worker started; the worker must skip the command. */
export function isAbandonedOrchestrationCommand(
  state: OrchestrationCommandExecutionState,
): boolean {
  return !canTransitionOrchestrationCommandExecution(state, "in-flight");
}
