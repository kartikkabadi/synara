import { describe, expect, it } from "vitest";

import {
  USAGE_LIMIT_RECOVERY_ARMED_STATES,
  USAGE_LIMIT_RECOVERY_EDGES,
  USAGE_LIMIT_RECOVERY_EVENTS,
  USAGE_LIMIT_RECOVERY_STATES,
  canTransitionUsageLimitRecovery,
  isUsageLimitRecoveryArmed,
  isUsageLimitRecoveryResuming,
  isUsageLimitResetWindowHandled,
  isUsageLimitTurnCancelled,
  resolveUsageLimitRecoveryState,
  usageLimitRecoveryStatesAfter,
  type UsageLimitRecoveryEvent,
  type UsageLimitRecoveryState,
} from "./usageLimitMachine";

const LEGAL: ReadonlyArray<
  readonly [UsageLimitRecoveryState, UsageLimitRecoveryEvent, UsageLimitRecoveryState]
> = [
  ["none", "admit-source", "source-admitted"],
  ["source-admitted", "schedule", "waiting"],
  ["waiting", "resume", "resuming"],
  ["resuming", "defer", "waiting"],
  ["resuming", "started", "resuming"],
  ["resuming", "finish", "cleared"],
  ["waiting", "cancel-turn", "cancelled"],
  ["resuming", "cancel-turn", "cancelled"],
  ["cleared", "admit-source", "source-admitted"],
  ["cancelled", "admit-source", "source-admitted"],
  ["none", "cancel", "cancelled"],
  ["resuming", "cancel", "cancelled"],
];

describe("usage-limit recovery machine", () => {
  it("declares the six states and partitions them", () => {
    expect(USAGE_LIMIT_RECOVERY_STATES).toEqual([
      "none",
      "source-admitted",
      "waiting",
      "resuming",
      "cleared",
      "cancelled",
    ]);
    expect(USAGE_LIMIT_RECOVERY_ARMED_STATES).toEqual(["waiting", "resuming"]);
    for (const state of USAGE_LIMIT_RECOVERY_STATES) {
      expect(isUsageLimitRecoveryArmed(state)).toBe(state === "waiting" || state === "resuming");
      expect(isUsageLimitRecoveryResuming(state)).toBe(state === "resuming");
    }
  });

  it.each(LEGAL)("walks %s --%s--> %s", (from, event, to) => {
    expect(usageLimitRecoveryStatesAfter(from, event)).toContain(to);
    expect(canTransitionUsageLimitRecovery(from, to)).toBe(true);
  });

  it("rejects every illegal edge in the matrix", () => {
    const legal = new Set(USAGE_LIMIT_RECOVERY_EDGES.map((edge) => `${edge.from}:${edge.to}`));
    for (const from of USAGE_LIMIT_RECOVERY_STATES) {
      for (const to of USAGE_LIMIT_RECOVERY_STATES) {
        expect(canTransitionUsageLimitRecovery(from, to), `${from} -> ${to}`).toBe(
          legal.has(`${from}:${to}`),
        );
      }
    }
  });

  it("cannot arm without a source and cannot resume before waiting", () => {
    expect(usageLimitRecoveryStatesAfter("none", "schedule")).toEqual([]);
    expect(usageLimitRecoveryStatesAfter("cleared", "resume")).toEqual([]);
    expect(usageLimitRecoveryStatesAfter("waiting", "finish")).toEqual([]);
  });

  it("cancels from every state except none, which reports cancelled anyway", () => {
    for (const state of USAGE_LIMIT_RECOVERY_STATES) {
      expect(usageLimitRecoveryStatesAfter(state, "cancel")).toEqual(["cancelled"]);
    }
    expect(usageLimitRecoveryStatesAfter("none", "cancel-turn")).toEqual([]);
  });

  it("keeps every event in the declaration list", () => {
    for (const edge of USAGE_LIMIT_RECOVERY_EDGES) {
      expect(USAGE_LIMIT_RECOVERY_EVENTS).toContain(edge.event);
    }
  });
});

describe("resolveUsageLimitRecoveryState", () => {
  it("prefers the live recovery record", () => {
    expect(
      resolveUsageLimitRecoveryState({
        usageLimitRecovery: { state: "resuming" },
        usageLimitRecoverySource: {},
        usageLimitRecoveryCancelledTurnId: "turn-1",
      }),
    ).toBe("resuming");
    expect(resolveUsageLimitRecoveryState({ usageLimitRecovery: {} })).toBe("waiting");
  });

  it("reads the historical markers when no recovery is armed", () => {
    expect(resolveUsageLimitRecoveryState({ usageLimitRecoverySource: {} })).toBe(
      "source-admitted",
    );
    expect(resolveUsageLimitRecoveryState({ usageLimitRecoveryCancelledAt: "2026-01-01" })).toBe(
      "cancelled",
    );
    expect(resolveUsageLimitRecoveryState({ usageLimitRecoveryLastResetAt: "2026-01-01" })).toBe(
      "cleared",
    );
    expect(resolveUsageLimitRecoveryState({})).toBe("none");
  });
});

describe("reset window and cancel guards", () => {
  it("treats the same or an earlier reset instant as already handled", () => {
    expect(
      isUsageLimitResetWindowHandled({
        handledResetAt: "2026-01-02T00:00:00.000Z",
        resetAt: "2026-01-02T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      isUsageLimitResetWindowHandled({
        handledResetAt: "2026-01-02T00:00:00.000Z",
        resetAt: "2026-01-03T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(isUsageLimitResetWindowHandled({ handledResetAt: null, resetAt: "2026-01-02" })).toBe(
      false,
    );
    // Unparseable evidence never claims a window was handled.
    expect(isUsageLimitResetWindowHandled({ handledResetAt: "nope", resetAt: "2026-01-02" })).toBe(
      false,
    );
  });

  it("scopes a cancel to its turn, with the legacy timestamp fallback", () => {
    expect(
      isUsageLimitTurnCancelled({
        cancelledTurnId: "turn-1",
        cancelledAt: null,
        turnId: "turn-1",
        latestTurnRequestedAt: null,
      }),
    ).toBe(true);
    expect(
      isUsageLimitTurnCancelled({
        cancelledTurnId: "turn-2",
        cancelledAt: null,
        turnId: "turn-1",
        latestTurnRequestedAt: null,
      }),
    ).toBe(false);
    expect(
      isUsageLimitTurnCancelled({
        cancelledTurnId: null,
        cancelledAt: "2026-01-02T00:00:00.000Z",
        turnId: "turn-1",
        latestTurnRequestedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      isUsageLimitTurnCancelled({
        cancelledTurnId: null,
        cancelledAt: "2026-01-02T00:00:00.000Z",
        turnId: "turn-1",
        latestTurnRequestedAt: "2026-01-03T00:00:00.000Z",
      }),
    ).toBe(false);
  });
});
