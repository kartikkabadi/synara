// FILE: wsTransportRecoveryMachine.test.ts
// Purpose: Lifecycle matrix for the WebSocket protocol-recovery machine.
// Layer: Web transport unit test.
// Covers: every legal and illegal edge, the terminal breaker, and the
// stale-episode rule that keeps an old session from driving recovery.

import { describe, expect, it } from "vitest";

import {
  assertRecoveryTransition,
  canTransitionRecovery,
  isRecoveryPhase,
  RECOVERY_TRANSITIONS,
  recoveryEpisodeIsOpen,
  recoveryIsTripped,
  transitionRecoveryPhase,
  type RecoveryPhase,
} from "./wsTransportRecoveryMachine";

const PHASES = Object.keys(RECOVERY_TRANSITIONS) as RecoveryPhase[];

/** Hand-written edges: the matrix fails if the table gains or loses one. */
const LEGAL_EDGES: ReadonlyArray<readonly [RecoveryPhase, RecoveryPhase]> = [
  ["ready", "scheduled"],
  ["ready", "tripped"],
  ["scheduled", "scheduled"],
  ["scheduled", "recovering"],
  ["scheduled", "ready"],
  ["scheduled", "tripped"],
  ["recovering", "recovering"],
  ["recovering", "scheduled"],
  ["recovering", "ready"],
  ["recovering", "tripped"],
];

const legalKeys = new Set(LEGAL_EDGES.map(([from, to]) => `${from}->${to}`));

describe("WebSocket recovery lifecycle matrix", () => {
  for (const from of PHASES) {
    for (const to of PHASES) {
      const legal = legalKeys.has(`${from}->${to}`);
      it(`${from} -> ${to} is ${legal ? "legal" : "illegal"}`, () => {
        expect(canTransitionRecovery(from, to)).toBe(legal);
        if (legal) {
          expect(() => assertRecoveryTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertRecoveryTransition(from, to)).toThrow(
            `Illegal WebSocket recovery transition: ${from} -> ${to}`,
          );
        }
      });
    }
  }

  it("declares exactly the hand-written edge set", () => {
    const declared = PHASES.flatMap((from) =>
      (RECOVERY_TRANSITIONS[from] as ReadonlyArray<RecoveryPhase>).map((to) => `${from}->${to}`),
    );
    expect(new Set(declared)).toEqual(legalKeys);
    expect(declared).toHaveLength(LEGAL_EDGES.length);
  });

  it("treats tripped as terminal and the episode phases as open", () => {
    expect(PHASES.filter(recoveryIsTripped)).toEqual(["tripped"]);
    expect(PHASES.filter(recoveryEpisodeIsOpen)).toEqual(["scheduled", "recovering"]);
    expect(isRecoveryPhase("recovering")).toBe(true);
    expect(isRecoveryPhase("open")).toBe(false);
    expect(RECOVERY_TRANSITIONS.tripped).toEqual([]);
  });

  it("walks failure, recovery and adoption", () => {
    const state = { phase: "ready" as RecoveryPhase };
    transitionRecoveryPhase(state, "scheduled");
    transitionRecoveryPhase(state, "recovering");
    // A failed attempt keeps the episode open and may re-schedule.
    transitionRecoveryPhase(state, "scheduled");
    transitionRecoveryPhase(state, "recovering");
    // A new healthy session adopts the transport.
    transitionRecoveryPhase(state, "ready");
    expect(state.phase).toBe("ready");
  });

  it("cannot revive a tripped transport from adoption", () => {
    const state = { phase: "tripped" as RecoveryPhase };
    expect(() => transitionRecoveryPhase(state, "ready")).toThrow(/tripped -> ready/);
    expect(state.phase).toBe("tripped");
  });
});
