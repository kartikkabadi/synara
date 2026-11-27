// FILE: sidechatState.ts
// Purpose: One explicit state for a sidechat's expiry lifecycle. The reactor carried its
//          own `isThreadRunning` predicate and the expiry timer re-listed the same
//          conditions (`running || viewerCount > 0 || expiryPending`) at two call sites.
// Layer: Shared runtime utility (sidechat expiry timer + server reactor + decider guard)
// Exports: the state list, transition table and guard, the derivation, and the single
//          expiry-eligibility predicate.
//
// STATES (ordinary | active | running | idle | expired)
//
//   ordinary ──created as a sidechat──> idle
//   idle ──view starts──> active ──view ends──> idle
//   idle | active ──turn or session becomes live──> running ──settles──> idle
//   idle ──window elapses with no view and no work──> expired
//
//   ordinary  not a sidechat: no timer, no expiry
//   idle      a sidechat with nothing live and nobody viewing it — the only expirable state
//   active    somebody is looking at it; the visible-activity heartbeat keeps resetting it
//   running   a turn or provider session is live (including an open approval/input request)
//   expired   the window elapsed; execution is refused and the provider session is unloaded
//
// `expired` is terminal. Everything else can move between the live states freely, because a
// view, a turn start and a turn settle can arrive in any order across reconnects.

import { isThreadBusyState, resolveThreadBusyState } from "./threadBusy";

export const SIDECHAT_STATES = ["ordinary", "active", "running", "idle", "expired"] as const;

export type SidechatState = (typeof SIDECHAT_STATES)[number];

export const SIDECHAT_TRANSITIONS = {
  // A thread becomes a sidechat at creation; the timer never sees `ordinary` afterwards.
  ordinary: ["ordinary", "idle", "active", "running"],
  idle: ["idle", "active", "running", "expired"],
  active: ["active", "idle", "running", "expired"],
  running: ["running", "idle", "active", "expired"],
  // Expiry is terminal: an expired sidechat must start a new one.
  expired: ["expired"],
} as const satisfies Record<SidechatState, ReadonlyArray<SidechatState>>;

export function canTransitionSidechat(from: SidechatState, to: SidechatState): boolean {
  return (SIDECHAT_TRANSITIONS[from] as ReadonlyArray<SidechatState>).includes(to);
}

export interface SidechatStateEvidence {
  readonly isSidechat: boolean;
  readonly expiredAt?: string | null | undefined;
  /** A projected turn or provider session is live, or the user owes an answer. */
  readonly running?: boolean | undefined;
  /** A client currently holds a view lease. */
  readonly viewing?: boolean | undefined;
}

/**
 * Where a sidechat stands. Running wins over viewing (a viewed sidechat that is working is
 * still running), and expired wins over both because nothing may execute after it.
 */
export function resolveSidechatState(evidence: SidechatStateEvidence): SidechatState {
  if (!evidence.isSidechat) return "ordinary";
  if (evidence.expiredAt != null) return "expired";
  if (evidence.running === true) return "running";
  return evidence.viewing === true ? "active" : "idle";
}

/** Only an idle sidechat may expire: a viewed or working one keeps its window open. */
export function isSidechatExpiryEligible(state: SidechatState): boolean {
  return state === "idle";
}

/** The thread is working: either live or blocked on the user, read through the busy machine. */
export function sidechatThreadRunningEvidence(thread: {
  readonly session?:
    | { readonly status: string; readonly activeTurnId?: string | null | undefined }
    | null
    | undefined;
  readonly latestTurn?: { readonly state: string } | null | undefined;
  readonly hasPendingApprovals?: boolean | null | undefined;
  readonly hasPendingUserInput?: boolean | null | undefined;
}): boolean {
  return isThreadBusyState(
    resolveThreadBusyState({
      sessionStatus: thread.session?.status ?? null,
      activeTurnId: thread.session?.activeTurnId ?? null,
      latestTurnState: thread.latestTurn?.state ?? null,
      hasPendingApprovals: thread.hasPendingApprovals,
      hasPendingUserInput: thread.hasPendingUserInput,
    }),
  );
}
