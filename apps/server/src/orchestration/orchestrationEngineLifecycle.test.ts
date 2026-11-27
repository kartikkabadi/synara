import { describe, expect, it } from "vitest";

import {
  ORCHESTRATION_COMMAND_EXECUTION_STATES,
  ORCHESTRATION_COMMAND_EXECUTION_TRANSITIONS,
  ORCHESTRATION_ENGINE_PHASES,
  ORCHESTRATION_ENGINE_PHASE_TRANSITIONS,
  canTransitionOrchestrationCommandExecution,
  canTransitionOrchestrationEnginePhase,
  isAbandonedOrchestrationCommand,
  isAcceptingOrchestrationCommands,
  isTerminalOrchestrationEnginePhase,
} from "./orchestrationEngineLifecycle.ts";

describe("orchestration engine admission machine", () => {
  const phases = ORCHESTRATION_ENGINE_PHASES;

  it("declares the four phases in shutdown order", () => {
    expect([...phases]).toEqual(["running", "quiescing", "draining", "stopped"]);
  });

  it("walks every legal phase edge and rejects every illegal one", () => {
    for (const from of phases) {
      for (const to of phases) {
        expect(canTransitionOrchestrationEnginePhase(from, to), `${from} -> ${to}`).toBe(
          (ORCHESTRATION_ENGINE_PHASE_TRANSITIONS[from] as ReadonlyArray<string>).includes(to),
        );
      }
    }
  });

  it("shuts down only forwards", () => {
    expect(canTransitionOrchestrationEnginePhase("running", "quiescing")).toBe(true);
    expect(canTransitionOrchestrationEnginePhase("running", "draining")).toBe(true);
    expect(canTransitionOrchestrationEnginePhase("quiescing", "draining")).toBe(true);
    expect(canTransitionOrchestrationEnginePhase("draining", "stopped")).toBe(true);
    expect(canTransitionOrchestrationEnginePhase("quiescing", "running")).toBe(false);
    expect(canTransitionOrchestrationEnginePhase("draining", "running")).toBe(false);
    expect(canTransitionOrchestrationEnginePhase("stopped", "running")).toBe(false);
  });

  it("makes stopped the only terminal phase and keeps a second stop idempotent", () => {
    for (const phase of phases) {
      expect(isTerminalOrchestrationEnginePhase(phase), phase).toBe(phase === "stopped");
    }
    expect(ORCHESTRATION_ENGINE_PHASE_TRANSITIONS.stopped).toEqual([]);
    expect(canTransitionOrchestrationEnginePhase("draining", "draining")).toBe(true);
    expect(canTransitionOrchestrationEnginePhase("stopped", "draining")).toBe(false);
    expect(canTransitionOrchestrationEnginePhase("stopped", "stopped")).toBe(false);
  });

  it("admits commands only before the drain starts", () => {
    expect(isAcceptingOrchestrationCommands("running")).toBe(true);
    expect(isAcceptingOrchestrationCommands("quiescing")).toBe(true);
    expect(isAcceptingOrchestrationCommands("draining")).toBe(false);
    expect(isAcceptingOrchestrationCommands("stopped")).toBe(false);
    for (const phase of phases) {
      expect(isAcceptingOrchestrationCommands(phase), phase).toBe(
        phase === "running" || phase === "quiescing",
      );
    }
  });
});

describe("orchestration command execution machine", () => {
  const states = ORCHESTRATION_COMMAND_EXECUTION_STATES;

  it("declares queued, in-flight and abandoned", () => {
    expect([...states]).toEqual(["queued", "in-flight", "abandoned"]);
  });

  it("walks every legal execution edge and rejects every illegal one", () => {
    for (const from of states) {
      for (const to of states) {
        expect(canTransitionOrchestrationCommandExecution(from, to), `${from} -> ${to}`).toBe(
          (
            ORCHESTRATION_COMMAND_EXECUTION_TRANSITIONS[from] as ReadonlyArray<string>
          ).includes(to),
        );
      }
    }
  });

  it("abandons only a command that never started", () => {
    expect(canTransitionOrchestrationCommandExecution("queued", "abandoned")).toBe(true);
    expect(canTransitionOrchestrationCommandExecution("in-flight", "abandoned")).toBe(false);
    expect(isAbandonedOrchestrationCommand("abandoned")).toBe(true);
    expect(isAbandonedOrchestrationCommand("queued")).toBe(false);
    expect(isAbandonedOrchestrationCommand("in-flight")).toBe(false);
  });

  it("keeps an abandoned command abandoned and an in-flight command executable", () => {
    expect(canTransitionOrchestrationCommandExecution("abandoned", "in-flight")).toBe(false);
    expect(canTransitionOrchestrationCommandExecution("in-flight", "in-flight")).toBe(true);
    expect(canTransitionOrchestrationCommandExecution("queued", "in-flight")).toBe(true);
    expect(ORCHESTRATION_COMMAND_EXECUTION_TRANSITIONS.abandoned).toEqual(["abandoned"]);
  });
});
