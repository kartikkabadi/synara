// FILE: cuaDriverGenerationMachine.ts
// Purpose: Single declaration of the CUA driver generation state machine.
// Layer: Desktop main process (CuaDriverHost).
// Exports: the state union, the transition table, the guard and the ledger.
// Depends on: nothing.
//
// One native driver process = one generation. A generation answers: can this
// host dispatch input, must it warm up, or is the desktop's native input
// admission closed because a dead driver never proved it released what it held?
//
//   absent ──> spawning ──> handshake ──> session-open ──┬──> input-in-flight
//                  │            │             │          │         │
//                  │            │             │          │<────────┘
//                  └────────────┴─────────────┴──> retiring ──> retired ──> spawning
//                                                     │
//                                                     └──> admission-closed  (terminal)
//
// `retired` is a resting state, not a live generation: the host clears the
// record and the next call spawns a replacement. `admission-closed` is the one
// terminal state — a driver that died mid-input, or refused to acknowledge
// cleanup, leaves OS input unprovable and the host fails closed for its
// lifetime instead of compounding the uncertainty with a new process.
//
// The table is the authority. CuaDriverHost moves the ledger instead of relying
// on readers to combine `generation`, `retired`, `sessionOpening` and the input
// flags; the lifecycle matrix in `cuaDriverGenerationMachine.test.ts` fails
// when an edge stops matching the host.

/** Every phase one driver generation can be in, plus the host's two resting states. */
export type CuaDriverGenerationState =
  | "absent"
  | "spawning"
  | "handshake"
  | "session-open"
  | "input-in-flight"
  | "retiring"
  | "retired"
  | "admission-closed";

/** Every legal edge. `admission-closed` has none: nothing reopens that host. */
export const CUA_DRIVER_GENERATION_TRANSITIONS = {
  absent: ["spawning"],
  spawning: ["handshake", "retiring", "retired"],
  handshake: ["session-open", "input-in-flight", "retiring", "retired"],
  "session-open": ["session-open", "input-in-flight", "retiring", "retired"],
  "input-in-flight": ["input-in-flight", "session-open", "retiring", "retired", "admission-closed"],
  retiring: ["retired", "admission-closed"],
  retired: ["spawning"],
  "admission-closed": [],
} as const satisfies Record<CuaDriverGenerationState, ReadonlyArray<CuaDriverGenerationState>>;

const DRIVER_STATE_SET: ReadonlySet<string> = new Set(
  Object.keys(CUA_DRIVER_GENERATION_TRANSITIONS),
);

export function isCuaDriverGenerationState(value: unknown): value is CuaDriverGenerationState {
  return typeof value === "string" && DRIVER_STATE_SET.has(value);
}

export function canTransitionCuaDriverGeneration(
  from: CuaDriverGenerationState,
  to: CuaDriverGenerationState,
): boolean {
  return (
    CUA_DRIVER_GENERATION_TRANSITIONS[from] as ReadonlyArray<CuaDriverGenerationState>
  ).includes(to);
}

export function assertCuaDriverGenerationTransition(
  from: CuaDriverGenerationState,
  to: CuaDriverGenerationState,
): void {
  if (canTransitionCuaDriverGeneration(from, to)) return;
  throw new Error(`Illegal CUA driver generation transition: ${from} -> ${to}`);
}

/** Whether a generation exists that may still be asked to do work. */
export function cuaDriverGenerationUsable(state: CuaDriverGenerationState): boolean {
  return state === "handshake" || state === "session-open" || state === "input-in-flight";
}

/** Whether the host must refuse every new call until the app restarts. */
export function cuaDriverAdmissionClosed(state: CuaDriverGenerationState): boolean {
  return state === "admission-closed";
}

/**
 * Applies the table to the host's phase. Synchronous, so a phase is never
 * observed mid-edge; the host only changes it through here.
 */
export class CuaDriverGenerationLedger {
  private phase: CuaDriverGenerationState = "absent";

  get state(): CuaDriverGenerationState {
    return this.phase;
  }

  transition(next: CuaDriverGenerationState): CuaDriverGenerationState {
    assertCuaDriverGenerationTransition(this.phase, next);
    this.phase = next;
    return this.phase;
  }

  tryTransition(next: CuaDriverGenerationState): boolean {
    if (!canTransitionCuaDriverGeneration(this.phase, next)) return false;
    this.phase = next;
    return true;
  }
}
