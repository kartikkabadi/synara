import { describe, expect, it } from "vitest";

import {
  isStaleSessionUpdate,
  isTerminalProjectedTurn,
  resolveLatestTurnSessionDecision,
  type ProjectedLatestTurnView,
} from "./latestTurnProjection";

const AT = "2026-11-27T06:00:00.000Z";
const LATER = "2026-11-27T06:05:00.000Z";
const EARLIER = "2026-11-27T05:55:00.000Z";

const runningTurn: ProjectedLatestTurnView = {
  turnId: "turn-1",
  state: "running",
  requestedAt: AT,
  startedAt: AT,
  completedAt: null,
  assistantMessageId: null,
};

const completedTurn: ProjectedLatestTurnView = {
  ...runningTurn,
  state: "completed",
  completedAt: LATER,
};

const session = (
  status: string,
  activeTurnId: string | null,
  updatedAt = LATER,
): { status: string; activeTurnId: string | null; updatedAt: string } => ({
  status,
  activeTurnId,
  updatedAt,
});

describe("latest turn session decision", () => {
  it("opens a turn when a running session owns one", () => {
    expect(
      resolveLatestTurnSessionDecision({ session: session("running", "turn-1"), latestTurn: null }),
    ).toEqual({
      kind: "reopen",
      turnId: "turn-1",
      requestedAt: LATER,
      startedAt: LATER,
      assistantMessageId: null,
    });
  });

  it("keeps the clock and assistant id when the same turn is already running", () => {
    const turn = { ...runningTurn, assistantMessageId: "message-1" };
    expect(
      resolveLatestTurnSessionDecision({ session: session("running", "turn-1"), latestTurn: turn }),
    ).toEqual({
      kind: "reopen",
      turnId: "turn-1",
      requestedAt: AT,
      startedAt: AT,
      assistantMessageId: "message-1",
    });
  });

  it.each(["completed", "error"] as const)(
    "never reopens a %s turn from a replayed running session event",
    (state) => {
      const turn: ProjectedLatestTurnView = { ...runningTurn, state, completedAt: LATER };
      expect(
        resolveLatestTurnSessionDecision({
          session: session("running", "turn-1"),
          latestTurn: turn,
        }),
      ).toEqual({ kind: "keep" });
    },
  );

  it("keeps an interrupted turn reopenable (it carries no completion time)", () => {
    const turn: ProjectedLatestTurnView = {
      ...runningTurn,
      state: "interrupted",
      completedAt: null,
    };
    expect(isTerminalProjectedTurn(turn)).toBe(false);
    expect(
      resolveLatestTurnSessionDecision({ session: session("running", "turn-1"), latestTurn: turn }),
    ).toMatchObject({ kind: "reopen", turnId: "turn-1" });
  });

  it("ignores a stale snapshot of an older turn", () => {
    expect(
      resolveLatestTurnSessionDecision({
        session: session("running", "turn-old", EARLIER),
        latestTurn: runningTurn,
      }),
    ).toEqual({ kind: "keep" });
  });

  it.each([
    ["ready", "completed"],
    ["interrupted", "interrupted"],
    ["stopped", "interrupted"],
    ["error", "error"],
  ] as const)("settles a running turn when the session is %s", (status, expected) => {
    expect(
      resolveLatestTurnSessionDecision({
        session: session(status, null, LATER),
        latestTurn: runningTurn,
      }),
    ).toEqual({ kind: "settle", state: expected, completedAt: LATER });
  });

  it("does not settle while the session still owns the turn, except on error", () => {
    expect(
      resolveLatestTurnSessionDecision({
        session: session("ready", "turn-1", LATER),
        latestTurn: runningTurn,
      }),
    ).toEqual({ kind: "keep" });
    expect(
      resolveLatestTurnSessionDecision({
        session: session("interrupted", "turn-1", LATER),
        latestTurn: runningTurn,
      }),
    ).toEqual({ kind: "keep" });
    expect(
      resolveLatestTurnSessionDecision({
        session: session("error", "turn-1", LATER),
        latestTurn: runningTurn,
      }),
    ).toEqual({ kind: "settle", state: "error", completedAt: LATER });
  });

  it("refuses a non-error settlement from before the turn started", () => {
    expect(
      resolveLatestTurnSessionDecision({
        session: session("ready", null, EARLIER),
        latestTurn: runningTurn,
      }),
    ).toEqual({ kind: "keep" });
    // Errors settle whatever their ordering.
    expect(
      resolveLatestTurnSessionDecision({
        session: session("error", null, EARLIER),
        latestTurn: runningTurn,
      }),
    ).toEqual({ kind: "settle", state: "error", completedAt: EARLIER });
  });

  it("keeps a settled row settled even under a settling session update", () => {
    expect(
      resolveLatestTurnSessionDecision({
        session: session("ready", null, LATER),
        latestTurn: completedTurn,
      }),
    ).toEqual({ kind: "keep" });
  });
});

describe("stale session update", () => {
  const turn = (turnId: string, state: string, startedAt = AT): ProjectedLatestTurnView => ({
    turnId,
    state,
    requestedAt: startedAt,
    startedAt,
    completedAt: state === "running" ? null : LATER,
    assistantMessageId: null,
  });

  it("applies an update that names the turn the projection already points at", () => {
    expect(
      isStaleSessionUpdate({
        session: session("running", "turn-2"),
        latestTurn: turn("turn-2", "running"),
      }),
    ).toBe(false);
  });

  it("refuses a delayed update for a turn the projection moved past", () => {
    expect(
      isStaleSessionUpdate({
        session: session("running", "turn-1", EARLIER),
        latestTurn: turn("turn-2", "running"),
      }),
    ).toBe(true);
  });

  it("refuses a running replay of a settled turn", () => {
    expect(
      isStaleSessionUpdate({
        session: session("running", "turn-1", LATER),
        latestTurn: turn("turn-1", "completed"),
      }),
    ).toBe(true);
  });

  it("refuses a delayed update after the current turn settled and cleared its turn id", () => {
    // The session row is idle again: the latest turn is the only comparison point left.
    expect(
      isStaleSessionUpdate({
        session: session("running", "turn-1", EARLIER),
        latestTurn: turn("turn-2", "completed"),
        currentSession: { providerName: "codex", activeTurnId: null, updatedAt: LATER },
      }),
    ).toBe(true);
  });

  it("applies the first turn of a different runtime even with an older clock", () => {
    expect(
      isStaleSessionUpdate({
        session: { ...session("running", "turn-9", EARLIER), providerName: "claudeAgent" },
        latestTurn: turn("turn-1", "running"),
        currentSession: { providerName: "codex", activeTurnId: null, updatedAt: LATER },
      }),
    ).toBe(false);
  });

  it("accepts a newer turn even when it is the first one projected", () => {
    expect(
      isStaleSessionUpdate({
        session: session("running", "turn-2", LATER),
        latestTurn: null,
        currentSession: null,
      }),
    ).toBe(false);
  });

  it("refuses an id-less settle that predates the running turn", () => {
    // B is working; a ready from before B began belongs to an older instant.
    expect(
      isStaleSessionUpdate({
        session: session("ready", null, EARLIER),
        latestTurn: turn("turn-2", "running"),
      }),
    ).toBe(true);
  });

  it("applies an id-less settle that is at least as new as the running turn", () => {
    expect(
      isStaleSessionUpdate({
        session: session("ready", null, LATER),
        latestTurn: turn("turn-2", "running"),
      }),
    ).toBe(false);
  });

  it("applies an id-less error whatever its ordering", () => {
    expect(
      isStaleSessionUpdate({
        session: session("error", null, EARLIER),
        latestTurn: turn("turn-2", "running"),
      }),
    ).toBe(false);
  });

  it("leaves an id-less update alone when no turn is running", () => {
    expect(
      isStaleSessionUpdate({
        session: session("ready", null, EARLIER),
        latestTurn: turn("turn-2", "completed"),
      }),
    ).toBe(false);
  });
});
