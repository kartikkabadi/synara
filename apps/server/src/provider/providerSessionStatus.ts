// FILE: providerSessionStatus.ts
// Purpose: Single declaration of the provider session status machine and the
//          one bridge between the status vocabularies the provider runtime uses.
// Layer: Provider runtime infrastructure
// Exports: the transition table, its guard, and the runtime/binding mappings.
// Depends on: provider contracts and provider runtime events.
//
// The provider runtime speaks four status vocabularies:
//
//   ProviderSessionStatus (contract, live adapter session)
//     connecting | ready | running | error | closed
//   RuntimeSessionState (runtime events)
//     starting | ready | running | waiting | stopped | error
//   persisted binding status (provider_session_runtime.status)
//     running | stopped | error
//   OrchestrationSessionStatus (projection, out of scope here)
//
// The first three used to be bridged in three places with three guesses: a live
// session mapped through `toRuntimeStatus`, an event mapped through
// `runtimeStatusForEvent`, and a binding with no status defaulted to "running".
// They now go through this module so adding a status cannot leave one bridge
// behind. Projection status is deliberately not folded in: it is derived from
// these three plus the transcript, not another source of truth.

import type {
  ProviderRuntimeEvent,
  ProviderSession,
  ProviderSessionRuntimeStatus,
  RuntimeSessionState,
} from "@synara/contracts";

/** The contract's provider session status, derived instead of re-declared. */
export type ProviderSessionLifecycleStatus = ProviderSession["status"];

/**
 * Every status a live adapter session may move to from the keyed status.
 * `closed` is terminal; `error` can only restart a fresh session (connecting).
 * A status restated as itself is not a transition.
 */
export const PROVIDER_SESSION_TRANSITIONS = {
  connecting: ["ready", "running", "error", "closed"],
  ready: ["running", "error", "closed"],
  running: ["ready", "error", "closed"],
  // A failed turn leaves the adapter session live; the next send retries on
  // that same runtime and moves it back to running. `ready` would claim the
  // session recovered without a turn, and `connecting` starts a fresh process.
  error: ["connecting", "running", "closed"],
  closed: [],
} as const satisfies Record<
  ProviderSessionLifecycleStatus,
  ReadonlyArray<ProviderSessionLifecycleStatus>
>;

export function canTransitionProviderSession(
  from: ProviderSessionLifecycleStatus,
  to: ProviderSessionLifecycleStatus,
): boolean {
  return (
    PROVIDER_SESSION_TRANSITIONS[from] as ReadonlyArray<ProviderSessionLifecycleStatus>
  ).includes(to);
}

export function assertProviderSessionTransition(
  from: ProviderSessionLifecycleStatus,
  to: ProviderSessionLifecycleStatus,
  context = "provider session",
): void {
  if (!canTransitionProviderSession(from, to)) {
    throw new Error(`Invalid ${context} transition: ${from} -> ${to}`);
  }
}

/**
 * The status a provider runtime event means for the durable binding.
 *
 * A completed turn keeps the adapter session usable (`ready`), but the durable
 * binding must stop claiming a live process: the desktop app and the reconnect
 * path trust the binding, and a finished turn proves only that the process was
 * alive when it reported. `stopped` here therefore means "no turn is running",
 * not "the adapter is gone"; the idle reaper is what actually stops it.
 */
export type PersistedProviderSessionStatus = ProviderSessionRuntimeStatus;

/**
 * A binding created without an explicit status is written after a session
 * start, so it means "running". Named so a missing status is a decision, not a
 * fall-through literal in the directory.
 */
export const DEFAULT_PERSISTED_SESSION_STATUS: PersistedProviderSessionStatus = "running";

/** Live adapter session -> durable binding status. */
export function bindingStatusForProviderSession(
  session: ProviderSession,
): PersistedProviderSessionStatus {
  if (session.status === "connecting") return "starting";
  if (session.status === "closed") return "stopped";
  return session.status === "error" ? "error" : "running";
}

/** Provider runtime event -> durable binding status. */
export function bindingStatusForRuntimeEvent(
  event: ProviderRuntimeEvent,
  activeTurnId?: unknown,
): PersistedProviderSessionStatus {
  switch (event.type) {
    case "session.state.changed":
      if (event.payload.state === "stopped") return "stopped";
      return event.payload.state === "error" ? "error" : "running";
    case "thread.state.changed":
      if (event.payload.state === "error") return "error";
      if (event.payload.state === "archived" || event.payload.state === "closed") return "stopped";
      return event.payload.state === "compacted" &&
        event.turnId === undefined &&
        activeTurnId == null
        ? "stopped"
        : "running";
    case "session.exited":
    case "turn.completed":
    case "turn.aborted":
      return "stopped";
    case "runtime.error":
      return "error";
    default:
      return "running";
  }
}

/** Runtime session state (event vocabulary) -> the live contract status. */
export const RUNTIME_SESSION_STATUS_TO_PROVIDER_SESSION_STATUS = {
  starting: "connecting",
  ready: "ready",
  running: "running",
  // A runtime that waits (compaction, approval, user input) is alive and able
  // to take the next turn.
  waiting: "ready",
  stopped: "closed",
  error: "error",
} as const satisfies Record<RuntimeSessionState, ProviderSessionLifecycleStatus>;

export function providerSessionStatusForRuntime(
  state: RuntimeSessionState,
): ProviderSessionLifecycleStatus {
  return RUNTIME_SESSION_STATUS_TO_PROVIDER_SESSION_STATUS[state];
}

/**
 * Durable binding status -> the live contract status.
 *
 * An unknown or absent persisted status is not evidence of a live session.
 * Callers that need "is this binding still usable" must use the bridge below,
 * which prefers a live adapter observation over the persisted hope.
 */
export function providerSessionStatusForBinding(
  status: string | undefined,
): ProviderSessionLifecycleStatus {
  switch (status) {
    case "running":
      return "running";
    case "stopped":
      return "closed";
    case "error":
      return "error";
    case "starting":
      return "connecting";
    case "connecting":
      return "connecting";
    case "ready":
      return "ready";
    case "closed":
      return "closed";
    default:
      return "closed";
  }
}

/**
 * The single bridge predicate: what is true of this thread's provider session
 * right now. A live adapter observation wins; otherwise the durable binding is
 * the best evidence; otherwise there is no session.
 */
export function bridgeProviderSessionStatus(input: {
  readonly live?: ProviderSessionLifecycleStatus | undefined;
  readonly binding?: string | undefined;
}): ProviderSessionLifecycleStatus {
  if (input.live !== undefined) return input.live;
  if (input.binding !== undefined) return providerSessionStatusForBinding(input.binding);
  return "closed";
}

/** The session can accept work without a fresh start. */
export function isProviderSessionLive(status: ProviderSessionLifecycleStatus): boolean {
  return status === "connecting" || status === "ready" || status === "running";
}
