import { describe, expect, it } from "vitest";

import {
  HOST_SECRETS_ROTATION_STATES,
  HOST_SECRETS_ROTATION_TRANSITIONS,
  HostSecretsRotationLifecycle,
  assertHostSecretsRotationTransition,
  canTransitionHostSecretsRotation,
  hostSecretsRotationStateFromJournal,
  replayHostSecretsRotation,
} from "./hostSecretsRotationLifecycle";

const states = HOST_SECRETS_ROTATION_STATES;

describe("Host Secrets rotation machine", () => {
  it("declares a row for every state", () => {
    expect(Object.keys(HOST_SECRETS_ROTATION_TRANSITIONS).toSorted()).toEqual(
      [...states].toSorted(),
    );
  });

  it("walks every legal edge and rejects every illegal edge", () => {
    for (const from of states) {
      const legal = HOST_SECRETS_ROTATION_TRANSITIONS[from] as ReadonlyArray<
        (typeof states)[number]
      >;
      for (const to of states) {
        const expected = legal.includes(to);
        expect(canTransitionHostSecretsRotation(from, to), `${from} -> ${to}`).toBe(expected);
        if (expected) {
          expect(() => assertHostSecretsRotationTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertHostSecretsRotationTransition(from, to)).toThrow(
            `Invalid Host Secrets rotation transition: ${from} -> ${to}`,
          );
        }
      }
      expect(legal).not.toContain(from);
    }
  });

  it("never returns to revoke-pending after a DELETE may have landed", () => {
    expect(canTransitionHostSecretsRotation("rotating", "revoke-pending")).toBe(false);
    expect(canTransitionHostSecretsRotation("replaying", "revoke-pending")).toBe(false);
  });

  it("maps a journal to the half it is in, and a found journal to replaying", () => {
    expect(hostSecretsRotationStateFromJournal(undefined)).toBe("stable");
    expect(hostSecretsRotationStateFromJournal({ revocationCompleted: false })).toBe(
      "revoke-pending",
    );
    expect(hostSecretsRotationStateFromJournal({ revocationCompleted: true })).toBe("rotating");
    expect(replayHostSecretsRotation(undefined)).toBe("stable");
    expect(replayHostSecretsRotation({ revocationCompleted: false })).toBe("replaying");
    expect(replayHostSecretsRotation({ revocationCompleted: true })).toBe("replaying");
  });
});

describe("HostSecretsRotationLifecycle", () => {
  it("runs a fresh revocation to drained", () => {
    const rotation = new HostSecretsRotationLifecycle();
    expect(() => rotation.prepare()).not.toThrow();
    expect(rotation.state).toBe("revoke-pending");
    expect(() => rotation.beginRotating()).not.toThrow();
    expect(rotation.state).toBe("rotating");
    expect(() => rotation.finish()).not.toThrow();
    expect(rotation.state).toBe("stable");
  });

  it("resumes a journal and finishes without repeating a revoke", () => {
    const rotation = new HostSecretsRotationLifecycle();
    expect(() => rotation.resume()).not.toThrow();
    expect(rotation.state).toBe("replaying");
    expect(() => rotation.beginRotating()).not.toThrow();
    expect(rotation.state).toBe("rotating");
    expect(() => rotation.finish()).not.toThrow();
    expect(rotation.state).toBe("stable");
  });

  it("refuses to move backwards from a resumed journal", () => {
    const rotation = new HostSecretsRotationLifecycle("replaying");
    expect(() => rotation.prepare()).toThrow(
      "Invalid Host Secrets rotation transition: replaying -> revoke-pending",
    );
    expect(rotation.state).toBe("replaying");
  });

  it("cannot replay a finished rotation twice without new work", () => {
    const rotation = new HostSecretsRotationLifecycle("stable");
    expect(() => rotation.finish()).toThrow(
      "Invalid Host Secrets rotation transition: stable -> stable",
    );
    expect(rotation.state).toBe("stable");
  });
});
