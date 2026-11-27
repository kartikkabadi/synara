// FILE: computerApprovalMachine.test.ts
// Purpose: Lifecycle matrix for the computer consent machine, plus the gate
// behavior the matrix exists to protect.
// Layer: Server runtime unit test.
// Covers: every legal and illegal edge, cancel vs decline, expiry, revocation,
// and the routine/visible-use separation.

import { describe, expect, it, vi } from "vitest";

import { ComputerApprovalGate } from "./ComputerApprovalGate.ts";
import {
  approvalStateAnswersRequest,
  approvalStateCanPrompt,
  assertComputerApprovalTransition,
  canTransitionComputerApproval,
  COMPUTER_APPROVAL_TRANSITIONS,
  isComputerApprovalState,
  transitionComputerApproval,
  type ComputerApprovalState,
} from "./computerApprovalMachine.ts";

const STATES = Object.keys(COMPUTER_APPROVAL_TRANSITIONS) as ComputerApprovalState[];

/** Hand-written edges: the matrix fails if the table gains or loses one. */
const LEGAL_EDGES: ReadonlyArray<readonly [ComputerApprovalState, ComputerApprovalState]> = [
  ["none", "pending"],
  ["pending", "granted"],
  ["pending", "declined"],
  ["pending", "cancelled"],
  ["pending", "expired"],
  ["pending", "none"],
  ["granted", "revoked"],
  ["granted", "none"],
  ["declined", "none"],
  ["cancelled", "pending"],
  ["cancelled", "none"],
  ["expired", "pending"],
  ["expired", "none"],
  ["revoked", "pending"],
  ["revoked", "none"],
];

const legalKeys = new Set(LEGAL_EDGES.map(([from, to]) => `${from}->${to}`));

describe("computer approval lifecycle matrix", () => {
  for (const from of STATES) {
    for (const to of STATES) {
      const legal = legalKeys.has(`${from}->${to}`);
      it(`${from} -> ${to} is ${legal ? "legal" : "illegal"}`, () => {
        expect(canTransitionComputerApproval(from, to)).toBe(legal);
        if (legal) {
          expect(() => assertComputerApprovalTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertComputerApprovalTransition(from, to)).toThrow(
            `Illegal computer approval transition: ${from} -> ${to}`,
          );
        }
      });
    }
  }

  it("declares exactly the hand-written edge set", () => {
    const declared = STATES.flatMap((from) =>
      (COMPUTER_APPROVAL_TRANSITIONS[from] as ReadonlyArray<ComputerApprovalState>).map(
        (to) => `${from}->${to}`,
      ),
    );
    expect(new Set(declared)).toEqual(legalKeys);
    expect(declared).toHaveLength(LEGAL_EDGES.length);
  });

  it("only granted and declined answer a request", () => {
    expect(STATES.filter(approvalStateAnswersRequest)).toEqual(["granted", "declined"]);
    expect(STATES.filter((state) => !approvalStateCanPrompt(state))).toEqual([
      "granted",
      "declined",
    ]);
    expect(isComputerApprovalState("revoked")).toBe(true);
    expect(isComputerApprovalState("grant")).toBe(false);
  });

  it("mutates a carrier only along a legal edge", () => {
    const carrier = { state: "none" as ComputerApprovalState };
    transitionComputerApproval(carrier, "pending");
    transitionComputerApproval(carrier, "granted");
    transitionComputerApproval(carrier, "revoked");
    expect(carrier.state).toBe("revoked");
    expect(() => transitionComputerApproval(carrier, "granted")).toThrow(/revoked -> granted/);
    expect(carrier.state).toBe("revoked");
  });
});

function promptRecorder() {
  const prompts: string[] = [];
  const resolutions: string[] = [];
  return {
    prompts,
    resolutions,
    publish: async (id: string, decision?: string) => {
      if (decision === undefined) prompts.push(id);
      else resolutions.push(decision);
    },
  };
}

describe("computer approval gate states", () => {
  it("walks none, pending, granted for a routine action", async () => {
    const gate = new ComputerApprovalGate();
    const recorder = promptRecorder();
    expect(gate.taskApprovalState("a")).toBe("none");
    const request = gate.requestTask({
      threadId: "a",
      turnId: "turn",
      signal: new AbortController().signal,
      publish: recorder.publish,
    });
    expect(gate.taskApprovalState("a")).toBe("pending");
    gate.respond("a", recorder.prompts[0]!, "accept");
    await expect(request).resolves.toBe(true);
    expect(gate.taskApprovalState("a")).toBe("granted");
    // A standing grant answers without another card.
    await expect(
      gate.requestTask({
        threadId: "a",
        turnId: "turn",
        signal: new AbortController().signal,
        publish: recorder.publish,
      }),
    ).resolves.toBe(true);
    expect(recorder.prompts).toHaveLength(1);
  });

  it("keeps a decline for the turn without nagging", async () => {
    const gate = new ComputerApprovalGate();
    const recorder = promptRecorder();
    const input = {
      threadId: "a",
      turnId: "turn",
      signal: new AbortController().signal,
      publish: recorder.publish,
    };
    const request = gate.requestTask(input);
    gate.respond("a", recorder.prompts[0]!, "decline");
    await expect(request).resolves.toBe(false);
    expect(gate.taskApprovalState("a")).toBe("declined");
    await expect(gate.requestTask(input)).resolves.toBe(false);
    expect(recorder.prompts).toHaveLength(1);
  });

  it("records a cancel response as cancelled, unlike a decline", async () => {
    const gate = new ComputerApprovalGate();
    const recorder = promptRecorder();
    const input = {
      threadId: "a",
      turnId: "turn",
      signal: new AbortController().signal,
      publish: recorder.publish,
    };
    const cancelled = gate.requestTask(input);
    gate.respond("a", recorder.prompts[0]!, "cancel");
    await expect(cancelled).resolves.toBe(false);
    // A cancel response is not a user decline: the same turn may ask again.
    expect(gate.taskApprovalState("a")).toBe("cancelled");
    const retry = gate.requestTask(input);
    expect(recorder.prompts).toHaveLength(2);
    gate.respond("a", recorder.prompts[1]!, "accept");
    await expect(retry).resolves.toBe(true);

    // A decline still sticks for the turn and does not re-prompt.
    const declinedGate = new ComputerApprovalGate();
    const declinedRecorder = promptRecorder();
    const declinedInput = { ...input, publish: declinedRecorder.publish };
    const declined = declinedGate.requestTask(declinedInput);
    declinedGate.respond("a", declinedRecorder.prompts[0]!, "decline");
    await expect(declined).resolves.toBe(false);
    expect(declinedGate.taskApprovalState("a")).toBe("declined");
    await expect(declinedGate.requestTask(declinedInput)).resolves.toBe(false);
    expect(declinedRecorder.prompts).toHaveLength(1);
  });

  it("returns cancel from visible-use consent and lets the turn ask again", async () => {
    const gate = new ComputerApprovalGate();
    const recorder = promptRecorder();
    const input = {
      threadId: "a",
      turnId: "turn",
      signal: new AbortController().signal,
      publish: recorder.publish,
    };
    const cancelled = gate.requestForegroundTask(input);
    gate.respond("a", recorder.prompts[0]!, "cancel");
    await expect(cancelled).resolves.toBe("cancel");
    expect(gate.foregroundApprovalState("a")).toBe("cancelled");
    const retry = gate.requestForegroundTask(input);
    expect(recorder.prompts).toHaveLength(2);
    gate.respond("a", recorder.prompts[1]!, "accept");
    await expect(retry).resolves.toBe("accept");
  });

  it("cancels without recording a decision, then re-prompts in the same turn", async () => {
    const gate = new ComputerApprovalGate();
    const recorder = promptRecorder();
    const input = {
      threadId: "a",
      turnId: "turn",
      signal: new AbortController().signal,
      publish: recorder.publish,
    };
    const request = gate.requestTask(input);
    gate.cancelThread("a", "turn");
    await expect(request).resolves.toBe(false);
    // Cancelled is not declined: the next request publishes a fresh card.
    expect(recorder.prompts).toHaveLength(1);
    const retry = gate.requestTask(input);
    expect(gate.taskApprovalState("a")).toBe("pending");
    expect(recorder.prompts).toHaveLength(2);
    gate.respond("a", recorder.prompts[1]!, "accept");
    await expect(retry).resolves.toBe(true);
    expect(gate.taskApprovalState("a")).toBe("granted");
  });

  it("marks an unanswered card expired and allows a fresh card", async () => {
    vi.useFakeTimers();
    try {
      const gate = new ComputerApprovalGate();
      const recorder = promptRecorder();
      const input = {
        threadId: "a",
        turnId: "turn",
        signal: new AbortController().signal,
        publish: recorder.publish,
      };
      const request = gate.requestTask(input).catch((error: unknown) => error);
      expect(gate.taskApprovalState("a")).toBe("pending");
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await expect(request).resolves.toMatchObject({ code: "approval_expired" });
      expect(gate.taskApprovalState("a")).toBe("expired");
      const retry = gate.requestTask(input);
      expect(recorder.prompts).toHaveLength(2);
      gate.respond("a", recorder.prompts[1]!, "accept");
      await expect(retry).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes a grant on interruption but leaves a decline alone", async () => {
    const gate = new ComputerApprovalGate();
    const recorder = promptRecorder();
    const input = (threadId: string) => ({
      threadId,
      turnId: "turn",
      signal: new AbortController().signal,
      publish: recorder.publish,
    });
    const granted = gate.requestTask(input("granted"));
    gate.respond("granted", recorder.prompts[0]!, "accept");
    await granted;
    const declined = gate.requestTask(input("declined"));
    gate.respond("declined", recorder.prompts[1]!, "decline");
    await declined;

    gate.revokeTaskGrants();
    expect(gate.taskApprovalState("granted")).toBe("revoked");
    expect(gate.taskApprovalState("declined")).toBe("declined");

    const reprompt = gate.requestTask(input("granted"));
    expect(gate.taskApprovalState("granted")).toBe("pending");
    gate.respond("granted", recorder.prompts[2]!, "accept");
    await expect(reprompt).resolves.toBe(true);
    await expect(gate.requestTask(input("declined"))).resolves.toBe(false);
  });

  it("runs routine and visible-use consent as separate machines in one turn", async () => {
    const gate = new ComputerApprovalGate();
    const recorder = promptRecorder();
    const input = {
      threadId: "a",
      turnId: "turn",
      signal: new AbortController().signal,
      publish: recorder.publish,
    };
    const routine = gate.requestTask(input);
    const foreground = gate.requestForegroundTask(input);
    expect(gate.taskApprovalState("a")).toBe("pending");
    expect(gate.foregroundApprovalState("a")).toBe("pending");
    expect(recorder.prompts).toHaveLength(2);

    gate.respond("a", recorder.prompts[0]!, "accept");
    await expect(routine).resolves.toBe(true);
    expect(gate.taskApprovalState("a")).toBe("granted");
    expect(gate.foregroundApprovalState("a")).toBe("pending");
    expect(gate.hasForegroundGrant("a", "turn")).toBe(false);

    gate.respond("a", recorder.prompts[1]!, "accept");
    await expect(foreground).resolves.toBe("accept");
    expect(gate.foregroundApprovalState("a")).toBe("granted");
    expect(gate.hasForegroundGrant("a", "turn")).toBe(true);

    // Revocation withdraws both grants on a lock; declines would survive.
    gate.revokeTaskGrants();
    expect(gate.taskApprovalState("a")).toBe("revoked");
    expect(gate.foregroundApprovalState("a")).toBe("revoked");
    expect(gate.hasForegroundGrant("a", "turn")).toBe(false);
  });
});
