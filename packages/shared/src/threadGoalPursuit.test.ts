import { describe, expect, it } from "vitest";

import {
  THREAD_GOAL_PURSUIT_EVENTS,
  THREAD_GOAL_PURSUIT_STATES,
  canApplyThreadGoalPursuitEvent,
  canTransitionThreadGoalPursuit,
  hasThreadGoal,
  isThreadGoalActive,
  isThreadGoalPaused,
  resolveThreadGoalPursuitState,
  threadGoalPursuitStatesAfter,
  type ThreadGoalPursuitEvent,
  type ThreadGoalPursuitState,
} from "./threadGoalPursuit";

const LEGAL: ReadonlyArray<
  readonly [ThreadGoalPursuitState, ThreadGoalPursuitEvent, ThreadGoalPursuitState]
> = [
  ["none", "set", "active"],
  ["none", "clear", "none"],
  ["active", "set", "active"],
  ["active", "edit", "active"],
  ["active", "pause", "paused"],
  ["active", "clear", "none"],
  ["active", "achieve", "achieved"],
  ["paused", "edit", "paused"],
  ["paused", "resume", "active"],
  ["paused", "pause", "paused"],
  ["paused", "achieve", "achieved"],
  ["achieved", "set", "active"],
  ["achieved", "achieve", "achieved"],
];

const ILLEGAL: ReadonlyArray<readonly [ThreadGoalPursuitState, ThreadGoalPursuitEvent]> = [
  ["none", "edit"],
  ["none", "pause"],
  ["none", "resume"],
  ["none", "achieve"],
  ["active", "resume"],
  ["paused", "set"],
  ["achieved", "edit"],
  ["achieved", "pause"],
  ["achieved", "resume"],
];

describe("thread goal pursuit machine", () => {
  it("declares four states with the active/paused/none readings", () => {
    expect(THREAD_GOAL_PURSUIT_STATES).toEqual(["none", "active", "paused", "achieved"]);
    const active: Record<ThreadGoalPursuitState, boolean> = {
      none: false,
      active: true,
      paused: false,
      achieved: false,
    };
    const paused: Record<ThreadGoalPursuitState, boolean> = {
      none: false,
      active: false,
      paused: true,
      achieved: false,
    };
    for (const state of THREAD_GOAL_PURSUIT_STATES) {
      expect(isThreadGoalActive(state)).toBe(active[state]);
      expect(isThreadGoalPaused(state)).toBe(paused[state]);
      expect(hasThreadGoal(state)).toBe(state === "active" || state === "paused");
    }
  });

  it.each(LEGAL)("walks %s --%s--> %s", (from, event, to) => {
    expect(threadGoalPursuitStatesAfter(from, event)).toContain(to);
    expect(canTransitionThreadGoalPursuit(from, to)).toBe(true);
  });

  it.each(ILLEGAL)("rejects %s --%s", (from, event) => {
    expect(canApplyThreadGoalPursuitEvent(from, event)).toBe(false);
    expect(threadGoalPursuitStatesAfter(from, event)).toEqual([]);
  });

  it("rejects every edge the table does not declare", () => {
    const declared = new Set(
      THREAD_GOAL_PURSUIT_STATES.flatMap((from) =>
        THREAD_GOAL_PURSUIT_EVENTS.flatMap((event) =>
          threadGoalPursuitStatesAfter(from, event).map((to) => `${from}:${to}`),
        ),
      ),
    );
    for (const from of THREAD_GOAL_PURSUIT_STATES) {
      for (const to of THREAD_GOAL_PURSUIT_STATES) {
        expect(canTransitionThreadGoalPursuit(from, to), `${from} -> ${to}`).toBe(
          declared.has(`${from}:${to}`),
        );
      }
    }
  });

  it("keeps an edit from changing the clock or the pause", () => {
    expect(threadGoalPursuitStatesAfter("active", "edit")).toEqual(["active"]);
    expect(threadGoalPursuitStatesAfter("paused", "edit")).toEqual(["paused"]);
  });

  it("reaches achieved only from a set goal", () => {
    expect(canApplyThreadGoalPursuitEvent("active", "achieve")).toBe(true);
    expect(canApplyThreadGoalPursuitEvent("paused", "achieve")).toBe(true);
    expect(canApplyThreadGoalPursuitEvent("none", "achieve")).toBe(false);
  });
});

describe("resolveThreadGoalPursuitState", () => {
  it("reads emptiness as none, not as a fourth timestamp combination", () => {
    expect(resolveThreadGoalPursuitState({})).toBe("none");
    expect(resolveThreadGoalPursuitState({ goal: "" })).toBe("none");
    expect(resolveThreadGoalPursuitState({ goal: "   " })).toBe("none");
    expect(resolveThreadGoalPursuitState({ goal: null, goalPausedAt: null })).toBe("none");
  });

  it("reads a set goal as active or paused from goalPausedAt only", () => {
    expect(resolveThreadGoalPursuitState({ goal: "Ship it" })).toBe("active");
    expect(resolveThreadGoalPursuitState({ goal: "Ship it", goalPausedAt: null })).toBe("active");
    expect(resolveThreadGoalPursuitState({ goal: "Ship it", goalPausedAt: "2026-01-01" })).toBe(
      "paused",
    );
  });
});
