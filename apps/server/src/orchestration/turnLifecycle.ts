import type { OrchestrationLatestTurn, OrchestrationSession } from "@synara/contracts";
import {
  canTransitionThreadTurn,
  isTerminalThreadTurnState,
  toOrchestrationLatestTurnState,
  type ThreadTurnSettledState,
  type ThreadTurnState,
} from "@synara/shared/threadLifecycle";

/**
 * Server-side name for the shared turn state. The declaration lives in
 * `@synara/shared/threadLifecycle` so the projection, the projector, and the web
 * liveness gates cannot drift into three different unions. `pending` exists only
 * here; the displayed contract state is `toLatestTurnState`.
 */
export type TurnState = ThreadTurnState;

/**
 * A row that is already settled for display and cannot be reopened by a new
 * provider start. `completedAt` is part of the rule, not just the state: an
 * interrupted turn with no completion time is still the running turn.
 */
export function isTerminalLatestTurn(
  latestTurn: Pick<OrchestrationLatestTurn, "state" | "completedAt"> | null | undefined,
): boolean {
  if (!latestTurn?.completedAt) {
    return false;
  }
  return isTerminalThreadTurnState(latestTurn.state);
}

/** Map an internal turn state onto the contract's displayed latest-turn state. */
export function toLatestTurnState(state: TurnState): OrchestrationLatestTurn["state"] {
  return toOrchestrationLatestTurnState(state);
}

/**
 * Returns the terminal turn state implied by a session update, or `null` while
 * the provider can still deliver the authoritative terminal event.
 *
 * The session is the lifecycle authority: once it leaves `running`, no provider
 * event will settle the turn on its own. The guard is the turn transition table —
 * a settlement the table does not allow is not a settlement, so it returns `null`
 * and the caller leaves the row to the provider.
 */
export function settleTurnStateFromSession(
  session: Pick<OrchestrationSession, "status" | "activeTurnId">,
  existingState: TurnState,
): ThreadTurnSettledState | null {
  const settled = settlementCandidate(session, existingState);
  if (settled === null) {
    return null;
  }
  return canTransitionThreadTurn(existingState, settled) ? settled : null;
}

function settlementCandidate(
  session: Pick<OrchestrationSession, "status" | "activeTurnId">,
  existingState: TurnState,
): ThreadTurnSettledState | null {
  if (session.activeTurnId !== null && session.status !== "error") {
    return null;
  }

  switch (session.status) {
    case "error":
      return "error";
    case "interrupted":
    case "stopped":
      return "interrupted";
    case "ready":
      return existingState === "error"
        ? "error"
        : existingState === "interrupted"
          ? "interrupted"
          : "completed";
    case "idle":
    case "starting":
    case "running":
      return null;
  }
}

/**
 * Later-arriving events can carry earlier timestamps (retries, imports,
 * reconciliation), so thread timestamp advancement must be monotonic — a
 * regressed `updatedAt` re-marks already-read chats as unread after restart.
 */
export function maxIso(left: string | null, right: string): string {
  return left === null || right > left ? right : left;
}
