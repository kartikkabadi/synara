// FILE: providerRuntimeIdleLifecycle.ts
// Purpose: Single declaration of the idle-runtime reaping machine.
// Layer: Provider runtime infrastructure
// Exports: the states, transition table, guard, and a small phase holder.
// Depends on: nothing.
//
// An idle provider runtime moves through six observable phases:
//
//   active ──> timer-armed ──> stop-in-flight ──> cleanup ──> stopped
//     ^            │                 │               │
//     │            └─────────────────┴───────────────┴──> invalidated
//     └──────────────────── new work claims the thread ────┘
//
// `invalidated` is not a failure: it is the normal outcome of new user work
// starting while a timer or stop is pending. The generation maps in
// ProviderService are the storage; this table is the contract between them, so
// a new phase cannot be added by only changing one of the timer, fence, or
// cleanup-generation checks.

export const RUNTIME_IDLE_LIFECYCLE_STATES = [
  "active",
  "timer-armed",
  "stop-in-flight",
  "cleanup",
  "stopped",
  "invalidated",
] as const;

export type RuntimeIdleLifecycleState = (typeof RUNTIME_IDLE_LIFECYCLE_STATES)[number];

export const RUNTIME_IDLE_TRANSITIONS = {
  active: ["timer-armed", "stop-in-flight", "stopped", "invalidated"],
  "timer-armed": ["active", "stop-in-flight", "stopped", "invalidated"],
  "stop-in-flight": ["cleanup", "stopped", "invalidated"],
  cleanup: ["stopped", "invalidated"],
  stopped: ["active", "invalidated"],
  invalidated: ["active", "timer-armed"],
} as const satisfies Record<RuntimeIdleLifecycleState, ReadonlyArray<RuntimeIdleLifecycleState>>;

export function canTransitionRuntimeIdle(
  from: RuntimeIdleLifecycleState,
  to: RuntimeIdleLifecycleState,
): boolean {
  return (RUNTIME_IDLE_TRANSITIONS[from] as ReadonlyArray<RuntimeIdleLifecycleState>).includes(to);
}

export function assertRuntimeIdleTransition(
  from: RuntimeIdleLifecycleState,
  to: RuntimeIdleLifecycleState,
): void {
  if (!canTransitionRuntimeIdle(from, to)) {
    throw new Error(`Invalid runtime idle transition: ${from} -> ${to}`);
  }
}

/** A stop may begin from every phase except the two terminal-looking ones. */
export function canStartRuntimeIdleStop(state: RuntimeIdleLifecycleState): boolean {
  return (
    state === "active" || state === "timer-armed" || state === "stopped" || state === "invalidated"
  );
}

/**
 * A retry after a failed stop continues the pass that is already running.
 * Reopening the stop from these phases is illegal: the same owner resumes.
 */
export function isRuntimeIdleStopInProgress(state: RuntimeIdleLifecycleState): boolean {
  return state === "stop-in-flight" || state === "cleanup";
}

/** No pending stop or cleanup owns this thread; new work can arm a fresh timer. */
export function isRuntimeIdleSettled(state: RuntimeIdleLifecycleState): boolean {
  return state === "stopped" || state === "invalidated";
}

/**
 * One idle pass. The provider service constructs it when a timer fires (armed)
 * or when retrying cleanup (already cleaned up), and every early return stops
 * it so a caller can tell "no work" from "work still pending".
 */
export class RuntimeIdleLifecycle {
  #state: RuntimeIdleLifecycleState;

  constructor(initial: RuntimeIdleLifecycleState = "active") {
    this.#state = initial;
  }

  get state(): RuntimeIdleLifecycleState {
    return this.#state;
  }

  arm(): void {
    this.#move("timer-armed");
  }

  beginStop(): void {
    this.#move("stop-in-flight");
  }

  beginCleanup(): void {
    this.#move("cleanup");
  }

  stop(): void {
    this.#move("stopped");
  }

  invalidate(): void {
    this.#move("invalidated");
  }

  /** New work claimed the thread after a settled pass. */
  reactivate(): void {
    this.#move("active");
  }

  /** A refused move is a logic error in the timer or sweep, never a silent no-op. */
  #move(next: RuntimeIdleLifecycleState): void {
    assertRuntimeIdleTransition(this.#state, next);
    this.#state = next;
  }
}
