import type { HostConnectionState } from "@synara/contracts";
import { AccountApiError } from "@synara/shared/account";
import { describe, expect, it } from "vitest";

import {
  HOST_CONNECTION_ATTENTION_STATES,
  HOST_CONNECTION_STATES,
  HOST_CONNECTION_TRANSITIONS,
  assertHostConnectionTransition,
  attentionRetryDelayMs,
  backgroundRetryDelayMs,
  canTransitionHostConnection,
  hostConnectionRetryDelayMs,
  isHostConnectionAttentionState,
} from "./hostConnectionLifecycle";

const states = HOST_CONNECTION_STATES;

describe("host connection state machine", () => {
  it("declares a row for every contract state", () => {
    expect(Object.keys(HOST_CONNECTION_TRANSITIONS).toSorted()).toEqual([...states].toSorted());
  });

  it("walks every legal edge and rejects every illegal edge", () => {
    for (const from of states) {
      const legal = HOST_CONNECTION_TRANSITIONS[from] as ReadonlyArray<HostConnectionState>;
      for (const to of states) {
        const expected = legal.includes(to);
        expect(canTransitionHostConnection(from, to), `${from} -> ${to}`).toBe(expected);
        if (expected) {
          expect(() => assertHostConnectionTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertHostConnectionTransition(from, to)).toThrow(
            `Invalid host connection transition: ${from} -> ${to}`,
          );
        }
      }
      expect(legal).not.toContain(from);
    }
  });

  it("lets a stopped host be reconnected but not silently connected", () => {
    expect(HOST_CONNECTION_TRANSITIONS.stopped).toEqual(["connecting"]);
    for (const to of states) {
      if (to !== "connecting") expect(canTransitionHostConnection("stopped", to)).toBe(false);
    }
  });

  it("keeps revoked trust recoverable only through a fresh connect", () => {
    expect(HOST_CONNECTION_TRANSITIONS.revoked).toEqual(["connecting", "stopped"]);
    expect(HOST_CONNECTION_TRANSITIONS.incompatible).toEqual(["connecting", "stopped"]);
  });

  it("names the four attention states", () => {
    expect(states.filter(isHostConnectionAttentionState)).toEqual([
      ...HOST_CONNECTION_ATTENTION_STATES,
    ]);
  });
});

describe("host connection retry authority", () => {
  it("keeps the registry's short interactive doubling and 30 s cap", () => {
    const delays = [1, 2, 3, 7, 20].map((failures) =>
      hostConnectionRetryDelayMs({ intent: "interactive", failures, state: "reconnecting" }),
    );
    expect(delays).toEqual([1_000, 2_000, 4_000, 30_000, 30_000]);
  });

  it("never waits for an interactive dial that is not reconnecting", () => {
    for (const state of ["connected", "idle", "needs-sign-in", "revoked", "stopped"] as const) {
      expect(hostConnectionRetryDelayMs({ intent: "interactive", failures: 3, state })).toBe(0);
    }
  });

  it("keeps the supervisor's fast 30 s window for ten failures", () => {
    const delays = [1, 2, 3, 10].map((failures) => backgroundRetryDelayMs(failures, undefined));
    expect(delays).toEqual([2_000, 4_000, 8_000, 30_000]);
  });

  it("slows past the fast window and caps at five minutes", () => {
    expect(backgroundRetryDelayMs(11, undefined)).toBe(60_000);
    expect(backgroundRetryDelayMs(12, undefined)).toBe(120_000);
    expect(backgroundRetryDelayMs(40, undefined)).toBe(300_000);
  });

  it("uses the slow cadence for attention states and account refusals", () => {
    expect(attentionRetryDelayMs(1)).toBe(60_000);
    expect(attentionRetryDelayMs(3)).toBe(240_000);
    expect(
      hostConnectionRetryDelayMs({
        intent: "background",
        failures: 1,
        state: "reconnecting",
        error: new AccountApiError({ code: "unauthorized", status: 403, message: "no" }),
      }),
    ).toBe(60_000);
  });
});
