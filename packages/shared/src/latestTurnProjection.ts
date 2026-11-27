// FILE: latestTurnProjection.ts
// Purpose: One acceptance rule for "a session update arrived: what should the projected
//          latest turn do?". The server projector guarded a settled turn against a later
//          running update; the web store reducer carried its own copy without the terminal
//          guard, so a replayed session event reopened a finished turn in the browser.
// Layer: Shared runtime utility (server projector + web event reducer)
// Exports: the decision type and `resolveLatestTurnSessionDecision`.
//
// DECISIONS (keep | reopen | settle)
//
//   keep    the update cannot change the row: it is a stale snapshot from before the
//           current turn, or a running update for a turn that already settled.
//   reopen  a running session owns a turn: move the row to running (keeping the clock and
//           assistant id when it is the same turn).
//   settle  the session left `running` and no longer owns the turn: close it as completed,
//           interrupted or error, using the session's `updatedAt` as the completion time.
//
// Two rules are shared, because each projector had only one of them:
//
//   generation  a running update for a *different* turn id from an older instant is a
//               replayed snapshot, not a new turn; compare the turn clock before reopening.
//               A running update for a turn that is already terminal never reopens it.
//   timestamp   a non-error session update that predates the running turn cannot settle it
//               (the snapshot describes the time before the turn existed). An error always
//               settles: it is terminal whatever its ordering.
//
// The settle target itself stays with the callers' session table: this module only accepts
// or refuses it.

import type { OrchestrationLatestTurn, OrchestrationSessionStatus } from "@synara/contracts";

import { canTransitionThreadTurn, type ThreadTurnSettledState } from "./threadLifecycle";

/** The projected turn fields both projectors hold; extra fields are ignored. */
export interface ProjectedLatestTurnView {
  readonly turnId: string;
  readonly state: OrchestrationLatestTurn["state"] | string;
  readonly requestedAt: string;
  readonly startedAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly assistantMessageId?: string | null | undefined;
}

export interface SessionUpdateView {
  readonly status: OrchestrationSessionStatus | string;
  readonly activeTurnId?: string | null | undefined;
  readonly updatedAt: string;
}

export type LatestTurnSessionDecision =
  | { readonly kind: "keep" }
  | {
      readonly kind: "reopen";
      readonly turnId: string;
      readonly requestedAt: string;
      readonly startedAt: string;
      readonly assistantMessageId: string | null;
    }
  | {
      readonly kind: "settle";
      readonly state: ThreadTurnSettledState;
      readonly completedAt: string;
    };

/**
 * The terminal partition of the shared turn table. A turn is only "finished" here when it
 * also carries a completion time: an interrupted turn without one is still the live row.
 */
const TERMINAL_PROJECTED_TURN_STATES: ReadonlySet<string> = new Set(["completed", "error"]);

export function isTerminalProjectedTurn(
  turn: Pick<ProjectedLatestTurnView, "state" | "completedAt"> | null | undefined,
): boolean {
  return turn != null && turn.completedAt != null && TERMINAL_PROJECTED_TURN_STATES.has(turn.state);
}

/** What a session update may do to the projected latest turn. */
export function resolveLatestTurnSessionDecision(input: {
  readonly session: SessionUpdateView;
  readonly latestTurn: ProjectedLatestTurnView | null | undefined;
}): LatestTurnSessionDecision {
  const { session } = input;
  const latestTurn = input.latestTurn ?? null;
  const sameTurn = latestTurn !== null && session.activeTurnId === latestTurn.turnId;

  if (session.status === "running") {
    const activeTurnId = session.activeTurnId ?? null;
    if (activeTurnId === null) return { kind: "keep" };
    // A settled turn is never reopened by another session event, however it is ordered.
    if (sameTurn && isTerminalProjectedTurn(latestTurn)) return { kind: "keep" };
    // A different turn id from an instant before the current turn began is a replayed
    // snapshot of an older runtime, not a new turn.
    if (
      latestTurn !== null &&
      !sameTurn &&
      session.updatedAt < (latestTurn.startedAt ?? latestTurn.requestedAt)
    ) {
      return { kind: "keep" };
    }
    return {
      kind: "reopen",
      turnId: activeTurnId,
      requestedAt: sameTurn ? latestTurn.requestedAt : session.updatedAt,
      startedAt: sameTurn ? (latestTurn.startedAt ?? session.updatedAt) : session.updatedAt,
      assistantMessageId: sameTurn ? (latestTurn.assistantMessageId ?? null) : null,
    };
  }

  if (latestTurn === null || latestTurn.state !== "running") return { kind: "keep" };
  const settled = settledStateForSession(session.status);
  if (settled === null) return { kind: "keep" };
  // The session must have released the turn, except on error, which is terminal anyway.
  if (settled !== "error" && session.activeTurnId != null) return { kind: "keep" };
  if (settled !== "error" && session.updatedAt < (latestTurn.startedAt ?? latestTurn.requestedAt)) {
    return { kind: "keep" };
  }
  // `settledStateForSession` only fires while the row is running, and running has an edge
  // to every settled state.
  if (!canTransitionThreadTurn("running", settled)) {
    return { kind: "keep" };
  }
  return { kind: "settle", state: settled, completedAt: session.updatedAt };
}

/** Which runtime produced a session update. Two sessions share an owner when they name it. */
export interface SessionOwnership {
  readonly providerName?: string | null | undefined;
  readonly providerInstanceId?: string | null | undefined;
}

/**
 * Same runtime when both name the same provider instance; otherwise the same provider. Two
 * different owners have unrelated clocks, so their instants must never be compared.
 */
function sameRuntimeOwner(left: SessionOwnership, right: SessionOwnership): boolean {
  const leftInstance = left.providerInstanceId ?? null;
  const rightInstance = right.providerInstanceId ?? null;
  if (leftInstance !== null && rightInstance !== null) return leftInstance === rightInstance;
  const leftProvider = left.providerName ?? null;
  const rightProvider = right.providerName ?? null;
  // An unknown owner cannot prove a runtime change, so the turn comparison stands.
  if (leftProvider === null || rightProvider === null) return true;
  return leftProvider === rightProvider;
}

/**
 * May a `thread.session-set` update be applied at all? One decision for the live model, the
 * durable session row, the durable turn row and the browser store, answered from the latest
 * turn the projection holds and the runtime that owns the row:
 *
 *   same turn   a running update for a settled turn is a replay of its start, never a reason
 *               to reopen it or to mark the thread busy again.
 *   older turn  the update names another turn and predates the projected turn's start, so it
 *               is a snapshot from a runtime the thread already moved past. This holds after
 *               the projected turn settled and cleared the session's active turn id, which is
 *               why the latest turn, not the session row, is the comparison point.
 *   other owner a different provider instance has its own clock: its first turn is applied.
 *   id-less     an update that settles a running turn without naming it must be at least as
 *               new as that turn's start and come from the runtime that owns it, or it would
 *               complete a turn that is still working. An error is terminal whatever its
 *               ordering, so it always applies.
 */
export function isStaleSessionUpdate(input: {
  readonly session: SessionUpdateView & SessionOwnership;
  /** The latest turn the projection holds, or null when it holds none yet. */
  readonly latestTurn?: ProjectedLatestTurnView | null;
  /** The session row already projected for this thread, which names its runtime owner. */
  readonly currentSession?:
    | (SessionOwnership & {
        readonly activeTurnId?: string | null;
        readonly updatedAt: string;
      })
    | null;
}): boolean {
  const activeTurnId = input.session.activeTurnId ?? null;
  const currentSession = input.currentSession ?? null;
  const latestTurn = input.latestTurn ?? null;

  if (activeTurnId === null) {
    // Nothing names the turn this update means to settle, so the projected turn is the only
    // evidence it can be checked against. A delayed ready or stopped from before that turn
    // began must not close work that is still running.
    if (
      settledStateForSession(input.session.status) === null ||
      latestTurn === null ||
      latestTurn.state !== "running"
    ) {
      return false;
    }
    if (input.session.status === "error") return false;
    if (input.session.updatedAt < (latestTurn.startedAt ?? latestTurn.requestedAt)) return true;
    // Only the runtime that owns the running turn may settle it.
    return currentSession !== null && !sameRuntimeOwner(input.session, currentSession);
  }

  if (latestTurn !== null) {
    if (activeTurnId === latestTurn.turnId) return isTerminalProjectedTurn(latestTurn);
    if (input.session.updatedAt >= (latestTurn.startedAt ?? latestTurn.requestedAt)) return false;
    // An older instant than the projected turn only proves staleness when one runtime
    // produced both; a handoff or a replacement runtime has its own clock.
    return currentSession === null || sameRuntimeOwner(input.session, currentSession);
  }

  // No projected turn to compare: the session row's own active turn is the only evidence.
  const currentTurnId = currentSession?.activeTurnId ?? null;
  if (currentSession === null || currentTurnId === null) return false;
  if (activeTurnId === currentTurnId) return false;
  return (
    sameRuntimeOwner(input.session, currentSession) &&
    input.session.updatedAt < currentSession.updatedAt
  );
}

function settledStateForSession(
  status: OrchestrationSessionStatus | string,
): ThreadTurnSettledState | null {
  switch (status) {
    case "error":
      return "error";
    case "interrupted":
    case "stopped":
      return "interrupted";
    case "ready":
      return "completed";
    default:
      return null;
  }
}
