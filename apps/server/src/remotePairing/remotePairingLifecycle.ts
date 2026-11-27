// FILE: remotePairingLifecycle.ts
// Purpose: Single declaration of the remote pairing handshake and trust states.
// Layer: Remote pairing
// Exports: the states, transition table, guard, and the status derivation.
// Depends on: remote pairing contracts.
//
//   begin ──> proof ──┬──> pending ──┬──> approved ──> revoked
//     │               │              │
//     │               ├──> approved  └──> revoked
//     │               │
//     └───────────────┴──> expired
//
// `begin`, `proof` and `pending` are frames this socket moves through; every
// move goes through `advanceRemotePairingHandshake`. `approved`, `revoked` and
// `expired` are statements about the invitation and the durable trust row,
// derived from `RemotePairingStatus`; the socket never writes them into its own
// handshake position, but every derived status it observes goes through
// `advanceRemotePairingStatus`, so an approval cannot revert to pending and a
// revocation or expiry is final.

import type { RemotePairingStatus } from "@synara/contracts";

export const REMOTE_PAIRING_LIFECYCLE_STATES = [
  "begin",
  "proof",
  "pending",
  "approved",
  "revoked",
  "expired",
] as const;

export type RemotePairingLifecycleState = (typeof REMOTE_PAIRING_LIFECYCLE_STATES)[number];

/** The three positions this socket moves through while pairing. */
export type RemotePairingHandshakeState = Extract<
  RemotePairingLifecycleState,
  "begin" | "proof" | "pending"
>;

export const REMOTE_PAIRING_TRANSITIONS = {
  begin: ["proof", "expired", "revoked"],
  proof: ["pending", "approved", "expired", "revoked"],
  pending: ["approved", "revoked", "expired"],
  approved: ["revoked"],
  revoked: [],
  expired: [],
} as const satisfies Record<
  RemotePairingLifecycleState,
  ReadonlyArray<RemotePairingLifecycleState>
>;

export function canTransitionRemotePairing(
  from: RemotePairingLifecycleState,
  to: RemotePairingLifecycleState,
): boolean {
  return (REMOTE_PAIRING_TRANSITIONS[from] as ReadonlyArray<RemotePairingLifecycleState>).includes(
    to,
  );
}

export function assertRemotePairingTransition(
  from: RemotePairingLifecycleState,
  to: RemotePairingLifecycleState,
): void {
  if (!canTransitionRemotePairing(from, to)) {
    throw new Error(`Invalid remote pairing transition: ${from} -> ${to}`);
  }
}

/** A revoked or expired invitation cannot be revived; only a fresh one can. */
export function isRemotePairingTerminal(state: RemotePairingLifecycleState): boolean {
  return state === "revoked" || state === "expired";
}

/** True for the states the socket owns; false for the derived trust states. */
export function isRemotePairingHandshakeState(
  state: RemotePairingLifecycleState,
): state is RemotePairingHandshakeState {
  return state === "begin" || state === "proof" || state === "pending";
}

/**
 * What the invitation means right now.
 *
 * Approval wins over expiry: an invitation approved before its deadline keeps
 * its approved trust. Revocation wins over everything, including approval.
 */
export type RemotePairingStatusState = Exclude<RemotePairingLifecycleState, "begin" | "proof">;

export function remotePairingStateFromStatus(
  status: Pick<RemotePairingStatus, "approved" | "revoked" | "expiresAt">,
  nowMs: number,
): RemotePairingStatusState {
  if (status.revoked) return "revoked";
  if (status.approved) return "approved";
  if (Date.parse(status.expiresAt) <= nowMs) return "expired";
  return "pending";
}

/** The socket may move to the next handshake position, or stay where it is. */
export function advanceRemotePairingHandshake(
  from: RemotePairingHandshakeState,
  to: RemotePairingHandshakeState,
): RemotePairingHandshakeState {
  if (from === to) return from;
  assertRemotePairingTransition(from, to);
  return to;
}

/**
 * The host re-derives an invitation's status on every status request. A repeat
 * observation is normal; a change must follow the trust edges, so an approval
 * can be revoked but never un-approved and a revocation is final.
 */
export function advanceRemotePairingStatus(
  from: RemotePairingStatusState | undefined,
  to: RemotePairingStatusState,
): RemotePairingStatusState {
  if (from === undefined || from === to) return to;
  assertRemotePairingTransition(from, to);
  return to;
}
