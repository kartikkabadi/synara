import { describe, expect, it } from "vitest";

import {
  SIDECHAT_STATES,
  SIDECHAT_TRANSITIONS,
  canTransitionSidechat,
  isSidechatExpiryEligible,
  resolveSidechatState,
  sidechatThreadRunningEvidence,
  type SidechatState,
} from "./sidechatState";

const LEGAL: ReadonlyArray<readonly [SidechatState, SidechatState]> = [
  ["ordinary", "idle"],
  ["idle", "active"],
  ["idle", "running"],
  ["idle", "expired"],
  ["active", "idle"],
  ["active", "running"],
  ["active", "expired"],
  ["running", "idle"],
  ["running", "active"],
  ["running", "expired"],
];

describe("sidechat state machine", () => {
  it("declares five states and makes only idle expirable", () => {
    expect(SIDECHAT_STATES).toEqual(["ordinary", "active", "running", "idle", "expired"]);
    for (const state of SIDECHAT_STATES) {
      expect(isSidechatExpiryEligible(state)).toBe(state === "idle");
    }
  });

  it.each(LEGAL)("walks %s -> %s", (from, to) => {
    expect(canTransitionSidechat(from, to)).toBe(true);
  });

  it("rejects every edge the table does not declare", () => {
    const legal = new Set([
      ...LEGAL.map(([from, to]) => `${from}:${to}`),
      ...SIDECHAT_STATES.map((state) => `${state}:${state}`),
      "ordinary:ordinary",
      "ordinary:active",
      "ordinary:running",
    ]);
    for (const from of SIDECHAT_STATES) {
      for (const to of SIDECHAT_STATES) {
        expect(canTransitionSidechat(from, to), `${from} -> ${to}`).toBe(
          legal.has(`${from}:${to}`),
        );
      }
    }
  });

  it("cannot leave expired", () => {
    for (const to of SIDECHAT_STATES) {
      expect(canTransitionSidechat("expired", to)).toBe(to === "expired");
    }
  });

  it("keeps every declared transition legal", () => {
    for (const from of SIDECHAT_STATES) {
      for (const to of SIDECHAT_TRANSITIONS[from]) {
        expect(canTransitionSidechat(from, to), `${from} -> ${to}`).toBe(true);
      }
    }
  });
});

describe("resolveSidechatState", () => {
  it("reads a non-sidechat as ordinary regardless of other evidence", () => {
    expect(resolveSidechatState({ isSidechat: false, viewing: true, running: true })).toBe(
      "ordinary",
    );
  });

  it("lets expiry win over work and viewer evidence", () => {
    expect(
      resolveSidechatState({
        isSidechat: true,
        expiredAt: "2026-01-01",
        viewing: true,
        running: true,
      }),
    ).toBe("expired");
  });

  it("lets work win over a viewer", () => {
    expect(resolveSidechatState({ isSidechat: true, viewing: true, running: true })).toBe(
      "running",
    );
  });

  it("distinguishes a viewed sidechat from an idle one", () => {
    expect(resolveSidechatState({ isSidechat: true, viewing: true })).toBe("active");
    expect(resolveSidechatState({ isSidechat: true, viewing: false })).toBe("idle");
    expect(resolveSidechatState({ isSidechat: true })).toBe("idle");
  });

  it("only lets the idle reading expire", () => {
    for (const state of SIDECHAT_STATES) {
      expect(isSidechatExpiryEligible(state)).toBe(state === "idle");
    }
    expect(
      isSidechatExpiryEligible(resolveSidechatState({ isSidechat: true, viewing: true })),
    ).toBe(false);
  });

  it("reads live work through the thread busy machine", () => {
    expect(sidechatThreadRunningEvidence({ session: { status: "running" } })).toBe(true);
    expect(sidechatThreadRunningEvidence({ latestTurn: { state: "running" } })).toBe(true);
    expect(sidechatThreadRunningEvidence({ hasPendingUserInput: true })).toBe(true);
    expect(sidechatThreadRunningEvidence({ session: { status: "stopped" } })).toBe(false);
    expect(sidechatThreadRunningEvidence({})).toBe(false);
  });
});
