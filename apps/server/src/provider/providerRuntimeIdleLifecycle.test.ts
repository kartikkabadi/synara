import { describe, expect, it } from "vitest";

import {
  RUNTIME_IDLE_LIFECYCLE_STATES,
  RUNTIME_IDLE_TRANSITIONS,
  RuntimeIdleLifecycle,
  assertRuntimeIdleTransition,
  canStartRuntimeIdleStop,
  canTransitionRuntimeIdle,
  isRuntimeIdleSettled,
  isRuntimeIdleStopInProgress,
} from "./providerRuntimeIdleLifecycle";

const states = RUNTIME_IDLE_LIFECYCLE_STATES;

describe("runtime idle lifecycle machine", () => {
  it("declares a row for every state", () => {
    expect(Object.keys(RUNTIME_IDLE_TRANSITIONS).toSorted()).toEqual([...states].toSorted());
  });

  it("walks every legal edge and rejects every illegal edge", () => {
    for (const from of states) {
      const legal = RUNTIME_IDLE_TRANSITIONS[from] as ReadonlyArray<(typeof states)[number]>;
      for (const to of states) {
        const expected = legal.includes(to);
        expect(canTransitionRuntimeIdle(from, to), `${from} -> ${to}`).toBe(expected);
        if (expected) {
          expect(() => assertRuntimeIdleTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertRuntimeIdleTransition(from, to)).toThrow(
            `Invalid runtime idle transition: ${from} -> ${to}`,
          );
        }
      }
      expect(legal).not.toContain(from);
    }
  });

  it("never returns to a live phase after cleanup without new work", () => {
    expect(RUNTIME_IDLE_TRANSITIONS.cleanup).toEqual(["stopped", "invalidated"]);
    expect(RUNTIME_IDLE_TRANSITIONS["stop-in-flight"]).toEqual([
      "cleanup",
      "stopped",
      "invalidated",
    ]);
  });

  it("settles only when no timer, fence or cleanup owns the thread", () => {
    expect(states.filter(isRuntimeIdleSettled)).toEqual(["stopped", "invalidated"]);
  });

  it("can start a stop from a live or restarted phase but not mid-cleanup", () => {
    expect(states.filter(canStartRuntimeIdleStop)).toEqual([
      "active",
      "timer-armed",
      "stopped",
      "invalidated",
    ]);
  });

  it("continues an in-flight stop instead of reopening it", () => {
    expect(states.filter(isRuntimeIdleStopInProgress)).toEqual(["stop-in-flight", "cleanup"]);
  });
});

describe("RuntimeIdleLifecycle", () => {
  it("walks the normal timer path to stopped", () => {
    const idle = new RuntimeIdleLifecycle();
    expect(() => idle.arm()).not.toThrow();
    expect(() => idle.beginStop()).not.toThrow();
    expect(() => idle.beginCleanup()).not.toThrow();
    expect(() => idle.stop()).not.toThrow();
    expect(idle.state).toBe("stopped");
  });

  it("lets new work invalidate a pending timer and a pending cleanup", () => {
    const armed = new RuntimeIdleLifecycle("timer-armed");
    expect(() => armed.invalidate()).not.toThrow();
    expect(() => armed.reactivate()).not.toThrow();
    expect(armed.state).toBe("active");

    const cleaning = new RuntimeIdleLifecycle("cleanup");
    expect(() => cleaning.invalidate()).not.toThrow();
    expect(() => cleaning.arm()).not.toThrow();
  });

  it("rejects skipping cleanup from stop-in-flight to timer-armed", () => {
    const stopping = new RuntimeIdleLifecycle("stop-in-flight");
    expect(() => stopping.arm()).toThrow(
      "Invalid runtime idle transition: stop-in-flight -> timer-armed",
    );
    expect(stopping.state).toBe("stop-in-flight");
    expect(() => stopping.beginCleanup()).not.toThrow();
  });

  it("retries a failed cleanup without re-arming a timer", () => {
    const retry = new RuntimeIdleLifecycle("cleanup");
    expect(() => retry.beginCleanup()).toThrow(
      "Invalid runtime idle transition: cleanup -> cleanup",
    );
    expect(() => retry.stop()).not.toThrow();
  });
});
