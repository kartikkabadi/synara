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

/**
 * May a `thread.session-set` update be applied at all? Each projection answers it against
 * the turn it already points at, so a delayed runtime snapshot cannot move a thread backwards
 * while a replay of the same events still builds the model forward:
 *
 *   same turn   the projection already points at this turn; a running update for a settled
 *               turn is a replay of the start, never a reason to reopen it.
 *   older turn  the update names a different turn and predates the instant the projection
 *               accepted the current one: a snapshot from a runtime the thread moved past.
 *
 * An update with no active turn id (ready, stopped, interrupted) carries no turn to compare,
 * so it is always applicable; the callers' session table and turn table guard that case.
 */
export function isStaleSessionUpdate(input: {
  readonly session: SessionUpdateView;
  /** The turn the projection currently points at, or null when it points at nothing yet. */
  readonly currentTurnId?: string | null;
  /** The instant the projection accepted that turn: its start, or the session row's time. */
  readonly currentTurnInstant?: string | null;
  /** The pointed-at turn has already settled. */
  readonly currentTurnIsTerminal?: boolean;
}): boolean {
  const activeTurnId = input.session.activeTurnId ?? null;
  if (activeTurnId === null) return false;
  if (activeTurnId === (input.currentTurnId ?? null)) {
    return input.currentTurnIsTerminal === true;
  }
  const currentTurnInstant = input.currentTurnInstant ?? null;
  return currentTurnInstant !== null && input.session.updatedAt < currentTurnInstant;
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
