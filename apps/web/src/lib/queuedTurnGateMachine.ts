// FILE: queuedTurnGateMachine.ts
// Purpose: Single declarations of the two queued-turn gates: the steer gate
// that holds auto-dispatch through an interrupt→steered-turn handoff, and the
// pending-turn marker that forces catch-up until the server confirms a turn.
// Layer: Web turn dispatch (ChatView.logic, queuedComposerDrain, pendingTurnDispatch).
// Exports: both state unions, both tables, guards and the pending marker's derivation.
// Depends on: nothing.
//
// Steer gate — one hold while a steered turn comes up:
//
//   armed ──> holding ──> cleared
//     │  ↑        │
//     └──┘        └──> expired
//   cleared / expired are outcomes, never stored: the gate is dropped.
//
// Pending dispatch — one marker per thread:
//
//   cleared ──> armed ──> expired
//                 ↑          │
//                 └──────────┘
//
// `armed` is live, `cleared` is an explicit clear (the turn RPC failed or a
// rollback confirmed no server turn remains), and `expired` is the age cap.
// The marker is stored as a timestamp, so the state is derived, not a second
// field that can drift from it.

// ── Steer gate ──────────────────────────────────────────────────────

/** Every phase of the queued-composer steer gate. */
export type QueuedSteerGateState = "armed" | "holding" | "cleared" | "expired";

/** Every legal steer-gate edge. `cleared` and `expired` are terminal outcomes. */
export const QUEUED_STEER_GATE_TRANSITIONS = {
  armed: ["armed", "holding", "cleared", "expired"],
  holding: ["holding", "cleared", "expired"],
  cleared: [],
  expired: [],
} as const satisfies Record<QueuedSteerGateState, ReadonlyArray<QueuedSteerGateState>>;

const STEER_GATE_STATE_SET: ReadonlySet<string> = new Set(
  Object.keys(QUEUED_STEER_GATE_TRANSITIONS),
);

export function isQueuedSteerGateState(value: unknown): value is QueuedSteerGateState {
  return typeof value === "string" && STEER_GATE_STATE_SET.has(value);
}

export function canTransitionQueuedSteerGate(
  from: QueuedSteerGateState,
  to: QueuedSteerGateState,
): boolean {
  return (QUEUED_STEER_GATE_TRANSITIONS[from] as ReadonlyArray<QueuedSteerGateState>).includes(to);
}

export function assertQueuedSteerGateTransition(
  from: QueuedSteerGateState,
  to: QueuedSteerGateState,
): void {
  if (canTransitionQueuedSteerGate(from, to)) return;
  throw new Error(`Illegal queued steer gate transition: ${from} -> ${to}`);
}

/** The gate is still suppressing queued auto-dispatch. */
export function queuedSteerGateIsHeld(state: QueuedSteerGateState): boolean {
  return state === "armed" || state === "holding";
}

// ── Pending turn dispatch ───────────────────────────────────────────

/** Every phase of the pending-turn dispatch marker. */
export type PendingTurnDispatchState = "armed" | "cleared" | "expired";

/** Every legal marker edge. A re-arm from any state is the normal path. */
export const PENDING_TURN_DISPATCH_TRANSITIONS = {
  armed: ["armed", "cleared", "expired"],
  cleared: ["armed"],
  expired: ["armed"],
} as const satisfies Record<PendingTurnDispatchState, ReadonlyArray<PendingTurnDispatchState>>;

const PENDING_STATE_SET: ReadonlySet<string> = new Set(
  Object.keys(PENDING_TURN_DISPATCH_TRANSITIONS),
);

export function isPendingTurnDispatchState(value: unknown): value is PendingTurnDispatchState {
  return typeof value === "string" && PENDING_STATE_SET.has(value);
}

export function canTransitionPendingTurnDispatch(
  from: PendingTurnDispatchState,
  to: PendingTurnDispatchState,
): boolean {
  return (
    PENDING_TURN_DISPATCH_TRANSITIONS[from] as ReadonlyArray<PendingTurnDispatchState>
  ).includes(to);
}

export function assertPendingTurnDispatchTransition(
  from: PendingTurnDispatchState,
  to: PendingTurnDispatchState,
): void {
  if (canTransitionPendingTurnDispatch(from, to)) return;
  throw new Error(`Illegal pending turn dispatch transition: ${from} -> ${to}`);
}

/**
 * The marker's phase from its one stored fact. `armedAt === undefined` means
 * no marker exists (cleared); a marker older than the cap has expired.
 */
export function pendingTurnDispatchStateOf(input: {
  readonly armedAt: number | undefined;
  readonly now: number;
  readonly maxAgeMs: number;
}): PendingTurnDispatchState {
  if (input.armedAt === undefined) return "cleared";
  return input.now - input.armedAt > input.maxAgeMs ? "expired" : "armed";
}
