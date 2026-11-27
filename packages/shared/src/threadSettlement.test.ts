import { describe, expect, it } from "vitest";

import {
  THREAD_SETTLEMENT_EDGES,
  THREAD_SETTLEMENT_EVENTS,
  THREAD_SETTLEMENT_STATES,
  canApplyThreadSettlementEvent,
  canTransitionThreadSettlement,
  isThreadSettled,
  resolveThreadSettlementState,
  threadSettlementMetadataPatch,
  threadSettlementStateAfter,
  threadSettlementStatesAfter,
  type ThreadSettlementEvent,
  type ThreadSettlementState,
} from "./threadSettlement";

const AT = "2026-11-27T06:00:00.000Z";

const LEGAL: ReadonlyArray<readonly [ThreadSettlementState, ThreadSettlementEvent]> = [
  ["unsettled", "settle"],
  ["settled", "settle"],
  ["settled", "unsettle"],
  ["reminded", "unsettle"],
  ["reminded", "settle"],
  ["snoozed", "settle"],
  ["snoozed", "unsettle"],
  ["unsettled", "snooze"],
  ["settled", "snooze"],
  ["snoozed", "snooze"],
  ["snoozed", "cancel-snooze"],
  ["snoozed", "reminder-due"],
  ["reminded", "dismiss-reminder"],
];

describe("thread settlement machine", () => {
  it("declares four states; settled and snoozed both read as Done", () => {
    expect(THREAD_SETTLEMENT_STATES).toEqual(["unsettled", "settled", "snoozed", "reminded"]);
    for (const state of THREAD_SETTLEMENT_STATES) {
      expect(isThreadSettled(state)).toBe(state === "settled" || state === "snoozed");
    }
  });

  it.each(LEGAL)("walks %s --%s", (from, event) => {
    expect(canApplyThreadSettlementEvent(from, event)).toBe(true);
    expect(threadSettlementStatesAfter(from, event).length).toBeGreaterThan(0);
  });

  it("rejects every edge the table does not declare", () => {
    const declared = new Set(THREAD_SETTLEMENT_EDGES.map((edge) => `${edge.from}:${edge.to}`));
    for (const from of THREAD_SETTLEMENT_STATES) {
      for (const to of THREAD_SETTLEMENT_STATES) {
        expect(canTransitionThreadSettlement(from, to), `${from} -> ${to}`).toBe(
          declared.has(`${from}:${to}`),
        );
      }
    }
  });

  it("refuses an expiry without a snooze", () => {
    expect(canApplyThreadSettlementEvent("unsettled", "reminder-due")).toBe(false);
    expect(canApplyThreadSettlementEvent("settled", "reminder-due")).toBe(false);
    expect(canApplyThreadSettlementEvent("reminded", "reminder-due")).toBe(false);
  });

  it("settles a reminded thread and dismisses its reminder", () => {
    expect(threadSettlementStateAfter("reminded", "settle", {})).toBe("settled");
    expect(threadSettlementMetadataPatch({ state: "reminded", event: "settle", at: AT })).toEqual({
      settledAt: AT,
      snoozeReminderAt: null,
    });
  });

  it("declares every named event", () => {
    for (const edge of THREAD_SETTLEMENT_EDGES) {
      expect(THREAD_SETTLEMENT_EVENTS).toContain(edge.event);
    }
  });
});

describe("resolveThreadSettlementState", () => {
  it("reads the three columns in precedence order", () => {
    expect(resolveThreadSettlementState({})).toBe("unsettled");
    expect(resolveThreadSettlementState({ settledAt: AT })).toBe("settled");
    expect(resolveThreadSettlementState({ settledAt: AT, snoozeReminderAt: AT })).toBe("reminded");
    expect(resolveThreadSettlementState({ settledAt: AT, snoozedUntil: AT })).toBe("snoozed");
  });
});

describe("threadSettlementMetadataPatch", () => {
  it("settles and unsettles without touching snooze fields", () => {
    expect(threadSettlementMetadataPatch({ state: "unsettled", event: "settle", at: AT })).toEqual({
      settledAt: AT,
    });
    expect(threadSettlementMetadataPatch({ state: "settled", event: "unsettle", at: AT })).toEqual({
      settledAt: null,
    });
  });

  it("writes Done and its undo while snoozed without touching the deadline", () => {
    expect(threadSettlementMetadataPatch({ state: "snoozed", event: "settle", at: AT })).toEqual({
      settledAt: AT,
    });
    expect(threadSettlementMetadataPatch({ state: "snoozed", event: "unsettle", at: AT })).toEqual({
      settledAt: null,
    });
  });

  it("keeps a Done thread Done while it is snoozed", () => {
    expect(
      threadSettlementMetadataPatch({
        state: "settled",
        event: "snooze",
        at: AT,
        snoozedUntil: "2026-11-28T06:00:00.000Z",
      }),
    ).toEqual({ snoozedUntil: "2026-11-28T06:00:00.000Z", snoozeReminderAt: null });
  });

  it("clears settlement only through the explicit reminder edge", () => {
    expect(
      threadSettlementMetadataPatch({ state: "snoozed", event: "reminder-due", at: AT }),
    ).toEqual({ snoozedUntil: null, snoozeReminderAt: AT, settledAt: null });
    // Cancelling a snooze never clears settlement.
    expect(
      threadSettlementMetadataPatch({ state: "snoozed", event: "cancel-snooze", at: AT }),
    ).toEqual({ snoozedUntil: null, snoozeReminderAt: null });
  });

  it("writes nothing for an illegal event", () => {
    expect(
      threadSettlementMetadataPatch({ state: "unsettled", event: "reminder-due", at: AT }),
    ).toEqual({});
  });

  it("returns to the recorded Done state when a reminder or snooze is dismissed", () => {
    expect(threadSettlementStateAfter("snoozed", "cancel-snooze", { settledAt: AT })).toBe(
      "settled",
    );
    expect(threadSettlementStateAfter("snoozed", "cancel-snooze", { settledAt: null })).toBe(
      "unsettled",
    );
    expect(threadSettlementStateAfter("reminded", "dismiss-reminder", { settledAt: null })).toBe(
      "unsettled",
    );
  });

  it("walks a full Done -> snooze -> reminder -> re-snooze cycle", () => {
    let state: ThreadSettlementState = "unsettled";
    state = threadSettlementStateAfter(state, "settle", {});
    expect(state).toBe("settled");
    state = threadSettlementStateAfter(state, "snooze", {});
    expect(state).toBe("snoozed");
    state = threadSettlementStateAfter(state, "reminder-due", {});
    expect(state).toBe("reminded");
    state = threadSettlementStateAfter(state, "snooze", {});
    expect(state).toBe("snoozed");
    // The reminder cleared settlement, so cancelling now lands in the inbox.
    expect(threadSettlementStateAfter(state, "cancel-snooze", { settledAt: null })).toBe(
      "unsettled",
    );
  });
});
