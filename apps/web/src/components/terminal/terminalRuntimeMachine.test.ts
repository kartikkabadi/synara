// FILE: terminalRuntimeMachine.test.ts
// Purpose: Lifecycle matrix for the web terminal runtime status machine.
// Layer: Terminal runtime unit test.
// Covers: every legal edge, the no-op rule for re-entering a status, and the
// illegal self edges the single status setter never attempts.

import { describe, expect, it } from "vitest";

import {
  assertTerminalRuntimeTransition,
  canTransitionTerminalRuntime,
  isTerminalRuntimeStatus,
  TERMINAL_RUNTIME_TRANSITIONS,
  completeTerminalReplay,
  terminalReplayCompletionIsCurrent,
  terminalRuntimeIsBusy,
  terminalRuntimeTransitionIsNoop,
} from "./terminalRuntimeMachine";
import type { TerminalRuntimeStatus } from "./terminalRuntimeTypes";

const STATUSES: ReadonlyArray<TerminalRuntimeStatus> = [
  "connecting",
  "replaying",
  "ready",
  "exited",
  "error",
];

describe("terminal runtime lifecycle matrix", () => {
  it("matches the status union declared by the runtime types", () => {
    const declared: ReadonlyArray<TerminalRuntimeStatus> = STATUSES;
    expect(new Set(Object.keys(TERMINAL_RUNTIME_TRANSITIONS))).toEqual(new Set(declared));
  });

  for (const from of STATUSES) {
    for (const to of STATUSES) {
      const self = from === to;
      it(`${from} -> ${to} is ${self ? "a no-op" : "legal"}`, () => {
        if (self) {
          expect(terminalRuntimeTransitionIsNoop(from, to)).toBe(true);
          expect(canTransitionTerminalRuntime(from, to)).toBe(false);
          expect(() => assertTerminalRuntimeTransition(from, to)).toThrow(
            `Illegal terminal runtime transition: ${from} -> ${to}`,
          );
          return;
        }
        expect(terminalRuntimeTransitionIsNoop(from, to)).toBe(false);
        expect(canTransitionTerminalRuntime(from, to)).toBe(true);
        expect(() => assertTerminalRuntimeTransition(from, to)).not.toThrow();
      });
    }
  }

  it("drops a replay completion from before an exit", () => {
    let applied = 0;
    // Exit bumped the generation from 3 to 4 after this replay was queued.
    completeTerminalReplay({
      disposed: false,
      startedGeneration: 3,
      currentGeneration: 4,
      onParsed: () => {
        applied += 1;
      },
    });
    expect(applied).toBe(0);
    // The matching generation still completes (a live replay).
    completeTerminalReplay({
      disposed: false,
      startedGeneration: 4,
      currentGeneration: 4,
      onParsed: () => {
        applied += 1;
      },
    });
    expect(applied).toBe(1);
  });

  it("drops a replay completion superseded by a newer replay", () => {
    let applied = 0;
    completeTerminalReplay({
      disposed: false,
      startedGeneration: 6,
      currentGeneration: 7,
      onParsed: () => {
        applied += 1;
      },
    });
    expect(applied).toBe(0);
  });

  it("treats connecting and replaying as busy, the rest as settled", () => {
    expect(STATUSES.filter(terminalRuntimeIsBusy)).toEqual(["connecting", "replaying"]);
    expect(isTerminalRuntimeStatus("ready")).toBe(true);
    expect(isTerminalRuntimeStatus("open")).toBe(false);
  });

  it("walks open, replay, live, exit and revival", () => {
    const statuses = ["connecting", "replaying", "ready", "exited", "ready"] as const;
    for (let index = 1; index < statuses.length; index += 1) {
      expect(
        canTransitionTerminalRuntime(statuses[index - 1]!, statuses[index]!),
        `${statuses[index - 1]} -> ${statuses[index]}`,
      ).toBe(true);
    }
  });
});
