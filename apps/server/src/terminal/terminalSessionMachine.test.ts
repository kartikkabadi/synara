// FILE: terminalSessionMachine.test.ts
// Purpose: Lifecycle matrix for the server terminal session machine.
// Layer: Terminal infrastructure unit test.
// Covers: every legal and illegal edge, plus the double-start and double-stop
// sequences the manager relies on.

import { describe, expect, it } from "vitest";

import {
  assertTerminalSessionTransition,
  canTransitionTerminalSession,
  isTerminalSessionStatus,
  TERMINAL_SESSION_TRANSITIONS,
  transitionTerminalSession,
} from "./terminalSessionMachine.ts";
import type { TerminalSessionStatus } from "@synara/contracts";

const STATES = Object.keys(TERMINAL_SESSION_TRANSITIONS) as TerminalSessionStatus[];

/** Hand-written edges: the matrix fails if the table gains or loses one. */
const LEGAL_EDGES: ReadonlyArray<readonly [TerminalSessionStatus, TerminalSessionStatus]> = [
  ["starting", "starting"],
  ["starting", "running"],
  ["starting", "error"],
  ["starting", "exited"],
  ["running", "starting"],
  ["running", "error"],
  ["running", "exited"],
  ["exited", "starting"],
  ["exited", "exited"],
  ["error", "starting"],
  ["error", "error"],
  ["error", "exited"],
];

const legalKeys = new Set(LEGAL_EDGES.map(([from, to]) => `${from}->${to}`));

describe("terminal session lifecycle matrix", () => {
  for (const from of STATES) {
    for (const to of STATES) {
      const legal = legalKeys.has(`${from}->${to}`);
      it(`${from} -> ${to} is ${legal ? "legal" : "illegal"}`, () => {
        expect(canTransitionTerminalSession(from, to)).toBe(legal);
        if (legal) {
          expect(() => assertTerminalSessionTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertTerminalSessionTransition(from, to)).toThrow(
            `Illegal terminal session transition: ${from} -> ${to}`,
          );
        }
      });
    }
  }

  it("declares exactly the hand-written edge set", () => {
    const declared = STATES.flatMap((from) =>
      (TERMINAL_SESSION_TRANSITIONS[from] as ReadonlyArray<TerminalSessionStatus>).map(
        (to) => `${from}->${to}`,
      ),
    );
    expect(new Set(declared)).toEqual(legalKeys);
    expect(declared).toHaveLength(LEGAL_EDGES.length);
  });

  it("rejects a start that skips the running state", () => {
    expect(isTerminalSessionStatus("running")).toBe(true);
    expect(isTerminalSessionStatus("restarting")).toBe(false);
    expect(() => assertTerminalSessionTransition("exited", "running")).toThrow(
      "Illegal terminal session transition: exited -> running",
    );
  });

  it("allows a double start and a double stop", () => {
    const session = { status: "exited" as TerminalSessionStatus };
    // A restart: stop (already exited) then start again.
    transitionTerminalSession(session, "starting");
    transitionTerminalSession(session, "starting");
    transitionTerminalSession(session, "running");
    transitionTerminalSession(session, "exited");
    // Closing an already exited session is a no-op edge, not a crash.
    transitionTerminalSession(session, "exited");
    expect(session.status).toBe("exited");
  });

  it("records a spawn failure and recovers through starting", () => {
    const session = { status: "starting" as TerminalSessionStatus };
    transitionTerminalSession(session, "error");
    transitionTerminalSession(session, "starting");
    transitionTerminalSession(session, "running");
    expect(session.status).toBe("running");
  });
});
