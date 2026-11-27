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

/** What one `thread.session-set` may do to the projection. */
export type SessionSetDecision =
  /** The update describes a runtime or turn the projection already moved past. */
  | { readonly kind: "refuse" }
  /** The session may move; the projected latest turn stays exactly as it is. */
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

/**
 * The one decision for a `thread.session-set`, shared by the live model, the durable session
 * row, the durable turn row, the latest-turn pointer and the browser store. It compares the
 * turn the update names with the projected latest turn, and compares instants only between
 * updates from the same runtime:
 *
 *   refuse   the update is a delayed snapshot of a runtime or turn already left behind, or a
 *            replay of a settled turn. Every projection keeps its current rows.
 *   keep     the session may move and the projected turn is unchanged: a re-observation of
 *            the running turn, or an update that names no turn.
 *   reopen   the update owns a turn that should now be the projected one: a new turn, a live
 *            reconciliation of an interrupted turn, or the first turn of another runtime,
 *            whose clock is unrelated to the previous one.
 *   settle   the runtime left the running turn and its update is new enough to close it.
 */
export function decideSessionSet(input: {
  readonly session: SessionUpdateView & SessionOwnership;
  readonly latestTurn?: ProjectedLatestTurnView | null;
  readonly currentSession?:
    | (SessionOwnership & {
        readonly activeTurnId?: string | null;
        readonly updatedAt: string;
      })
    | null;
}): SessionSetDecision {
  const { session } = input;
  const latestTurn = input.latestTurn ?? null;
  const currentSession = input.currentSession ?? null;
  const activeTurnId = session.activeTurnId ?? null;
  // An unknown owner cannot prove a runtime change, so the turn comparison stands.
  const sameOwner = currentSession === null || sameRuntimeOwner(session, currentSession);
  const currentTurnStartedAt =
    latestTurn === null ? null : (latestTurn.startedAt ?? latestTurn.requestedAt);

  // Projectors for one event run in declaration order, so a later one sees the session row
  // this same update just wrote. That row is proof the update was already accepted, and the
  // turn decision it carried must not be recomputed against the row it replaced.
  if (
    currentSession !== null &&
    currentSession.updatedAt === session.updatedAt &&
    (currentSession.activeTurnId ?? null) === activeTurnId &&
    sameRuntimeOwner(session, currentSession)
  ) {
    return { kind: "keep" };
  }

  const settled = settledStateForSession(session.status);
  if (settled !== null) {
    if (latestTurn === null || latestTurn.state !== "running") return { kind: "keep" };
    if (settled !== "error") {
      // The session still owning a turn id is not a settlement of it, whatever the status.
      if (activeTurnId !== null) return { kind: "keep" };
      // Nothing names the turn this update would close, so only the owning runtime, at or
      // after that turn's start, may close it. An error is terminal whatever its ordering.
      if (!sameOwner) return { kind: "refuse" };
      if (currentTurnStartedAt !== null && session.updatedAt < currentTurnStartedAt) {
        return { kind: "refuse" };
      }
    }
    // `settledStateForSession` only fires while the row is running, and running has an edge
    // to every settled state.
    if (!canTransitionThreadTurn("running", settled)) return { kind: "refuse" };
    return { kind: "settle", state: settled, completedAt: session.updatedAt };
  }

  if (activeTurnId === null) return { kind: "keep" };

  const sameTurn = latestTurn !== null && activeTurnId === latestTurn.turnId;
  // A settled turn is never reopened by a session event, however it is ordered.
  if (sameTurn && isTerminalProjectedTurn(latestTurn)) return { kind: "refuse" };
  if (
    latestTurn !== null &&
    !sameTurn &&
    currentTurnStartedAt !== null &&
    session.updatedAt < currentTurnStartedAt &&
    sameOwner
  ) {
    // An older instant than the projected turn proves staleness only within one runtime; a
    // handoff or a replacement runtime keeps its own clock.
    return { kind: "refuse" };
  }
  if (sameTurn && latestTurn.state === "running") return { kind: "keep" };
  return {
    kind: "reopen",
    turnId: activeTurnId,
    requestedAt: sameTurn ? latestTurn!.requestedAt : session.updatedAt,
    startedAt: sameTurn ? (latestTurn!.startedAt ?? session.updatedAt) : session.updatedAt,
    assistantMessageId: sameTurn ? (latestTurn!.assistantMessageId ?? null) : null,
  };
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
 * May this `thread.session-set` be written to a projection at all? The writers ask only for
 * this boolean; the live model and the browser store take the full `decideSessionSet` so the
 * turn move and the acceptance come from the same place.
 */
export function isStaleSessionUpdate(input: {
  readonly session: SessionUpdateView & SessionOwnership;
  readonly latestTurn?: ProjectedLatestTurnView | null;
  readonly currentSession?:
    | (SessionOwnership & {
        readonly activeTurnId?: string | null;
        readonly updatedAt: string;
      })
    | null;
}): boolean {
  return decideSessionSet(input).kind === "refuse";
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
