import { describe, expect, it } from "vitest";

import {
  decideSessionSet,
  isStaleSessionUpdate,
  isTerminalProjectedTurn,
  type ProjectedLatestTurnView,
} from "./latestTurnProjection";

const AT = "2026-11-27T06:00:00.000Z";
const LATER = "2026-11-27T06:05:00.000Z";
const EARLIER = "2026-11-27T05:55:00.000Z";

const turn = (
  turnId: string,
  state: string,
  times: { startedAt?: string; completedAt?: string | null } = {},
): ProjectedLatestTurnView => ({
  turnId,
  state,
  requestedAt: times.startedAt ?? AT,
  startedAt: times.startedAt ?? AT,
  completedAt: state === "running" ? null : (times.completedAt ?? LATER),
  assistantMessageId: null,
});

const session = (
  status: string,
  activeTurnId: string | null,
  updatedAt = LATER,
): { status: string; activeTurnId: string | null; updatedAt: string } => ({
  status,
  activeTurnId,
  updatedAt,
});

const runningTurn = turn("turn-1", "running");
const completedTurn = turn("turn-1", "completed");

describe("session set decision", () => {
  it("opens a turn when a running session owns one", () => {
    expect(decideSessionSet({ session: session("running", "turn-1"), latestTurn: null })).toEqual({
      kind: "reopen",
      turnId: "turn-1",
      requestedAt: LATER,
      startedAt: LATER,
      assistantMessageId: null,
    });
  });

  it("keeps the clock and assistant id when the same turn is already running", () => {
    const projected = { ...runningTurn, assistantMessageId: "message-1" };
    expect(
      decideSessionSet({ session: session("running", "turn-1"), latestTurn: projected }),
    ).toEqual({ kind: "keep" });
  });

  it("restores an interrupted turn the same session still owns", () => {
    const interrupted = turn("turn-1", "interrupted");
    expect(
      decideSessionSet({ session: session("running", "turn-1"), latestTurn: interrupted }),
    ).toEqual({
      kind: "reopen",
      turnId: "turn-1",
      requestedAt: AT,
      startedAt: AT,
      assistantMessageId: null,
    });
  });

  it("refuses to reopen a settled turn", () => {
    for (const projected of [completedTurn, turn("turn-1", "error")]) {
      expect(
        decideSessionSet({ session: session("running", "turn-1", LATER), latestTurn: projected }),
      ).toEqual({ kind: "refuse" });
    }
  });

  it("settles a running turn when the session reports ready", () => {
    expect(decideSessionSet({ session: session("ready", null), latestTurn: runningTurn })).toEqual({
      kind: "settle",
      state: "completed",
      completedAt: LATER,
    });
  });

  it("settles an interrupted session as interrupted and an error as error", () => {
    expect(
      decideSessionSet({ session: session("interrupted", null), latestTurn: runningTurn }),
    ).toEqual({ kind: "settle", state: "interrupted", completedAt: LATER });
    expect(decideSessionSet({ session: session("error", null), latestTurn: runningTurn })).toEqual({
      kind: "settle",
      state: "error",
      completedAt: LATER,
    });
  });

  it("keeps an interrupted row interrupted under a settling session update", () => {
    expect(
      decideSessionSet({
        session: session("ready", null),
        latestTurn: turn("turn-1", "completed"),
      }),
    ).toEqual({ kind: "keep" });
  });

  it("keeps the row when a non-settling status arrives", () => {
    for (const status of ["starting", "idle", "connecting"]) {
      expect(
        decideSessionSet({ session: session(status, null, LATER), latestTurn: runningTurn }),
      ).toEqual({ kind: "keep" });
    }
  });

  it("reopens the first turn of another runtime even with an older clock", () => {
    // A handoff's new provider reports its first turn before the previous provider's turn
    // began by its own clock. Both writers and the live model must take the new turn.
    expect(
      decideSessionSet({
        session: { ...session("running", "turn-2", EARLIER), providerName: "claudeAgent" },
        latestTurn: completedTurn,
        currentSession: { providerName: "codex", activeTurnId: null, updatedAt: LATER },
      }),
    ).toEqual({
      kind: "reopen",
      turnId: "turn-2",
      requestedAt: EARLIER,
      startedAt: EARLIER,
      assistantMessageId: null,
    });
  });

  it("refuses a delayed older turn from the same runtime", () => {
    expect(
      decideSessionSet({
        session: { ...session("running", "turn-0", EARLIER), providerName: "codex" },
        latestTurn: completedTurn,
        currentSession: { providerName: "codex", activeTurnId: null, updatedAt: LATER },
      }),
    ).toEqual({ kind: "refuse" });
  });

  it("refuses a settle from a runtime that does not own the running turn", () => {
    expect(
      decideSessionSet({
        session: { ...session("ready", null, LATER), providerName: "claudeAgent" },
        latestTurn: runningTurn,
        currentSession: { providerName: "codex", activeTurnId: "turn-1", updatedAt: AT },
      }),
    ).toEqual({ kind: "refuse" });
  });
});

describe("stale session update", () => {
  it("refuses a delayed older turn the projection already moved past", () => {
    expect(
      isStaleSessionUpdate({
        session: session("running", "turn-0", EARLIER),
        latestTurn: turn("turn-2", "running"),
      }),
    ).toBe(true);
  });

  it("refuses a running replay of a settled turn", () => {
    expect(
      isStaleSessionUpdate({
        session: session("running", "turn-1", LATER),
        latestTurn: completedTurn,
      }),
    ).toBe(true);
  });

  it("refuses an id-less settle that predates the running turn", () => {
    expect(
      isStaleSessionUpdate({
        session: session("ready", null, EARLIER),
        latestTurn: turn("turn-2", "running"),
      }),
    ).toBe(true);
  });

  it("applies an id-less settle at or after the running turn", () => {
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

  it("applies the first turn of another runtime", () => {
    expect(
      isStaleSessionUpdate({
        session: { ...session("running", "turn-9", EARLIER), providerName: "claudeAgent" },
        latestTurn: turn("turn-1", "running"),
        currentSession: { providerName: "codex", activeTurnId: null, updatedAt: LATER },
      }),
    ).toBe(false);
  });

  it("leaves an id-less update alone when no turn is running", () => {
    expect(
      isStaleSessionUpdate({
        session: session("ready", null, EARLIER),
        latestTurn: completedTurn,
      }),
    ).toBe(false);
  });

  it("names the terminal partition of the turn table", () => {
    expect(isTerminalProjectedTurn(completedTurn)).toBe(true);
    expect(isTerminalProjectedTurn({ ...runningTurn, completedAt: LATER })).toBe(false);
    expect(isTerminalProjectedTurn(null)).toBe(false);
  });
});
