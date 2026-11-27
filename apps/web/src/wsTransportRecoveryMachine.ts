// FILE: wsTransportRecoveryMachine.ts
// Purpose: Single declaration of the WebSocket protocol-recovery machine.
// Layer: Web transport (wsTransport.ts).
// Exports: the phase union, the transition table and the guard.
// Depends on: nothing.
//
// One transport's recovery answers whether it can still recover from a socket
// failure, and whether it has given up:
//
//   ready ──> scheduled ──> recovering ──> ready
//     │           │              │  ↑
//     │           └──────────────┴──┘        (another failed session re-schedules)
//     └──────────────────> tripped <─────────┘
//
// `tripped` is terminal for this transport instance: only a new transport (a
// fresh runtime) starts in `ready`, which is why adoption deliberately does not
// revive it. `scheduled` and `recovering` are both "an episode is open"; the
// difference is that `scheduled` has not yet taken the microtask handoff, so a
// newer session may adopt the transport before recovery starts.

/** Every phase one transport's protocol recovery can be in. */
export type RecoveryPhase = "ready" | "scheduled" | "recovering" | "tripped";

/** Every legal edge. `tripped` has none. */
export const RECOVERY_TRANSITIONS = {
  ready: ["scheduled", "tripped"],
  scheduled: ["scheduled", "recovering", "ready", "tripped"],
  recovering: ["recovering", "scheduled", "ready", "tripped"],
  tripped: [],
} as const satisfies Record<RecoveryPhase, ReadonlyArray<RecoveryPhase>>;

const RECOVERY_PHASE_SET: ReadonlySet<string> = new Set(Object.keys(RECOVERY_TRANSITIONS));

export function isRecoveryPhase(value: unknown): value is RecoveryPhase {
  return typeof value === "string" && RECOVERY_PHASE_SET.has(value);
}

export function canTransitionRecovery(from: RecoveryPhase, to: RecoveryPhase): boolean {
  return (RECOVERY_TRANSITIONS[from] as ReadonlyArray<RecoveryPhase>).includes(to);
}

export function assertRecoveryTransition(from: RecoveryPhase, to: RecoveryPhase): void {
  if (canTransitionRecovery(from, to)) return;
  throw new Error(`Illegal WebSocket recovery transition: ${from} -> ${to}`);
}

/** The recovery breaker has given up for this transport instance. */
export function recoveryIsTripped(phase: RecoveryPhase): boolean {
  return phase === "tripped";
}

/** An episode is open: a retry is queued or running. */
export function recoveryEpisodeIsOpen(phase: RecoveryPhase): boolean {
  return phase === "scheduled" || phase === "recovering";
}

/** Apply one hand-written edge to a recovery record. */
export function transitionRecoveryPhase<T extends { phase: RecoveryPhase }>(
  state: T,
  to: RecoveryPhase,
): T {
  assertRecoveryTransition(state.phase, to);
  state.phase = to;
  return state;
}
