// FILE: usageLimitMachine.ts
// Purpose: One explicit machine for a thread's usage-limit recovery, which today is spread
//          across two nullable timestamps, a source record, an optional recovery object and
//          a cancelled turn id. The decider used to compare `resetAt` against
//          `usageLimitRecoveryLastResetAt` inline to decide whether a reset window was
//          already handled.
// Layer: Shared orchestration utility (server decider + web queue display)
// Exports: USAGE_LIMIT_RECOVERY_STATES, the edge table, guards, the state derivation, the
//          reset-window guard and the cancel-target guard.
//
// STATES (none | source-admitted | waiting | resuming | cleared | cancelled)
//
//   none ──admit-source──> source-admitted ──schedule──> waiting
//                                  │                       │  ^
//                                  │                    resume│  │defer
//                                  │                       v  │
//                                  │                    resuming ──finish──> cleared
//                                  └───cancel──> cancelled <──cancel-turn── (any armed state)
//   cleared ──admit-source──> source-admitted        cancelled ──admit-source──> source-admitted
//   any ──cancel──> cancelled
//
//   none            nothing recorded: no source, no recovery, no stop
//   source-admitted the executing provider intent is retained (admission) but no reset is
//                   scheduled yet; `turnId` may still be the `pending:<sequence>` placeholder
//   waiting         a recovery is armed for a reset instant and the turn is held
//   resuming        the reset passed and the decider resumed (or is resuming) the turn
//   cleared         a reset window was resumed and the recovery record is gone
//   cancelled       a Stop or cancel owned this turn; it must not arm a later recovery
//
// The derivation reads what a thread actually persists, in precedence order, so no caller
// has to interpret three fields to answer "where is recovery?".

export const USAGE_LIMIT_RECOVERY_STATES = [
  "none",
  "source-admitted",
  "waiting",
  "resuming",
  "cleared",
  "cancelled",
] as const;

export type UsageLimitRecoveryState = (typeof USAGE_LIMIT_RECOVERY_STATES)[number];

export const USAGE_LIMIT_RECOVERY_EVENTS = [
  "admit-source",
  "schedule",
  "resume",
  "defer",
  "started",
  "finish",
  "cancel-turn",
  "cancel",
] as const;

export type UsageLimitRecoveryEvent = (typeof USAGE_LIMIT_RECOVERY_EVENTS)[number];

interface UsageLimitRecoveryEdge {
  readonly from: UsageLimitRecoveryState;
  readonly event: UsageLimitRecoveryEvent;
  readonly to: UsageLimitRecoveryState;
}

export const USAGE_LIMIT_RECOVERY_EDGES: ReadonlyArray<UsageLimitRecoveryEdge> = [
  { from: "none", event: "admit-source", to: "source-admitted" },
  { from: "cleared", event: "admit-source", to: "source-admitted" },
  { from: "cancelled", event: "admit-source", to: "source-admitted" },
  // A queued admission is replayed on every dispatch; it does not leave source-admitted.
  { from: "source-admitted", event: "admit-source", to: "source-admitted" },
  { from: "source-admitted", event: "schedule", to: "waiting" },
  { from: "waiting", event: "schedule", to: "waiting" },
  { from: "waiting", event: "resume", to: "resuming" },
  { from: "resuming", event: "resume", to: "resuming" },
  { from: "resuming", event: "defer", to: "waiting" },
  { from: "resuming", event: "started", to: "resuming" },
  { from: "resuming", event: "finish", to: "cleared" },
  // A stop owns the turn it targets from any armed state.
  ...USAGE_LIMIT_RECOVERY_STATES.filter((state) => state !== "none" && state !== "cancelled").map(
    (from) => ({ from, event: "cancel-turn" as const, to: "cancelled" as const }),
  ),
  ...USAGE_LIMIT_RECOVERY_STATES.map((from) => ({
    from,
    event: "cancel" as const,
    to: "cancelled" as const,
  })),
];

export function canTransitionUsageLimitRecovery(
  from: UsageLimitRecoveryState,
  to: UsageLimitRecoveryState,
): boolean {
  return USAGE_LIMIT_RECOVERY_EDGES.some((edge) => edge.from === from && edge.to === to);
}

export function usageLimitRecoveryStatesAfter(
  from: UsageLimitRecoveryState,
  event: UsageLimitRecoveryEvent,
): ReadonlyArray<UsageLimitRecoveryState> {
  return USAGE_LIMIT_RECOVERY_EDGES.filter(
    (edge) => edge.from === from && edge.event === event,
  ).map((edge) => edge.to);
}

/** States that hold a turn: they are armed and have not finished or been cancelled. */
export const USAGE_LIMIT_RECOVERY_ARMED_STATES = [
  "waiting",
  "resuming",
] as const satisfies ReadonlyArray<UsageLimitRecoveryState>;

export function isUsageLimitRecoveryArmed(state: UsageLimitRecoveryState): boolean {
  return (USAGE_LIMIT_RECOVERY_ARMED_STATES as ReadonlyArray<string>).includes(state);
}

/** The reset passed and the decider resumed (or is resuming) the held turn. */
export function isUsageLimitRecoveryResuming(state: UsageLimitRecoveryState): boolean {
  return state === "resuming";
}

export interface UsageLimitRecoveryEvidence {
  readonly usageLimitRecovery?:
    | { readonly state?: "waiting" | "resuming" | null | undefined }
    | null
    | undefined;
  readonly usageLimitRecoverySource?: object | null | undefined;
  readonly usageLimitRecoveryCancelledTurnId?: string | null | undefined;
  readonly usageLimitRecoveryCancelledAt?: string | null | undefined;
  readonly usageLimitRecoveryLastResetAt?: string | null | undefined;
}

/**
 * Where recovery stands for a thread. A live recovery record always wins: its own `state`
 * is authoritative over the historical markers kept beside it.
 */
export function resolveUsageLimitRecoveryState(
  evidence: UsageLimitRecoveryEvidence,
): UsageLimitRecoveryState {
  const recovery = evidence.usageLimitRecovery ?? null;
  if (recovery?.state === "resuming") return "resuming";
  if (recovery != null) return "waiting";
  if (evidence.usageLimitRecoverySource != null) return "source-admitted";
  if (
    evidence.usageLimitRecoveryCancelledTurnId != null ||
    evidence.usageLimitRecoveryCancelledAt != null
  ) {
    return "cancelled";
  }
  if (evidence.usageLimitRecoveryLastResetAt != null) return "cleared";
  return "none";
}

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Has this reset window already been handled? `usageLimitRecoveryLastResetAt` is stamped
 * when a window is resumed, so a new schedule for the same or an earlier instant must not
 * arm a second recovery. This replaces the raw two-timestamp comparison the decider made.
 */
export function isUsageLimitResetWindowHandled(input: {
  readonly handledResetAt: string | null | undefined;
  readonly resetAt: string;
}): boolean {
  const handledMs = parseMs(input.handledResetAt);
  const resetMs = parseMs(input.resetAt);
  return handledMs !== null && resetMs !== null && resetMs <= handledMs;
}

/**
 * A Stop must not inherit ownership from a newer admitted send. The recovery record names
 * its turn (resumed turn when resuming), the source names the admitted turn, and a legacy
 * cancel record without a turn only covers turns requested before it.
 */
export function isUsageLimitTurnCancelled(input: {
  readonly cancelledTurnId: string | null | undefined;
  readonly cancelledAt: string | null | undefined;
  readonly turnId: string;
  readonly latestTurnRequestedAt: string | null | undefined;
}): boolean {
  if (input.cancelledTurnId != null) {
    return input.cancelledTurnId === input.turnId;
  }
  const cancelledAtMs = parseMs(input.cancelledAt);
  const requestedAtMs = parseMs(input.latestTurnRequestedAt);
  return cancelledAtMs !== null && requestedAtMs !== null && requestedAtMs <= cancelledAtMs;
}
