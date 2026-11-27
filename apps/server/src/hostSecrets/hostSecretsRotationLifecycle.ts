// FILE: hostSecretsRotationLifecycle.ts
// Purpose: Single declaration of the Host Secrets rotation journal machine.
// Layer: Host secrets
// Exports: the states, transition table, guard, journal mapping, and a holder.
// Depends on: nothing.
//
// A rotation journal is the durable truth; this table says what may happen to
// it and what a fresh process must assume when it finds one:
//
//   stable ──prepare──> revoke-pending ──revoked──> rotating ──drained──> stable
//     ^                      │                        │
//     │                      └──resume──┐   ┌──resume─┘
//     └───────────drained─── replaying <┘
//
// `replaying` is not a different journal: it is a journal that already existed
// when this process started. Resuming either half is legal, and the next
// durable write moves it forward. Nothing returns to `revoke-pending` once the
// DELETE may have landed, because repeating that DELETE is a 404 by design.

export const HOST_SECRETS_ROTATION_STATES = [
  "stable",
  "revoke-pending",
  "rotating",
  "replaying",
] as const;

export type HostSecretsRotationState = (typeof HOST_SECRETS_ROTATION_STATES)[number];

export const HOST_SECRETS_ROTATION_TRANSITIONS = {
  stable: ["revoke-pending", "replaying"],
  "revoke-pending": ["rotating", "replaying"],
  rotating: ["stable", "replaying"],
  replaying: ["rotating", "stable"],
} as const satisfies Record<HostSecretsRotationState, ReadonlyArray<HostSecretsRotationState>>;

export function canTransitionHostSecretsRotation(
  from: HostSecretsRotationState,
  to: HostSecretsRotationState,
): boolean {
  return (
    HOST_SECRETS_ROTATION_TRANSITIONS[from] as ReadonlyArray<HostSecretsRotationState>
  ).includes(to);
}

export function assertHostSecretsRotationTransition(
  from: HostSecretsRotationState,
  to: HostSecretsRotationState,
): void {
  if (!canTransitionHostSecretsRotation(from, to)) {
    throw new Error(`Invalid Host Secrets rotation transition: ${from} -> ${to}`);
  }
}

/**
 * The phase a journal is in before any process starts working on it.
 *
 * A journal whose entries have all been applied is still `rotating` until the
 * next sync key is persisted and the journal is cleared; reporting `stable`
 * early would let a new revocation start from a key that is not durable yet.
 */
export function hostSecretsRotationStateFromJournal(
  journal: { readonly revocationCompleted: boolean } | undefined,
): HostSecretsRotationState {
  if (journal === undefined) return "stable";
  return journal.revocationCompleted ? "rotating" : "revoke-pending";
}

/** A journal found at startup is replayed, whichever half it is in. */
export function replayHostSecretsRotation(
  journal: { readonly revocationCompleted: boolean } | undefined,
): HostSecretsRotationState {
  return journal === undefined ? "stable" : "replaying";
}

/** One rotation. A fresh revocation prepares a journal; a resumed one replays it. */
export class HostSecretsRotationLifecycle {
  #state: HostSecretsRotationState;

  constructor(initial: HostSecretsRotationState = "stable") {
    this.#state = initial;
  }

  get state(): HostSecretsRotationState {
    return this.#state;
  }

  /** The journal has been written; the device DELETE may now be attempted. */
  prepare(): void {
    this.#move("revoke-pending");
  }

  /** The target was observed active and the DELETE may have landed. */
  beginRotating(): void {
    this.#move("rotating");
  }

  /** This process found an existing journal instead of creating one. */
  resume(): void {
    this.#move("replaying");
  }

  /** Every entry is applied and the next key is durable; the journal is gone. */
  finish(): void {
    this.#move("stable");
  }

  #move(next: HostSecretsRotationState): void {
    assertHostSecretsRotationTransition(this.#state, next);
    this.#state = next;
  }
}
