import { MessageId, ThreadId, TurnId } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  PROJECTION_TURN_PHASE_BY_STATE,
  PROJECTION_TURN_PHASE_TRANSITIONS,
  ProjectionTurnPhase,
  ProjectionTurnState,
  canTransitionProjectionTurn,
  classifyProjectionTurn,
  isStartedProjectionTurn,
  isTerminalProjectionTurnPhase,
  projectionTurnPhaseOf,
  projectionTurnRowViolation,
  type ProjectionTurn,
} from "./ProjectionTurns.ts";

const phases = ProjectionTurnPhase.literals;

function row(overrides: Partial<ProjectionTurn> = {}): ProjectionTurn {
  return {
    threadId: ThreadId.makeUnsafe("thread-1"),
    turnId: TurnId.makeUnsafe("turn-1"),
    pendingMessageId: null,
    sourceProposedPlanThreadId: null,
    sourceProposedPlanId: null,
    assistantMessageId: MessageId.makeUnsafe("message-1"),
    state: "running",
    requestedAt: "2026-07-14T12:00:00.000Z",
    startedAt: "2026-07-14T12:00:01.000Z",
    completedAt: null,
    startedWithoutGitWorkspace: false,
    checkpointTurnCount: null,
    checkpointRef: null,
    checkpointStatus: null,
    checkpointFiles: [],
    ...overrides,
  };
}

describe("projection turn row phase", () => {
  it("maps every stored state to exactly one phase", () => {
    expect([...ProjectionTurnState.literals]).toEqual([
      "pending",
      "running",
      "interrupted",
      "completed",
      "error",
    ]);
    expect([...phases].toSorted()).toEqual(
      ProjectionTurnState.literals.map((state) => PROJECTION_TURN_PHASE_BY_STATE[state]).toSorted(),
    );
    for (const state of ProjectionTurnState.literals) {
      expect(PROJECTION_TURN_PHASE_BY_STATE[state], state).toBe(
        state === "pending" ? "pending-start" : state,
      );
    }
  });

  it("walks every legal phase edge and rejects every illegal one", () => {
    for (const from of phases) {
      for (const to of phases) {
        expect(canTransitionProjectionTurn(from, to), `${from} -> ${to}`).toBe(
          (PROJECTION_TURN_PHASE_TRANSITIONS[from] as ReadonlyArray<string>).includes(to),
        );
      }
    }
  });

  it("closes only completed and error", () => {
    for (const phase of phases) {
      const edgesToOthers = PROJECTION_TURN_PHASE_TRANSITIONS[phase].filter(
        (next) => next !== phase,
      );
      expect(isTerminalProjectionTurnPhase(phase), phase).toBe(edgesToOthers.length === 0);
    }
    expect(isTerminalProjectionTurnPhase("completed")).toBe(true);
    expect(isTerminalProjectionTurnPhase("error")).toBe(true);
    expect(isTerminalProjectionTurnPhase("interrupted")).toBe(false);
    expect(isTerminalProjectionTurnPhase("pending-start")).toBe(false);
  });

  it("replaces a placeholder with a started turn and never goes back", () => {
    expect(canTransitionProjectionTurn("pending-start", "running")).toBe(true);
    expect(canTransitionProjectionTurn("pending-start", "completed")).toBe(true);
    for (const started of ["running", "interrupted", "completed", "error"] as const) {
      expect(canTransitionProjectionTurn(started, "pending-start"), started).toBe(false);
    }
  });

  it("lets live reconciliation reopen only an interrupted turn", () => {
    expect(canTransitionProjectionTurn("interrupted", "running")).toBe(true);
    expect(canTransitionProjectionTurn("completed", "running")).toBe(false);
    expect(canTransitionProjectionTurn("error", "running")).toBe(false);
  });
});

describe("projection turn row identity", () => {
  it("accepts the placeholder and every started row", () => {
    expect(
      projectionTurnRowViolation(row({ turnId: null, state: "pending", startedAt: null })),
    ).toBeNull();
    for (const state of ["running", "interrupted", "completed", "error"] as const) {
      expect(projectionTurnRowViolation(row({ state })), state).toBeNull();
    }
  });

  it("rejects a placeholder that claims a turn state, and a turn that claims pending", () => {
    expect(projectionTurnRowViolation(row({ turnId: null, state: "running" }))).toBe(
      "started-state-without-turn-id",
    );
    expect(projectionTurnRowViolation(row({ turnId: null, state: "completed" }))).toBe(
      "started-state-without-turn-id",
    );
    expect(projectionTurnRowViolation(row({ state: "pending" }))).toBe(
      "pending-state-with-turn-id",
    );
  });

  it("reports the phase of a legal row and refuses an illegal one", () => {
    expect(projectionTurnPhaseOf(row({ turnId: null, state: "pending" }))).toBe("pending-start");
    expect(projectionTurnPhaseOf(row({ state: "interrupted" }))).toBe("interrupted");
    expect(() => projectionTurnPhaseOf(row({ turnId: null, state: "error" }))).toThrow(
      "started-state-without-turn-id",
    );
  });

  it("splits rows into the two identities without a turnId test at the call site", () => {
    const placeholder = classifyProjectionTurn(row({ turnId: null, state: "pending" }));
    expect(placeholder.kind).toBe("pending-start");
    expect(placeholder.row.turnId).toBeNull();

    const started = classifyProjectionTurn(
      row({ state: "completed", completedAt: "2026-07-14T12:01:00.000Z" }),
    );
    expect(started.kind).toBe("started");
    if (started.kind === "started") {
      expect(started.row.turnId).toBe("turn-1");
    }

    expect(isStartedProjectionTurn(row({ turnId: null, state: "pending" }))).toBe(false);
    expect(isStartedProjectionTurn(row({ state: "error" }))).toBe(true);
  });
});
