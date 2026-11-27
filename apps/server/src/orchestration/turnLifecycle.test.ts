import type { OrchestrationLatestTurn, OrchestrationSession } from "@synara/contracts";
import { OrchestrationSessionStatus } from "@synara/contracts";
import { isTerminalThreadTurnState } from "@synara/shared/threadLifecycle";
import { describe, expect, it } from "vitest";

import {
  isTerminalLatestTurn,
  settleTurnStateFromSession,
  toLatestTurnState,
  type TurnState,
} from "./turnLifecycle.ts";

const statuses = OrchestrationSessionStatus.literals;
const existingStates = [
  "pending",
  "running",
  "interrupted",
  "completed",
  "error",
] as const satisfies ReadonlyArray<TurnState>;

/** The settlement rule before the transition guard, kept here as the behavior oracle. */
function settlementOracle(
  session: Pick<OrchestrationSession, "status" | "activeTurnId">,
  existingState: TurnState,
): "completed" | "interrupted" | "error" | null {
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

function session(
  status: OrchestrationSession["status"],
  activeTurnId: string | null,
): Pick<OrchestrationSession, "status" | "activeTurnId"> {
  return { status, activeTurnId } as Pick<OrchestrationSession, "status" | "activeTurnId">;
}

describe("settleTurnStateFromSession", () => {
  it("matches the settlement rule for every reachable open turn", () => {
    for (const status of statuses) {
      for (const activeTurnId of [null, "turn-1"]) {
        for (const existingState of ["pending", "running", "interrupted"] as const) {
          const input = session(status, activeTurnId);
          expect(
            settleTurnStateFromSession(input, existingState),
            `${status} / active=${activeTurnId ?? "none"} / existing=${existingState}`,
          ).toBe(settlementOracle(input, existingState));
        }
      }
    }
  });

  it("only settles through an edge the turn table allows", () => {
    for (const status of statuses) {
      for (const existingState of existingStates) {
        const settled = settleTurnStateFromSession(session(status, null), existingState);
        if (settled === null) continue;
        // Settling is an idempotent re-projection at worst; it never leaves a
        // settled row for a different settled state.
        expect(settled, `${status} / ${existingState}`).toBe(
          existingState === "completed" || existingState === "error"
            ? existingState
            : settlementOracle(session(status, null), existingState),
        );
      }
    }
  });

  it("never rewrites an already terminal turn from a later session failure", () => {
    for (const existingState of ["completed", "error"] as const) {
      for (const status of statuses) {
        const settled = settleTurnStateFromSession(session(status, null), existingState);
        expect(settled === null || settled === existingState, `${status} / ${existingState}`).toBe(
          true,
        );
      }
    }
  });

  it("keeps the turn open while the provider still owns it", () => {
    for (const existingState of existingStates) {
      for (const status of ["idle", "starting", "running"] as const) {
        expect(settleTurnStateFromSession(session(status, "turn-1"), existingState)).toBeNull();
      }
    }
  });

  it("settles an errored session even while a turn id is retained", () => {
    expect(settleTurnStateFromSession(session("error", "turn-1"), "running")).toBe("error");
  });

  it("never returns the internal placeholder or a live state", () => {
    for (const status of statuses) {
      for (const existingState of existingStates) {
        const settled = settleTurnStateFromSession(session(status, null), existingState);
        if (settled === null) continue;
        expect(settled).not.toBe("pending");
        expect(settled).not.toBe("running");
        expect(isTerminalThreadTurnState(settled) || settled === "interrupted").toBe(true);
      }
    }
  });
});

describe("latest turn display state", () => {
  it("maps the internal placeholder onto a contract state", () => {
    expect(toLatestTurnState("pending")).toBe("running");
    for (const state of ["running", "interrupted", "completed", "error"] as const) {
      expect(toLatestTurnState(state)).toBe(state);
    }
  });

  it("is terminal only when completed with a completion time", () => {
    const base = {
      turnId: "turn-1",
      requestedAt: "2026-07-14T12:00:00.000Z",
      startedAt: "2026-07-14T12:00:01.000Z",
      assistantMessageId: null,
    } as const;
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly turn: Pick<OrchestrationLatestTurn, "state" | "completedAt">;
      readonly terminal: boolean;
    }> = [
      {
        name: "running, open",
        turn: { ...base, state: "running", completedAt: null },
        terminal: false,
      },
      {
        name: "completed with time",
        turn: { ...base, state: "completed", completedAt: "2026-07-14T12:01:00.000Z" },
        terminal: true,
      },
      {
        name: "error with time",
        turn: { ...base, state: "error", completedAt: "2026-07-14T12:01:00.000Z" },
        terminal: true,
      },
      {
        name: "interrupted with time stays reopenable",
        turn: { ...base, state: "interrupted", completedAt: "2026-07-14T12:01:00.000Z" },
        terminal: false,
      },
      {
        name: "completed without time",
        turn: { ...base, state: "completed", completedAt: null },
        terminal: false,
      },
    ];
    for (const { name, turn, terminal } of cases) {
      expect(isTerminalLatestTurn({ state: turn.state, completedAt: turn.completedAt }), name).toBe(
        terminal,
      );
    }
    expect(isTerminalLatestTurn(null)).toBe(false);
    expect(isTerminalLatestTurn(undefined)).toBe(false);
  });
});
