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
