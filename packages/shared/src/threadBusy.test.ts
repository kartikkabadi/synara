import { describe, expect, it } from "vitest";

import {
  THREAD_BUSY_STATES,
  THREAD_BUSY_TRANSITIONS,
  canTransitionThreadBusy,
  isThreadAwaitingUser,
  isThreadBusyState,
  resolveThreadBusyState,
  threadBusyState,
  type ThreadBusyState,
} from "./threadBusy";

const LEGAL_EDGES: ReadonlyArray<readonly [ThreadBusyState, ThreadBusyState]> = [
  // Self edges are re-observations of the same state, not transitions.
  ...THREAD_BUSY_STATES.map((state) => [state, state] as const),
  ["idle", "pending"],
  ["idle", "live"],
  ["pending", "live"],
  ["pending", "idle"],
  ["live", "waiting"],
  ["live", "idle"],
  ["waiting", "live"],
  ["waiting", "idle"],
];

describe("thread busy machine", () => {
  it("declares the four states and keeps idle the only quiet one", () => {
    expect(THREAD_BUSY_STATES).toEqual(["idle", "pending", "live", "waiting"]);
    for (const state of THREAD_BUSY_STATES) {
      expect(isThreadBusyState(state)).toBe(state !== "idle");
      expect(isThreadAwaitingUser(state)).toBe(state === "waiting");
    }
  });

  it.each(LEGAL_EDGES)("walks the legal edge %s -> %s", (from, to) => {
    expect(canTransitionThreadBusy(from, to)).toBe(true);
  });

  it("rejects every illegal edge in the full matrix", () => {
    const legal = new Set(LEGAL_EDGES.map(([from, to]) => `${from}:${to}`));
    for (const from of THREAD_BUSY_STATES) {
      for (const to of THREAD_BUSY_STATES) {
        const expected = legal.has(`${from}:${to}`);
        expect(canTransitionThreadBusy(from, to), `${from} -> ${to}`).toBe(expected);
      }
    }
  });

  it("keeps every declared transition legal and self-consistent", () => {
    for (const from of THREAD_BUSY_STATES) {
      for (const to of THREAD_BUSY_TRANSITIONS[from]) {
        expect(canTransitionThreadBusy(from, to), `${from} -> ${to}`).toBe(true);
      }
    }
  });

  it("never returns to queued from a live or waiting thread", () => {
    expect(canTransitionThreadBusy("live", "pending")).toBe(false);
    expect(canTransitionThreadBusy("waiting", "pending")).toBe(false);
  });

  it("does not let a queued turn wait on the user before it runs", () => {
    expect(canTransitionThreadBusy("pending", "waiting")).toBe(false);
    expect(canTransitionThreadBusy("idle", "waiting")).toBe(false);
  });
});

describe("resolveThreadBusyState", () => {
  it("reads idle when the thread holds no evidence", () => {
    expect(resolveThreadBusyState({})).toBe("idle");
    expect(
      resolveThreadBusyState({ sessionStatus: "stopped", latestTurnState: "completed" }),
    ).toBe("idle");
  });

  it("reads pending for admitted work that has not started", () => {
    expect(resolveThreadBusyState({ activeTurnId: "turn-1" })).toBe("pending");
    expect(resolveThreadBusyState({ latestTurnState: "pending" })).toBe("pending");
    expect(resolveThreadBusyState({ hasPendingTurn: true })).toBe("pending");
  });

  it("reads live while the runtime or turn is running", () => {
    expect(resolveThreadBusyState({ sessionStatus: "starting" })).toBe("live");
    expect(resolveThreadBusyState({ sessionStatus: "running" })).toBe("live");
    expect(resolveThreadBusyState({ latestTurnState: "running" })).toBe("live");
    expect(resolveThreadBusyState({ hasLiveTailWork: true })).toBe("live");
  });

  it("reads waiting when the turn is blocked on the user", () => {
    expect(resolveThreadBusyState({ hasPendingApprovals: true })).toBe("waiting");
    expect(resolveThreadBusyState({ hasPendingUserInput: true })).toBe("waiting");
    // The question is the most specific fact, even while the runtime is live.
    expect(
      resolveThreadBusyState({ sessionStatus: "running", hasPendingUserInput: true }),
    ).toBe("waiting");
  });

  it("matches the projected thread shape", () => {
    expect(
      threadBusyState({
        session: { status: "running", activeTurnId: "turn-1" },
        latestTurn: { state: "running" },
      }),
    ).toBe("live");
    expect(
      threadBusyState({ session: null, latestTurn: { state: "completed" } }),
    ).toBe("idle");
  });
});
