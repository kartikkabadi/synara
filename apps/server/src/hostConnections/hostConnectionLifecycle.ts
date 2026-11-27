// FILE: hostConnectionLifecycle.ts
// Purpose: Single declaration of the outbound host connection state machine and
//          the one retry authority shared by the registry and the supervisor.
// Layer: Host connections
// Exports: the states, transition table, guard, and retry delay policy.
// Depends on: host connection contracts, account refusal, backoff utilities.
//
// Two layers used to keep independent retry maps: the registry counted failed
// renderer dials and waited up to 30 s, while the supervisor counted background
// failures and waited between 1 s and 5 min. Each had its own cap, its own
// attention-state set and its own idea of what "a failure" reset. They now ask
// this module, so a host cannot be retried fast by one path and slow by the
// other for the same state.

import type { HostConnectionState } from "@synara/contracts";

import { isAccountRefusal } from "../accountRefusal";
import { exponentialBackoffMs } from "../backoff";

export const HOST_CONNECTION_STATES = [
  "connecting",
  "connected",
  "idle",
  "reconnecting",
  "needs-sign-in",
  "revoked",
  "incompatible",
  "stopped",
] as const satisfies ReadonlyArray<HostConnectionState>;

/**
 * States that usually need the owner before a retry can succeed. They are still
 * retried, slowly, because a sleeping host or an auto-updating build can
 * produce them too.
 */
export const HOST_CONNECTION_ATTENTION_STATES = [
  "needs-sign-in",
  "revoked",
  "incompatible",
  "stopped",
] as const satisfies ReadonlyArray<HostConnectionState>;

/**
 * Every state a connection may move to from the keyed state.
 *
 * `connected` can fall to `idle` when the last renderer detaches; `stopped` is
 * deliberately not terminal, because an explicit Connect creates a fresh
 * relationship for the same host. A host that needs attention can return to
 * `connecting` only through an owner or account action.
 */
export const HOST_CONNECTION_TRANSITIONS = {
  connecting: [
    "connected",
    "idle",
    "reconnecting",
    "needs-sign-in",
    "revoked",
    "incompatible",
    "stopped",
  ],
  connected: ["idle", "reconnecting", "needs-sign-in", "revoked", "incompatible", "stopped"],
  idle: [
    "connecting",
    "connected",
    "reconnecting",
    "needs-sign-in",
    "revoked",
    "incompatible",
    "stopped",
  ],
  reconnecting: [
    "connecting",
    "connected",
    "idle",
    "needs-sign-in",
    "revoked",
    "incompatible",
    "stopped",
  ],
  "needs-sign-in": ["connecting", "connected", "idle", "revoked", "incompatible", "stopped"],
  revoked: ["connecting", "stopped"],
  incompatible: ["connecting", "stopped"],
  stopped: ["connecting"],
} as const satisfies Record<HostConnectionState, ReadonlyArray<HostConnectionState>>;

export function canTransitionHostConnection(
  from: HostConnectionState,
  to: HostConnectionState,
): boolean {
  return (HOST_CONNECTION_TRANSITIONS[from] as ReadonlyArray<HostConnectionState>).includes(to);
}

export function assertHostConnectionTransition(
  from: HostConnectionState,
  to: HostConnectionState,
): void {
  if (!canTransitionHostConnection(from, to)) {
    throw new Error(`Invalid host connection transition: ${from} -> ${to}`);
  }
}

export function isHostConnectionAttentionState(state: HostConnectionState): boolean {
  return (HOST_CONNECTION_ATTENTION_STATES as ReadonlyArray<HostConnectionState>).includes(state);
}

/** Background retries keep the fast 30 s cap through this many failures in a row. */
const FAST_RETRY_FAILURES = 10;
/** A host down for minutes, or one the account refuses, is retried no less often than this. */
const SLOW_RETRY_MAX_MS = 5 * 60_000;

export type HostConnectionRetryIntent = "interactive" | "background";

/**
 * The one retry authority.
 *
 * `interactive` is a renderer or tool waiting on a dial: a short doubling wait,
 * capped at 30 s, and only while the state is `reconnecting`.
 * `background` is supervision without a renderer: 1 s doubling to 30 s for the
 * first ten failures, then 30 s doubling to 5 min, and 1 min doubling to 5 min
 * for an attention state or an account refusal.
 *
 * The caller applies jitter; spacing is deliberately not part of the policy so
 * a pinned random source in a test sees the nominal delay.
 */
export function hostConnectionRetryDelayMs(input: {
  readonly intent: HostConnectionRetryIntent;
  readonly failures: number;
  readonly state: HostConnectionState;
  readonly error?: unknown;
}): number {
  if (input.intent === "interactive") {
    return input.state === "reconnecting"
      ? Math.min(30_000, 500 * 2 ** Math.min(input.failures, 6))
      : 0;
  }
  if (isHostConnectionAttentionState(input.state) || isAccountRefusal(input.error)) {
    return exponentialBackoffMs(input.failures, 60_000, SLOW_RETRY_MAX_MS);
  }
  if (input.failures <= FAST_RETRY_FAILURES) {
    return exponentialBackoffMs(input.failures + 1, 1_000, 30_000);
  }
  return exponentialBackoffMs(input.failures - FAST_RETRY_FAILURES + 1, 30_000, SLOW_RETRY_MAX_MS);
}

/** Delay before the next background dial; explicit connects never wait on it. */
export function backgroundRetryDelayMs(failures: number, error: unknown): number {
  return hostConnectionRetryDelayMs({
    intent: "background",
    failures,
    state: "reconnecting",
    error,
  });
}

/** Slow retry for a state that usually needs the owner. */
export function attentionRetryDelayMs(failures: number): number {
  return hostConnectionRetryDelayMs({
    intent: "background",
    failures,
    state: "needs-sign-in",
  });
}
