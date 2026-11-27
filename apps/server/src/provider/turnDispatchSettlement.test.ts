import { describe, expect, it } from "vitest";

import {
  TURN_DISPATCH_SETTLEMENT_STATES,
  TURN_DISPATCH_SETTLEMENT_TRANSITIONS,
  TurnDispatchSettlement,
  assertTurnDispatchSettlementTransition,
  canTransitionTurnDispatchSettlement,
  isTurnDispatchResultRetained,
  isTurnDispatchSettlementFinal,
} from "./turnDispatchSettlement";

const states = TURN_DISPATCH_SETTLEMENT_STATES;

describe("turn dispatch settlement machine", () => {
  it("declares a row for every state", () => {
    expect(Object.keys(TURN_DISPATCH_SETTLEMENT_TRANSITIONS).toSorted()).toEqual(
      [...states].toSorted(),
    );
  });

  it("walks every legal edge and rejects every illegal edge", () => {
    for (const from of states) {
      const legal = TURN_DISPATCH_SETTLEMENT_TRANSITIONS[from] as ReadonlyArray<
        (typeof states)[number]
      >;
      for (const to of states) {
        const expected = legal.includes(to);
        expect(canTransitionTurnDispatchSettlement(from, to), `${from} -> ${to}`).toBe(expected);
        if (expected) {
          expect(() => assertTurnDispatchSettlementTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertTurnDispatchSettlementTransition(from, to)).toThrow(
            `Invalid turn dispatch settlement transition: ${from} -> ${to}`,
          );
        }
      }
      expect(legal).not.toContain(from);
    }
  });

  it("never lets a final generation move again", () => {
    for (const final of ["persisted", "rolled-back"] as const) {
      expect(TURN_DISPATCH_SETTLEMENT_TRANSITIONS[final]).toEqual([]);
      for (const to of states) {
        expect(canTransitionTurnDispatchSettlement(final, to)).toBe(false);
      }
    }
  });

  it("only promotes a retained success and never a dispatch still in flight", () => {
    expect(
      states.filter((state) => canTransitionTurnDispatchSettlement(state, "promoted")),
    ).toEqual(["success"]);
    expect(canTransitionTurnDispatchSettlement("dispatch-in-flight", "promoted")).toBe(false);
    expect(canTransitionTurnDispatchSettlement("promoted", "persisted")).toBe(true);
  });

  it("partitions retained and final results", () => {
    expect(states.filter(isTurnDispatchResultRetained)).toEqual(["success", "promoted"]);
    expect(states.filter(isTurnDispatchSettlementFinal)).toEqual(["persisted", "rolled-back"]);
    expect(states.filter((state) => isTurnDispatchResultRetained(state))).not.toContain("idle");
  });
});

describe("TurnDispatchSettlement", () => {
  it("settles a successful dispatch into a persisted row", () => {
    const settlement = new TurnDispatchSettlement();
    expect(settlement.begin()).toBe(true);
    expect(settlement.succeed()).toBe(true);
    expect(settlement.retained).toBe(true);
    expect(settlement.persist()).toBe(true);
    expect(settlement.final).toBe(true);
  });

  it("promotes an older retained result and then persists it", () => {
    const older = new TurnDispatchSettlement("success");
    expect(older.promote()).toBe(true);
    expect(older.state).toBe("promoted");
    expect(older.persist()).toBe(true);
  });

  it("rolls back a retained result when the binding write fails", () => {
    const settlement = new TurnDispatchSettlement("success");
    expect(settlement.rollback()).toBe(true);
    expect(settlement.persist()).toBe(false);
    expect(settlement.state).toBe("rolled-back");
  });

  it("rejects a result that settles before it was dispatched", () => {
    const settlement = new TurnDispatchSettlement();
    expect(settlement.succeed()).toBe(false);
    expect(settlement.persist()).toBe(false);
    expect(settlement.state).toBe("idle");
  });

  it("discards a retained result when its session exits", () => {
    const retained = new TurnDispatchSettlement("success");
    expect(retained.discard()).toBe(true);
    expect(retained.state).toBe("rolled-back");
    expect(retained.final).toBe(true);
    expect(retained.persist()).toBe(false);
  });

  it("refuses to discard a generation that already settled", () => {
    const persisted = new TurnDispatchSettlement("persisted");
    expect(persisted.discard()).toBe(false);
    expect(persisted.state).toBe("persisted");
  });
});
