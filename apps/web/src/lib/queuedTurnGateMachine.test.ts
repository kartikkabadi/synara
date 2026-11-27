// FILE: queuedTurnGateMachine.test.ts
// Purpose: Lifecycle matrices for the queued steer gate and the pending-turn
// dispatch marker, plus their timer and age-cap boundaries.
// Layer: Web turn dispatch unit test.
// Covers: every legal and illegal edge, re-arm, clear, expiry, and the
// boundary between a fresh and an expired marker.

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertPendingTurnDispatchTransition,
  assertQueuedSteerGateTransition,
  canTransitionPendingTurnDispatch,
  canTransitionQueuedSteerGate,
  isPendingTurnDispatchState,
  isQueuedSteerGateState,
  PENDING_TURN_DISPATCH_TRANSITIONS,
  pendingTurnDispatchStateOf,
  QUEUED_STEER_GATE_TRANSITIONS,
  queuedSteerGateIsHeld,
  type PendingTurnDispatchState,
  type QueuedSteerGateState,
} from "./queuedTurnGateMachine";
import {
  clearPendingTurnDispatch,
  hasPendingTurnDispatch,
  markPendingTurnDispatch,
  PENDING_TURN_DISPATCH_MAX_AGE_MS,
  pendingTurnDispatchState,
} from "../pendingTurnDispatch";
import {
  resolveQueuedSteerGateTransition,
  QUEUED_STEER_GATE_TIMEOUT_MS,
} from "../components/ChatView.logic";
import type { ThreadId } from "@synara/contracts";

const STEER_STATES = Object.keys(QUEUED_STEER_GATE_TRANSITIONS) as QueuedSteerGateState[];
const PENDING_STATES = Object.keys(PENDING_TURN_DISPATCH_TRANSITIONS) as PendingTurnDispatchState[];

/** Hand-written steer edges. */
const STEER_LEGAL = new Set([
  "armed->armed",
  "armed->holding",
  "armed->cleared",
  "armed->expired",
  "holding->holding",
  "holding->cleared",
  "holding->expired",
]);

/** Hand-written pending edges. */
const PENDING_LEGAL = new Set([
  "armed->armed",
  "armed->cleared",
  "armed->expired",
  "cleared->armed",
  "expired->armed",
]);

describe("queued steer gate lifecycle matrix", () => {
  for (const from of STEER_STATES) {
    for (const to of STEER_STATES) {
      const legal = STEER_LEGAL.has(`${from}->${to}`);
      it(`${from} -> ${to} is ${legal ? "legal" : "illegal"}`, () => {
        expect(canTransitionQueuedSteerGate(from, to)).toBe(legal);
        if (legal) {
          expect(() => assertQueuedSteerGateTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertQueuedSteerGateTransition(from, to)).toThrow(
            `Illegal queued steer gate transition: ${from} -> ${to}`,
          );
        }
      });
    }
  }

  it("declares exactly the hand-written edge set", () => {
    const declared = STEER_STATES.flatMap((from) =>
      (QUEUED_STEER_GATE_TRANSITIONS[from] as ReadonlyArray<QueuedSteerGateState>).map(
        (to) => `${from}->${to}`,
      ),
    );
    expect(new Set(declared)).toEqual(STEER_LEGAL);
    expect(queuedSteerGateIsHeld("armed")).toBe(true);
    expect(queuedSteerGateIsHeld("cleared")).toBe(false);
    expect(isQueuedSteerGateState("holding")).toBe(true);
    expect(isQueuedSteerGateState("held")).toBe(false);
  });

  it("expires exactly at the recovery bound, never before it", () => {
    const gate = {
      state: "holding" as const,
      gapStartedAt: 1_000,
      armedActiveTurnId: null,
    };
    const at = (now: number) =>
      resolveQueuedSteerGateTransition({
        gate,
        phase: "ready",
        sessionErrored: false,
        activeTurnId: null,
        now,
      });
    expect(at(1_000 + QUEUED_STEER_GATE_TIMEOUT_MS - 1)).toMatchObject({
      kind: "hold",
      expiresInMs: 1,
    });
    expect(at(1_000 + QUEUED_STEER_GATE_TIMEOUT_MS)).toEqual({
      kind: "clear",
      state: "expired",
    });
  });

  it("re-arms while the original turn still runs, then holds through the gap", () => {
    const armed = { state: "armed" as const, gapStartedAt: null, armedActiveTurnId: "turn-1" };
    const stillRunning = resolveQueuedSteerGateTransition({
      gate: armed,
      phase: "running",
      sessionErrored: false,
      activeTurnId: "turn-1",
      now: 5_000,
    });
    expect(stillRunning).toEqual({
      kind: "hold",
      gate: { state: "armed", gapStartedAt: null, armedActiveTurnId: "turn-1" },
      expiresInMs: null,
    });
    const gap = resolveQueuedSteerGateTransition({
      gate: armed,
      phase: "ready",
      sessionErrored: false,
      activeTurnId: null,
      now: 6_000,
    });
    expect(gap).toMatchObject({ kind: "hold", gate: { state: "holding", gapStartedAt: 6_000 } });
  });

  it("clears through the clear outcome, never by assignment", () => {
    const cleared = resolveQueuedSteerGateTransition({
      gate: { state: "holding", gapStartedAt: 1_000, armedActiveTurnId: "turn-1" },
      phase: "running",
      sessionErrored: false,
      activeTurnId: "turn-2",
      now: 2_000,
    });
    expect(cleared).toEqual({ kind: "clear", state: "cleared" });
  });
});

describe("pending turn dispatch lifecycle matrix", () => {
  for (const from of PENDING_STATES) {
    for (const to of PENDING_STATES) {
      const legal = PENDING_LEGAL.has(`${from}->${to}`);
      it(`${from} -> ${to} is ${legal ? "legal" : "illegal"}`, () => {
        expect(canTransitionPendingTurnDispatch(from, to)).toBe(legal);
        if (legal) {
          expect(() => assertPendingTurnDispatchTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertPendingTurnDispatchTransition(from, to)).toThrow(
            `Illegal pending turn dispatch transition: ${from} -> ${to}`,
          );
        }
      });
    }
  }

  it("declares exactly the hand-written edge set", () => {
    const declared = PENDING_STATES.flatMap((from) =>
      (PENDING_TURN_DISPATCH_TRANSITIONS[from] as ReadonlyArray<PendingTurnDispatchState>).map(
        (to) => `${from}->${to}`,
      ),
    );
    expect(new Set(declared)).toEqual(PENDING_LEGAL);
    expect(isPendingTurnDispatchState("expired")).toBe(true);
    expect(isPendingTurnDispatchState("pending")).toBe(false);
  });

  it("derives armed, cleared and expired from the one timestamp", () => {
    expect(pendingTurnDispatchStateOf({ armedAt: undefined, now: 0, maxAgeMs: 30_000 })).toBe(
      "cleared",
    );
    expect(pendingTurnDispatchStateOf({ armedAt: 1_000, now: 31_000, maxAgeMs: 30_000 })).toBe(
      "armed",
    );
    expect(pendingTurnDispatchStateOf({ armedAt: 1_000, now: 31_001, maxAgeMs: 30_000 })).toBe(
      "expired",
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("clears a late dispatch failure after the watchdog expired without throwing", () => {
    const threadId = "late-dispatch-failure" as ThreadId;
    vi.useFakeTimers();
    vi.setSystemTime(0);
    // Order: arm, the watchdog stops trusting the marker, the late dispatch
    // failure rolls back and clears it.
    markPendingTurnDispatch(threadId);
    vi.setSystemTime(PENDING_TURN_DISPATCH_MAX_AGE_MS + 1);
    expect(pendingTurnDispatchState(threadId)).toBe("expired");
    expect(() => clearPendingTurnDispatch(threadId)).not.toThrow();
    expect(pendingTurnDispatchState(threadId)).toBe("cleared");
    expect(hasPendingTurnDispatch(threadId)).toBe(false);
  });

  it("arms, clears and expires on the manager's clock", () => {
    const threadId = "pending-thread" as ThreadId;
    vi.useFakeTimers();
    vi.setSystemTime(0);

    markPendingTurnDispatch(threadId);
    expect(pendingTurnDispatchState(threadId)).toBe("armed");
    expect(hasPendingTurnDispatch(threadId)).toBe(true);

    vi.setSystemTime(PENDING_TURN_DISPATCH_MAX_AGE_MS + 1);
    expect(pendingTurnDispatchState(threadId)).toBe("expired");
    expect(hasPendingTurnDispatch(threadId)).toBe(false);
    // The lazy expiry dropped the marker, so the next mark re-arms cleanly.
    markPendingTurnDispatch(threadId);
    expect(pendingTurnDispatchState(threadId)).toBe("armed");

    clearPendingTurnDispatch(threadId);
    expect(pendingTurnDispatchState(threadId)).toBe("cleared");
    expect(hasPendingTurnDispatch(threadId)).toBe(false);
  });
});
