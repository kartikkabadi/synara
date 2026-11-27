import { ProviderSessionStatus } from "@synara/contracts";
import type { ProviderRuntimeEvent } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_PERSISTED_SESSION_STATUS,
  PROVIDER_SESSION_TRANSITIONS,
  RUNTIME_SESSION_STATUS_TO_PROVIDER_SESSION_STATUS,
  assertProviderSessionTransition,
  bindingStatusForProviderSession,
  bindingStatusForRuntimeEvent,
  bridgeProviderSessionStatus,
  canTransitionProviderSession,
  isProviderSessionLive,
  providerSessionStatusForBinding,
  providerSessionStatusForRuntime,
} from "./providerSessionStatus";

const statuses = ProviderSessionStatus.literals;

function sessionWith(status: ProviderSessionStatus) {
  return { status } as Parameters<typeof bindingStatusForProviderSession>[0];
}

function eventWith(
  type: string,
  payload: Record<string, unknown> = {},
  turnId?: string,
): ProviderRuntimeEvent {
  return {
    type,
    payload,
    ...(turnId !== undefined ? { turnId } : {}),
  } as unknown as ProviderRuntimeEvent;
}

describe("provider session status machine", () => {
  it("declares a transition row for every contract status", () => {
    expect(Object.keys(PROVIDER_SESSION_TRANSITIONS).toSorted()).toEqual([...statuses].toSorted());
  });

  it("walks every legal edge and rejects every illegal edge", () => {
    for (const from of statuses) {
      const legal = PROVIDER_SESSION_TRANSITIONS[from] as ReadonlyArray<ProviderSessionStatus>;
      for (const to of statuses) {
        const expected = legal.includes(to);
        expect(canTransitionProviderSession(from, to), `${from} -> ${to}`).toBe(expected);
        if (expected) {
          expect(() => assertProviderSessionTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertProviderSessionTransition(from, to)).toThrow(
            `Invalid provider session transition: ${from} -> ${to}`,
          );
        }
      }
      // Restating a status is not an edge: the table is about changes.
      expect(legal).not.toContain(from);
    }
  });

  it("lets nothing leave a closed session", () => {
    expect(PROVIDER_SESSION_TRANSITIONS.closed).toEqual([]);
    for (const to of statuses) expect(canTransitionProviderSession("closed", to)).toBe(false);
  });

  it("reaches every status from connecting except its own", () => {
    expect(PROVIDER_SESSION_TRANSITIONS.connecting).toEqual(
      expect.arrayContaining(statuses.filter((status) => status !== "connecting")),
    );
  });

  it("allows a same-session retry after a failed turn, but not a silent recovery", () => {
    expect(PROVIDER_SESSION_TRANSITIONS.error).toEqual(["connecting", "running", "closed"]);
    expect(canTransitionProviderSession("error", "running")).toBe(true);
    expect(canTransitionProviderSession("error", "ready")).toBe(false);
  });
});

describe("runtime state mapping", () => {
  it("maps every runtime state, and starting is the status that emits connecting", () => {
    const runtimeStates = ["starting", "ready", "running", "waiting", "stopped", "error"] as const;
    expect(Object.keys(RUNTIME_SESSION_STATUS_TO_PROVIDER_SESSION_STATUS).toSorted()).toEqual(
      [...runtimeStates].toSorted(),
    );
    expect(providerSessionStatusForRuntime("starting")).toBe("connecting");
    expect(providerSessionStatusForRuntime("waiting")).toBe("ready");
    expect(providerSessionStatusForRuntime("stopped")).toBe("closed");
    for (const state of runtimeStates) {
      expect(statuses).toContain(providerSessionStatusForRuntime(state));
    }
  });

  it("treats an adapter session's durable status as starting until it is usable", () => {
    expect(bindingStatusForProviderSession(sessionWith("connecting"))).toBe("starting");
    expect(bindingStatusForProviderSession(sessionWith("ready"))).toBe("running");
    expect(bindingStatusForProviderSession(sessionWith("running"))).toBe("running");
    expect(bindingStatusForProviderSession(sessionWith("error"))).toBe("error");
    expect(bindingStatusForProviderSession(sessionWith("closed"))).toBe("stopped");
  });
});

describe("runtime event mapping", () => {
  it("keeps a completed turn from claiming a live binding", () => {
    // The adapter is still ready; the binding must not be.
    expect(bindingStatusForRuntimeEvent(eventWith("turn.completed", {}, "turn-1"))).toBe("stopped");
    expect(bindingStatusForRuntimeEvent(eventWith("turn.aborted", {}, "turn-1"))).toBe("stopped");
    expect(bindingStatusForRuntimeEvent(eventWith("session.exited"))).toBe("stopped");
  });

  it("reports runtime errors and live activity", () => {
    expect(bindingStatusForRuntimeEvent(eventWith("runtime.error"))).toBe("error");
    expect(bindingStatusForRuntimeEvent(eventWith("turn.started", {}, "turn-1"))).toBe("running");
    expect(
      bindingStatusForRuntimeEvent(eventWith("session.state.changed", { state: "running" })),
    ).toBe("running");
    expect(
      bindingStatusForRuntimeEvent(eventWith("session.state.changed", { state: "error" })),
    ).toBe("error");
  });

  it("stops a compacted idle thread but keeps a compacting turn running", () => {
    expect(
      bindingStatusForRuntimeEvent(
        eventWith("thread.state.changed", { state: "compacted" }),
        undefined,
      ),
    ).toBe("stopped");
    expect(
      bindingStatusForRuntimeEvent(
        eventWith("thread.state.changed", { state: "compacted" }, "turn-1"),
        "turn-1",
      ),
    ).toBe("running");
    expect(
      bindingStatusForRuntimeEvent(eventWith("thread.state.changed", { state: "archived" })),
    ).toBe("stopped");
    expect(
      bindingStatusForRuntimeEvent(eventWith("thread.state.changed", { state: "error" })),
    ).toBe("error");
  });
});

describe("binding bridge", () => {
  it("prefers a live adapter observation over the persisted hope", () => {
    expect(bridgeProviderSessionStatus({ live: "ready", binding: "stopped" })).toBe("ready");
    expect(bridgeProviderSessionStatus({ live: "closed", binding: "running" })).toBe("closed");
  });

  it("never invents a live session from an absent binding", () => {
    expect(bridgeProviderSessionStatus({})).toBe("closed");
    expect(providerSessionStatusForBinding(undefined)).toBe("closed");
    expect(providerSessionStatusForBinding("unknown")).toBe("closed");
    expect(providerSessionStatusForBinding(DEFAULT_PERSISTED_SESSION_STATUS)).toBe("running");
  });

  it("treats connecting, ready and running as usable and the rest as settled", () => {
    expect(statuses.filter(isProviderSessionLive)).toEqual(["connecting", "ready", "running"]);
  });
});
