import { describe, expect, it } from "vitest";

import {
  ASSISTANT_SEGMENT_STATES,
  ASSISTANT_SEGMENT_TRANSITIONS,
  CHILD_SLOT_STATES,
  CHILD_SLOT_TRANSITIONS,
  DELIVERY_MATCH_EDGES,
  DELIVERY_MATCH_EVENTS,
  DELIVERY_MATCH_STATES,
  assistantSegmentStateFrom,
  canClaimChildSlot,
  canTransitionChildSlot,
  canTransitionDeliveryMatch,
  childSlotState,
  childSlotStateAfterClaim,
  deliveryMatchStatesAfter,
  isDeliveryMatchState,
  nextAssistantSegmentState,
  nextDeliveryMatchState,
  startsNewAssistantSegment,
  type AssistantSegmentEvent,
  type AssistantSegmentState,
  type DeliveryMatchState,
} from "./runtimeIngestionLifecycle";

describe("assistant segment machine", () => {
  it("walks every legal (state, event) edge", () => {
    for (const from of ASSISTANT_SEGMENT_STATES) {
      for (const event of ["delta", "row-making"] as const) {
        const to = nextAssistantSegmentState(from, event);
        expect(ASSISTANT_SEGMENT_STATES).toContain(to);
        expect(to).toBe(ASSISTANT_SEGMENT_TRANSITIONS[from][event]);
      }
    }
  });

  it("rejects an illegal segment edge", () => {
    // A row-making event cannot create text that was never streamed.
    expect(nextAssistantSegmentState("empty", "row-making")).toBe("empty");
    // An open segment can only move to a boundary or stay open.
    expect(nextAssistantSegmentState("open", "row-making")).toBe("boundary");
    expect(ASSISTANT_SEGMENT_STATES).not.toContain("closed");
  });

  it("starts a new segment on empty and boundary text only", () => {
    const expected: Record<AssistantSegmentState, boolean> = {
      empty: true,
      open: false,
      boundary: true,
    };
    for (const state of ASSISTANT_SEGMENT_STATES) {
      expect(startsNewAssistantSegment(state)).toBe(expected[state]);
    }
  });

  it("reads the legacy booleans as one state", () => {
    expect(assistantSegmentStateFrom({ hasText: false, splitPending: false })).toBe("empty");
    expect(assistantSegmentStateFrom({ hasText: true, splitPending: false })).toBe("open");
    expect(assistantSegmentStateFrom({ hasText: true, splitPending: true })).toBe("boundary");
  });

  it("round-trips a delta and a row-making event without losing text", () => {
    let state: AssistantSegmentState = "empty";
    const events: AssistantSegmentEvent[] = ["row-making", "delta", "delta", "row-making"];
    for (const event of events) {
      state = nextAssistantSegmentState(state, event);
    }
    expect(state).toBe("boundary");
    expect(nextAssistantSegmentState(state, "delta")).toBe("open");
  });
});

describe("delivery mode match machine", () => {
  it("declares an edge for every possible (state, event) pair", () => {
    for (const from of DELIVERY_MATCH_STATES) {
      for (const event of DELIVERY_MATCH_EVENTS) {
        // A turn cannot settle before it started, so awaiting-turn has no turn-settle edge.
        if (from === "awaiting-turn" && event === "turn-settle") {
          expect(deliveryMatchStatesAfter(from, event)).toEqual([]);
          expect(() => nextDeliveryMatchState(from, event)).toThrow("no edge");
          continue;
        }
        expect(deliveryMatchStatesAfter(from, event), `${from} on ${event}`).toHaveLength(1);
        expect(nextDeliveryMatchState(from, event)).toBe(
          deliveryMatchStatesAfter(from, event)[0],
        );
      }
    }
  });

  it("matches from either arrival direction", () => {
    expect(nextDeliveryMatchState("awaiting-turn", "turn-start")).toBe("matched");
    expect(nextDeliveryMatchState("awaiting-request", "request")).toBe("matched");
  });

  it("keeps a settled unmatched turn claiming one later request", () => {
    expect(nextDeliveryMatchState("awaiting-request", "turn-settle")).toBe(
      "settled-unmatched",
    );
    expect(nextDeliveryMatchState("settled-unmatched", "request")).toBe("settled-unmatched");
  });

  it("rejects an edge the table does not declare", () => {
    expect(canTransitionDeliveryMatch("matched", "settled-unmatched")).toBe(false);
    expect(canTransitionDeliveryMatch("settled-unmatched", "matched")).toBe(false);
    expect(isDeliveryMatchState("waiting")).toBe(false);
  });

  it("keeps every declared edge and guard in agreement", () => {
    const declared = new Set(DELIVERY_MATCH_EDGES.map((edge) => `${edge.from}:${edge.to}`));
    for (const from of DELIVERY_MATCH_STATES) {
      for (const to of DELIVERY_MATCH_STATES) {
        expect(canTransitionDeliveryMatch(from, to), `${from} -> ${to}`).toBe(
          declared.has(`${from}:${to}`),
        );
      }
    }
  });
});

describe("native child slot machine", () => {
  it("hydrates to open or full, never back to uninitialized", () => {
    expect(childSlotState({ initialized: false, size: 0, limit: 20 })).toBe("uninitialized");
    expect(childSlotState({ initialized: true, size: 0, limit: 20 })).toBe("open");
    expect(childSlotState({ initialized: true, size: 20, limit: 20 })).toBe("full");
    for (const from of CHILD_SLOT_STATES) {
      expect(canTransitionChildSlot(from, "uninitialized")).toBe(from === "uninitialized");
    }
  });

  it("admits claims until the limit and refuses them once full", () => {
    expect(canClaimChildSlot("uninitialized")).toBe(true);
    expect(canClaimChildSlot("open")).toBe(true);
    expect(canClaimChildSlot("full")).toBe(false);
  });

  it("moves open to full exactly on the last admitted child", () => {
    expect(childSlotStateAfterClaim({ state: "open", nextSize: 19, limit: 20 })).toBe("open");
    expect(childSlotStateAfterClaim({ state: "open", nextSize: 20, limit: 20 })).toBe("full");
    expect(childSlotStateAfterClaim({ state: "full", nextSize: 21, limit: 20 })).toBe("full");
  });

  it("keeps every declared child-slot transition legal", () => {
    for (const from of CHILD_SLOT_STATES) {
      for (const to of CHILD_SLOT_TRANSITIONS[from]) {
        expect(canTransitionChildSlot(from, to), `${from} -> ${to}`).toBe(true);
      }
    }
  });
});

// Compile-time check that the exported unions stay closed.
const _states: ReadonlyArray<DeliveryMatchState> = DELIVERY_MATCH_STATES;
void _states;
