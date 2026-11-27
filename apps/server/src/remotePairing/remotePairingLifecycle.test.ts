import { describe, expect, it } from "vitest";

import {
  REMOTE_PAIRING_LIFECYCLE_STATES,
  REMOTE_PAIRING_TRANSITIONS,
  advanceRemotePairingHandshake,
  advanceRemotePairingStatus,
  assertRemotePairingTransition,
  canTransitionRemotePairing,
  isRemotePairingHandshakeState,
  isRemotePairingTerminal,
  remotePairingStateFromStatus,
} from "./remotePairingLifecycle";

const states = REMOTE_PAIRING_LIFECYCLE_STATES;
const now = Date.parse("2026-11-27T00:00:00.000Z");
const future = "2026-11-27T00:05:00.000Z";
const past = "2026-11-26T23:55:00.000Z";

describe("remote pairing lifecycle", () => {
  it("declares a row for every state", () => {
    expect(Object.keys(REMOTE_PAIRING_TRANSITIONS).toSorted()).toEqual([...states].toSorted());
  });

  it("walks every legal edge and rejects every illegal edge", () => {
    for (const from of states) {
      const legal = REMOTE_PAIRING_TRANSITIONS[from] as ReadonlyArray<(typeof states)[number]>;
      for (const to of states) {
        const expected = legal.includes(to);
        expect(canTransitionRemotePairing(from, to), `${from} -> ${to}`).toBe(expected);
        if (expected) {
          expect(() => assertRemotePairingTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertRemotePairingTransition(from, to)).toThrow(
            `Invalid remote pairing transition: ${from} -> ${to}`,
          );
        }
      }
      expect(legal).not.toContain(from);
    }
  });

  it("never revives a revoked or expired invitation", () => {
    expect(states.filter(isRemotePairingTerminal)).toEqual(["revoked", "expired"]);
    for (const terminal of ["revoked", "expired"] as const) {
      expect(REMOTE_PAIRING_TRANSITIONS[terminal]).toEqual([]);
    }
  });

  it("keeps the socket's own states separate from derived trust states", () => {
    expect(states.filter(isRemotePairingHandshakeState)).toEqual(["begin", "proof", "pending"]);
    expect(states.filter((state) => !isRemotePairingHandshakeState(state))).toEqual([
      "approved",
      "revoked",
      "expired",
    ]);
  });

  it("advances only forward and idempotently", () => {
    expect(advanceRemotePairingHandshake("begin", "proof")).toBe("proof");
    expect(advanceRemotePairingHandshake("proof", "pending")).toBe("pending");
    expect(advanceRemotePairingHandshake("pending", "pending")).toBe("pending");
    expect(() => advanceRemotePairingHandshake("pending", "proof")).toThrow(
      /Invalid remote pairing transition/,
    );
  });
});

describe("remote pairing status derivation", () => {
  it("reads a live invitation as pending", () => {
    expect(
      remotePairingStateFromStatus({ approved: false, revoked: false, expiresAt: future }, now),
    ).toBe("pending");
  });

  it("lets approval outlive the invitation deadline", () => {
    expect(
      remotePairingStateFromStatus({ approved: true, revoked: false, expiresAt: past }, now),
    ).toBe("approved");
  });

  it("expires an unapproved invitation at its deadline", () => {
    expect(
      remotePairingStateFromStatus({ approved: false, revoked: false, expiresAt: past }, now),
    ).toBe("expired");
  });

  it("lets revocation win over approval", () => {
    expect(
      remotePairingStateFromStatus({ approved: true, revoked: true, expiresAt: future }, now),
    ).toBe("revoked");
  });
});

describe("remote pairing observed status", () => {
  it("accepts a repeat observation and the legal trust edges", () => {
    expect(advanceRemotePairingStatus(undefined, "pending")).toBe("pending");
    expect(advanceRemotePairingStatus("pending", "pending")).toBe("pending");
    expect(advanceRemotePairingStatus("pending", "approved")).toBe("approved");
    expect(advanceRemotePairingStatus("approved", "approved")).toBe("approved");
    expect(advanceRemotePairingStatus("approved", "revoked")).toBe("revoked");
    expect(advanceRemotePairingStatus("pending", "expired")).toBe("expired");
  });

  it("rejects an approval reverting and a finished status reviving", () => {
    expect(() => advanceRemotePairingStatus("approved", "pending")).toThrow(
      /Invalid remote pairing transition/,
    );
    expect(() => advanceRemotePairingStatus("revoked", "approved")).toThrow(
      /Invalid remote pairing transition/,
    );
    expect(() => advanceRemotePairingStatus("expired", "pending")).toThrow(
      /Invalid remote pairing transition/,
    );
  });
});
