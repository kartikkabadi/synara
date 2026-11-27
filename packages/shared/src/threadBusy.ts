// FILE: threadBusy.ts
// Purpose: The one authority for "is this thread still doing something?" — a four-state
//          busy machine shared by retention, the project hub worker and the external MCP
//          long poll. Each caller used to re-list the same statuses in its own predicate.
// Layer: Shared runtime utility (server maintenance + worker lifecycle + agent gateway)
// Exports: THREAD_BUSY_STATES, the transition table and guard, the classifier, and the
//          two readings of it (`isThreadBusyState`, `isThreadAwaitingUser`).
// Depends on: @synara/contracts (status types only, imported as types) and threadLifecycle.
//
// BUSY (idle | pending | live | waiting)
//
//   idle ──> pending ──> live ──> waiting
//     │         │          │  <──┘   (the answer arrives; the turn resumes)
//     │         │          └──> idle  (turn settled)
//     └─────────┴──> live           (hydration can first observe work already running)
//   pending ──> idle                (queued work abandoned before it started)
//   waiting ──> idle                (runtime died with the question still open)
//
//   pending  work is admitted but has not begun: an active turn id the provider has not
//            started emitting for, or a placeholder turn row.
//   live     a provider runtime is starting/running, or a projected turn is running.
//   waiting  the turn is blocked on the user (an approval or user-input request).
//   idle     nothing can still change this thread by itself.
//
// `waiting` wins over `live`, `live` over `pending`: an answer owed to the user is the
// most specific thing to say about the thread, and a busy thread that is also queued is
// still live. Only `idle` means "nothing in flight", so `isThreadBusyState` is the one
// place that decides it.
//
// The differing gates callers used to apply stay with the callers, not in the table: the
// hub worker only counts a pending request while its session can still accept the answer,
// and the external MCP wait poll never supplies approval evidence. Both then read the
// same four states.

import type { OrchestrationLatestTurnState, OrchestrationSessionStatus } from "@synara/contracts";
import { isTerminalThreadSessionStatus } from "./threadLifecycle";

export const THREAD_BUSY_STATES = ["idle", "pending", "live", "waiting"] as const;

export type ThreadBusyState = (typeof THREAD_BUSY_STATES)[number];

/**
 * Every state a thread may move to from the keyed state. Self edges are re-observations
 * (a second delta while live, a re-projected pending row), not a new transition.
 */
export const THREAD_BUSY_TRANSITIONS = {
  idle: ["idle", "pending", "live"],
  // Admitted work either starts or is abandoned; it cannot be waiting before it runs.
  pending: ["pending", "live", "idle"],
  live: ["live", "waiting", "idle"],
  // A question cannot go back to queued: answering resumes the same live turn, and a
  // dead runtime settles the row.
  waiting: ["waiting", "live", "idle"],
} as const satisfies Record<ThreadBusyState, ReadonlyArray<ThreadBusyState>>;

export function canTransitionThreadBusy(from: ThreadBusyState, to: ThreadBusyState): boolean {
  return (THREAD_BUSY_TRANSITIONS[from] as ReadonlyArray<ThreadBusyState>).includes(to);
}

/** Anything but idle: the thread can still change without the user doing something new. */
export function isThreadBusyState(state: ThreadBusyState): boolean {
  return state !== "idle";
}

/** The turn is blocked on an answer from the user, not on the provider. */
export function isThreadAwaitingUser(state: ThreadBusyState): boolean {
  return state === "waiting";
}

export interface ThreadBusyEvidence {
  readonly sessionStatus?: OrchestrationSessionStatus | string | null | undefined;
  readonly activeTurnId?: string | null | undefined;
  readonly latestTurnState?: OrchestrationLatestTurnState | string | null | undefined;
  readonly hasPendingApprovals?: boolean | null | undefined;
  readonly hasPendingUserInput?: boolean | null | undefined;
  /** Live work attached behind the latest turn (web/search surfaces only). */
  readonly hasLiveTailWork?: boolean | null | undefined;
  /** A turn was admitted (a placeholder row) but the provider has not started it. */
  readonly hasPendingTurn?: boolean | null | undefined;
}

const isRunningTurnState = (state: string | null | undefined): boolean =>
  state === "running";

const isPendingTurnState = (state: string | null | undefined): boolean =>
  state === "pending";

/**
 * Classify a thread from the evidence its caller already holds. Unknown status strings
 * read as absent rather than guessing: only the contract's own literals count.
 */
export function resolveThreadBusyState(evidence: ThreadBusyEvidence): ThreadBusyState {
  const sessionStatus = evidence.sessionStatus ?? null;
  // A provider runtime that ended cannot advance a turn row it left behind, so a stale
  // "running" row under a retired session is not live work.
  const sessionRetired =
    sessionStatus !== null &&
    isTerminalThreadSessionStatus(sessionStatus as OrchestrationSessionStatus);

  if (evidence.hasPendingApprovals === true || evidence.hasPendingUserInput === true) {
    return "waiting";
  }
  if (
    evidence.hasLiveTailWork === true ||
    sessionStatus === "starting" ||
    sessionStatus === "running" ||
    (!sessionRetired && isRunningTurnState(evidence.latestTurnState))
  ) {
    return "live";
  }
  if (
    evidence.hasPendingTurn === true ||
    isPendingTurnState(evidence.latestTurnState) ||
    (evidence.activeTurnId != null && evidence.activeTurnId.length > 0)
  ) {
    return "pending";
  }
  return "idle";
}

/** Minimal shape shared by the retention read model and the projection snapshot. */
export interface ThreadBusyThreadView extends ThreadBusyEvidence {
  readonly session?: {
    readonly status: OrchestrationSessionStatus;
    readonly activeTurnId?: string | null;
  } | null;
  readonly latestTurn?: { readonly state: OrchestrationLatestTurnState } | null;
}

/** Classify a projected thread without every caller restating its field layout. */
export function threadBusyState(thread: ThreadBusyThreadView): ThreadBusyState {
  return resolveThreadBusyState({
    sessionStatus: thread.session?.status ?? null,
    activeTurnId: thread.session?.activeTurnId ?? null,
    latestTurnState: thread.latestTurn?.state ?? null,
    hasPendingApprovals: thread.hasPendingApprovals,
    hasPendingUserInput: thread.hasPendingUserInput,
  });
}
