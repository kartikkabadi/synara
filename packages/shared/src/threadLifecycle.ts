// FILE: threadLifecycle.ts
// Purpose: Single declaration of the thread session and turn state machines.
// Layer: Shared runtime utility (server settlement guards + web liveness gates)
// Exports: session/turn transition tables, their partitions and guards, and the one
//          `isThreadLive` classifier with named variants.
// Depends on: @synara/contracts (status literals only; imported as types so the web
//             bundle does not pull the contract schema runtime).
//
// Two machines live here because one question joins them: can this thread still
// change? A session reports where its provider runtime is; a turn reports where the
// work is. The liveness variants at the bottom are the only supported way to ask.
//
// SESSION (OrchestrationSessionStatus)
//   idle ─> starting ─> running ─> ready ─┬─> starting        (next turn, same runtime)
//     │         │           │             ├─> running
//     │         │           │             └─> interrupted
//     │         └───────────┴─> interrupted | stopped | error
//     └─> running | stopped | error
//   Every status may re-observe itself: a session update repeats its status when only the
//   turn id, error or activity time changed.
//
//   stopped is terminal for the runtime it described: nothing that runtime launched
//   survives it. It is not terminal for the thread, because the next prompt starts a new
//   runtime under the same thread-keyed session row. Those edges are replacements, not
//   status updates, so they have their own predicate (`isThreadSessionRestart`) while
//   `isTerminalThreadSessionStatus` still answers "the runtime ended" for liveness. A
//   replacement reports its first live status directly: providers announce a restarted
//   session as ready or as a running turn without passing through starting.
//
// TURN (pending | OrchestrationLatestTurnState)
//   pending ─> running ─> completed | interrupted | error
//      │          ^            │
//      └──────────┴────────────┘   interrupted ─> running is legal: live reconciliation
//                                  can restore a turn the session wrongly settled.
//   completed and error are terminal; interrupted is settled but reopenable. Rows that
//   are settled must not be reopened by a streamed assistant delta, which is why
//   `isSettledTurnRowState` exists next to `isTerminalTurnState`.
//
// `pending` is internal only. The contract's OrchestrationLatestTurnState cannot
// display it, so anything that crosses to a client maps it through
// `toOrchestrationLatestTurnState`.

import type { OrchestrationLatestTurnState, OrchestrationSessionStatus } from "@synara/contracts";

/** Every status the contract declares, in declaration order. */
export const THREAD_SESSION_STATUSES = [
  "idle",
  "starting",
  "running",
  "ready",
  "interrupted",
  "stopped",
  "error",
] as const satisfies ReadonlyArray<OrchestrationSessionStatus>;

/**
 * Every status a session may move to from the keyed status. Self edges are re-observations
 * of the same runtime. `stopped -> starting` is the restart replacement: the row identity
 * (thread key) survives, the runtime does not.
 */
export const THREAD_SESSION_TRANSITIONS = {
  // A row exists before the provider boots, and hydration can first observe it running.
  idle: ["idle", "starting", "running", "stopped", "error"],
  starting: ["starting", "running", "ready", "interrupted", "stopped", "error"],
  running: ["running", "ready", "interrupted", "stopped", "error"],
  // A ready runtime starts another turn without leaving the session row.
  ready: ["ready", "starting", "running", "interrupted", "stopped", "error"],
  // A wrongly settled session can be restored by live reconciliation.
  interrupted: ["interrupted", "starting", "running", "ready", "stopped", "error"],
  // The runtime ended. Only a replacement runtime may start in its place, and it may
  // report any first live status (starting, ready, a running turn, or a failed launch)
  // under this row.
  stopped: ["stopped", "starting", "ready", "running", "error"],
  // Reconnecting or retrying reuses the same row.
  error: ["error", "starting", "running", "ready", "interrupted", "stopped"],
} as const satisfies Record<OrchestrationSessionStatus, ReadonlyArray<OrchestrationSessionStatus>>;

/**
 * The provider runtime has ended; nothing it launched can still be running. This is not the
 * same as "the row is closed": a restart (see `isThreadSessionRestart`) reuses the row.
 */
export function isTerminalThreadSessionStatus(status: OrchestrationSessionStatus): boolean {
  return status === "stopped";
}

/**
 * The edges that start a new runtime under the same thread-keyed session row. The row
 * outlives its runtime; the replacement may announce itself as starting, ready, or already
 * running a turn, so all three are the same replacement.
 */
export function isThreadSessionRestart(
  from: OrchestrationSessionStatus,
  to: OrchestrationSessionStatus,
): boolean {
  return from === "stopped" && (to === "starting" || to === "ready" || to === "running");
}

export function canTransitionThreadSessionStatus(
  from: OrchestrationSessionStatus,
  to: OrchestrationSessionStatus,
): boolean {
  return (THREAD_SESSION_TRANSITIONS[from] as ReadonlyArray<OrchestrationSessionStatus>).includes(
    to,
  );
}

/** Internal turn state: the contract's displayed states plus the pre-start placeholder. */
export const THREAD_TURN_STATES = [
  "pending",
  "running",
  "interrupted",
  "completed",
  "error",
] as const;

export type ThreadTurnState = (typeof THREAD_TURN_STATES)[number];

/** A turn state that has left `pending`/`running`; the only values settlement returns. */
export type ThreadTurnSettledState = Exclude<ThreadTurnState, "pending" | "running">;

/**
 * Every state a turn may move to from the keyed status. Self edges are the
 * idempotent re-projections (a streamed delta re-reporting "running", a settlement
 * re-reporting the same terminal state), not a second transition.
 */
export const THREAD_TURN_TRANSITIONS = {
  pending: ["pending", "running", "completed", "interrupted", "error"],
  running: ["running", "completed", "interrupted", "error"],
  completed: ["completed"],
  interrupted: ["interrupted", "running", "completed", "error"],
  error: ["error"],
} as const satisfies Record<ThreadTurnState, ReadonlyArray<ThreadTurnState>>;

export function canTransitionThreadTurn(from: ThreadTurnState, to: ThreadTurnState): boolean {
  return (THREAD_TURN_TRANSITIONS[from] as ReadonlyArray<ThreadTurnState>).includes(to);
}

/** The turn can never run again: it has no edge to a different state. */
export function isTerminalThreadTurnState(state: ThreadTurnState): boolean {
  return THREAD_TURN_TRANSITIONS[state].every((next) => next === state);
}

/**
 * The projection row is closed: a streamed assistant delta must not reopen it.
 * Interrupted is settled here even though a session update can still restore it.
 */
export function isSettledThreadTurnState(state: ThreadTurnState): boolean {
  return isTerminalThreadTurnState(state) || state === "interrupted";
}

/** The row may still take the provider's next start; keeps a settled row settled. */
export function nextRunningThreadTurnState(state: ThreadTurnState): ThreadTurnState {
  return canTransitionThreadTurn(state, "running") ? "running" : state;
}

/** Contract-safe display state: the placeholder is shown as running, never as pending. */
export function toOrchestrationLatestTurnState(
  state: ThreadTurnState,
): OrchestrationLatestTurnState {
  switch (state) {
    case "pending":
      return "running";
    case "running":
    case "completed":
    case "interrupted":
    case "error":
      return state;
  }
}

/**
 * How a caller asks "is this thread live?". Each variant is a distinct member set,
 * named so a call site picks the meaning it needs instead of re-listing statuses:
 *
 *   running            session running, or latest turn running
 *   startingOrRunning  + a session that is still starting (work about to emit events)
 *   open               any session status except idle/stopped, or latest turn running
 *   runtimeRetired     the provider runtime ended (stopped); its subagents are gone
 *   subagentAlive      a session exists and its runtime has not ended
 */
export const THREAD_LIVENESS_VARIANTS = [
  "running",
  "startingOrRunning",
  "open",
  "runtimeRetired",
  "subagentAlive",
] as const;

export type ThreadLivenessVariant = (typeof THREAD_LIVENESS_VARIANTS)[number];

export function isThreadLive(
  variant: ThreadLivenessVariant,
  sessionStatus: OrchestrationSessionStatus | null | undefined,
  latestTurnState?: OrchestrationLatestTurnState | null,
): boolean {
  const turnRunning = latestTurnState === "running";
  switch (variant) {
    case "running":
      return sessionStatus === "running" || turnRunning;
    case "startingOrRunning":
      return (
        sessionStatus === "starting" || isThreadLive("running", sessionStatus, latestTurnState)
      );
    case "open":
      return (
        (sessionStatus != null &&
          sessionStatus !== "idle" &&
          !isTerminalThreadSessionStatus(sessionStatus)) ||
        turnRunning
      );
    case "runtimeRetired":
      return sessionStatus != null && isTerminalThreadSessionStatus(sessionStatus);
    case "subagentAlive":
      return sessionStatus != null && !isTerminalThreadSessionStatus(sessionStatus);
  }
}
