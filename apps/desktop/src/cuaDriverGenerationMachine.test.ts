// FILE: cuaDriverGenerationMachine.test.ts
// Purpose: Lifecycle matrix for the CUA driver generation machine.
// Layer: Desktop main-process unit test.
// Covers: every legal edge, every illegal edge, the usable/closed partitions,
// and the ledger sequences for spawn, input, retirement and admission closure.

import { describe, expect, it } from "vitest";

import {
  assertCuaDriverGenerationTransition,
  canTransitionCuaDriverGeneration,
  CUA_DRIVER_GENERATION_TRANSITIONS,
  CuaDriverGenerationLedger,
  cuaDriverAdmissionClosed,
  cuaDriverGenerationUsable,
  isCuaDriverGenerationState,
  type CuaDriverGenerationState,
} from "./cuaDriverGenerationMachine";

const STATES = Object.keys(CUA_DRIVER_GENERATION_TRANSITIONS) as CuaDriverGenerationState[];

/** Hand-written edges: the matrix fails if the table gains or loses one. */
const LEGAL_EDGES: ReadonlyArray<readonly [CuaDriverGenerationState, CuaDriverGenerationState]> = [
  ["absent", "spawning"],
  ["spawning", "handshake"],
  ["spawning", "retiring"],
  ["spawning", "retired"],
  ["handshake", "session-open"],
  ["handshake", "input-in-flight"],
  ["handshake", "retiring"],
  ["handshake", "retired"],
  ["session-open", "session-open"],
  ["session-open", "input-in-flight"],
  ["session-open", "retiring"],
  ["session-open", "retired"],
  ["input-in-flight", "input-in-flight"],
  ["input-in-flight", "session-open"],
  ["input-in-flight", "retiring"],
  ["input-in-flight", "retired"],
  ["input-in-flight", "admission-closed"],
  ["retiring", "retired"],
  ["retiring", "admission-closed"],
  ["retired", "spawning"],
];

const legalKeys = new Set(LEGAL_EDGES.map(([from, to]) => `${from}->${to}`));

describe("CUA driver generation lifecycle matrix", () => {
  for (const from of STATES) {
    for (const to of STATES) {
      const legal = legalKeys.has(`${from}->${to}`);
      it(`${from} -> ${to} is ${legal ? "legal" : "illegal"}`, () => {
        expect(canTransitionCuaDriverGeneration(from, to)).toBe(legal);
        if (legal) {
          expect(() => assertCuaDriverGenerationTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertCuaDriverGenerationTransition(from, to)).toThrow(
            `Illegal CUA driver generation transition: ${from} -> ${to}`,
          );
        }
      });
    }
  }

  it("declares exactly the hand-written edge set", () => {
    const declared = STATES.flatMap((from) =>
      (CUA_DRIVER_GENERATION_TRANSITIONS[from] as ReadonlyArray<CuaDriverGenerationState>).map(
        (to) => `${from}->${to}`,
      ),
    );
    expect(new Set(declared)).toEqual(legalKeys);
    expect(declared).toHaveLength(LEGAL_EDGES.length);
  });

  it("partitions usable generations and closed admission", () => {
    expect(STATES.filter(cuaDriverGenerationUsable)).toEqual([
      "handshake",
      "session-open",
      "input-in-flight",
    ]);
    expect(STATES.filter(cuaDriverAdmissionClosed)).toEqual(["admission-closed"]);
    expect(isCuaDriverGenerationState("retiring")).toBe(true);
    expect(isCuaDriverGenerationState("running")).toBe(false);
  });
});

describe("CUA driver generation ledger", () => {
  it("walks cold start, first action, cleanup and retirement", () => {
    const ledger = new CuaDriverGenerationLedger();
    expect(ledger.state).toBe("absent");
    ledger.transition("spawning");
    ledger.transition("handshake");
    ledger.transition("session-open");
    ledger.transition("input-in-flight");
    ledger.transition("session-open");
    ledger.transition("retiring");
    ledger.transition("retired");
    // A later call spawns a replacement rather than reusing the retired one.
    ledger.transition("spawning");
    expect(ledger.state).toBe("spawning");
  });

  it("never reopens admission once it closes", () => {
    const ledger = new CuaDriverGenerationLedger();
    ledger.transition("spawning");
    ledger.transition("handshake");
    ledger.transition("session-open");
    ledger.transition("input-in-flight");
    ledger.transition("admission-closed");
    expect(ledger.tryTransition("spawning")).toBe(false);
    expect(ledger.state).toBe("admission-closed");
    expect(() => ledger.transition("retired")).toThrow(/admission-closed -> retired/);
  });

  it("refuses a session jump that skips the handshake", () => {
    const ledger = new CuaDriverGenerationLedger();
    ledger.transition("spawning");
    expect(ledger.tryTransition("session-open")).toBe(false);
    expect(ledger.state).toBe("spawning");
  });
});
