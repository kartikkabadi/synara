import { OrchestrationLatestTurnState, OrchestrationSessionStatus } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  THREAD_LIVENESS_VARIANTS,
  THREAD_SESSION_STATUSES,
  THREAD_SESSION_TRANSITIONS,
  THREAD_TURN_STATES,
  THREAD_TURN_TRANSITIONS,
  canTransitionThreadSessionStatus,
  canTransitionThreadTurn,
  isSettledThreadTurnState,
  isTerminalThreadSessionStatus,
  isTerminalThreadTurnState,
  isThreadLive,
  isThreadSessionRestart,
  nextRunningThreadTurnState,
  toOrchestrationLatestTurnState,
  type ThreadTurnState,
} from "./threadLifecycle";

const sessionStatuses = THREAD_SESSION_STATUSES;
const turnStates = THREAD_TURN_STATES;

describe("thread session machine", () => {
  it("declares exactly the contract statuses, in order", () => {
    expect([...sessionStatuses]).toEqual([...OrchestrationSessionStatus.literals]);
  });

  it("walks every legal session edge and rejects every illegal one", () => {
    for (const from of sessionStatuses) {
      for (const to of sessionStatuses) {
        expect(canTransitionThreadSessionStatus(from, to), `${from} -> ${to}`).toBe(
          (THREAD_SESSION_TRANSITIONS[from] as ReadonlyArray<string>).includes(to),
        );
      }
    }
  });

  it("makes stopped the only terminal runtime, with restart as its one way out", () => {
    for (const status of sessionStatuses) {
      expect(isTerminalThreadSessionStatus(status), status).toBe(status === "stopped");
      if (isTerminalThreadSessionStatus(status)) {
        // A stopped runtime can only be re-observed, replaced, or fail to be replaced.
        // The replacement reports its first live status without passing through starting.
        for (const to of sessionStatuses) {
          expect(canTransitionThreadSessionStatus(status, to), `${status} -> ${to}`).toBe(
            to === "stopped" || to === "error" || isThreadSessionRestart(status, to),
          );
        }
        expect(isThreadSessionRestart(status, "starting")).toBe(true);
        expect(isThreadSessionRestart(status, "ready")).toBe(true);
        expect(isThreadSessionRestart(status, "running")).toBe(true);
        for (const to of ["idle", "interrupted", "stopped"] as const) {
          expect(isThreadSessionRestart(status, to), `${status} -> ${to}`).toBe(false);
        }
      } else {
        // Every non-terminal status must be able to reach at least one next state,
        // otherwise the table would describe a dead end the runtime can never leave.
        expect(THREAD_SESSION_TRANSITIONS[status].length, status).toBeGreaterThan(0);
      }
    }
  });

  it("lets a running or ready runtime start another turn and settle", () => {
    expect(canTransitionThreadSessionStatus("ready", "running")).toBe(true);
    expect(canTransitionThreadSessionStatus("ready", "starting")).toBe(true);
    expect(canTransitionThreadSessionStatus("running", "ready")).toBe(true);
    expect(canTransitionThreadSessionStatus("running", "interrupted")).toBe(true);
    expect(canTransitionThreadSessionStatus("error", "running")).toBe(true);
    expect(canTransitionThreadSessionStatus("interrupted", "running")).toBe(true);
  });
});

describe("thread turn machine", () => {
  it("declares the contract's four displayed states plus the internal placeholder", () => {
    expect([...turnStates]).toEqual(["pending", ...OrchestrationLatestTurnState.literals]);
  });

  it("walks every legal turn edge and rejects every illegal one", () => {
    for (const from of turnStates) {
      for (const to of turnStates) {
        expect(canTransitionThreadTurn(from, to), `${from} -> ${to}`).toBe(
          (THREAD_TURN_TRANSITIONS[from] as ReadonlyArray<string>).includes(to),
        );
      }
    }
  });

  it("lets a running turn settle and keeps terminals terminal", () => {
    for (const from of ["pending", "running"] as const) {
      for (const to of ["completed", "interrupted", "error"] as const) {
        expect(canTransitionThreadTurn(from, to), `${from} -> ${to}`).toBe(true);
      }
    }
    for (const from of ["completed", "error"] as const) {
      expect(canTransitionThreadTurn(from, "running"), from).toBe(false);
      expect(THREAD_TURN_TRANSITIONS[from]).toEqual([from]);
    }
  });

  it("keeps interrupted settled but reopenable by live reconciliation", () => {
    expect(canTransitionThreadTurn("interrupted", "running")).toBe(true);
    expect(isTerminalThreadTurnState("interrupted")).toBe(false);
    expect(isSettledThreadTurnState("interrupted")).toBe(true);
    expect(isSettledThreadTurnState("running")).toBe(false);
    expect(isSettledThreadTurnState("pending")).toBe(false);
  });

  it("agrees with the terminal predicate on every state", () => {
    for (const state of turnStates) {
      const edgesToOthers = THREAD_TURN_TRANSITIONS[state].filter((next) => next !== state);
      expect(isTerminalThreadTurnState(state), state).toBe(edgesToOthers.length === 0);
    }
  });

  it("keeps a settled turn settled when a provider start arrives", () => {
    for (const state of turnStates) {
      const next = nextRunningThreadTurnState(state);
      if (isSettledThreadTurnState(state) && state !== "interrupted") {
        expect(next, state).toBe(state);
      } else {
        expect(next, state).toBe("running");
      }
    }
  });

  it("never displays the internal placeholder", () => {
    expect(toOrchestrationLatestTurnState("pending")).toBe("running");
    for (const state of OrchestrationLatestTurnState.literals) {
      expect(toOrchestrationLatestTurnState(state)).toBe(state);
    }
  });
});

describe("thread liveness variants", () => {
  const statuses = [undefined, ...sessionStatuses] as const;
  const latestTurnStates = [undefined, ...OrchestrationLatestTurnState.literals] as const;

  it("match the inline expressions they replaced for every status pair", () => {
    for (const status of statuses) {
      for (const turnState of latestTurnStates) {
        const label = `${status ?? "none"} / ${turnState ?? "none"}`;
        expect(isThreadLive("running", status, turnState), label).toBe(
          status === "running" || turnState === "running",
        );
        expect(isThreadLive("startingOrRunning", status, turnState), label).toBe(
          status === "starting" || status === "running" || turnState === "running",
        );
        expect(isThreadLive("open", status, turnState), label).toBe(
          Boolean(status && status !== "idle" && status !== "stopped") || turnState === "running",
        );
        expect(isThreadLive("runtimeRetired", status, turnState), label).toBe(status === "stopped");
        expect(isThreadLive("subagentAlive", status, turnState), label).toBe(
          status != null && status !== "stopped",
        );
      }
    }
  });

  it("treats a hydrating thread conservatively in both directions", () => {
    for (const variant of THREAD_LIVENESS_VARIANTS) {
      const live = isThreadLive(variant, undefined, undefined);
      expect(live, variant).toBe(false);
    }
    expect(isThreadLive("open", undefined, "running")).toBe(true);
    expect(isThreadLive("startingOrRunning", undefined, "running")).toBe(true);
  });

  it("partitions variants into alive and retired only at stopped", () => {
    for (const status of sessionStatuses) {
      expect(isThreadLive("runtimeRetired", status), status).toBe(
        isThreadLive("subagentAlive", status) === false && status != null,
      );
    }
  });

  it("accepts a contract turn state without needing a cast", () => {
    const state: ThreadTurnState = "completed";
    expect(isThreadLive("open", "ready", toOrchestrationLatestTurnState(state))).toBe(true);
  });
});
