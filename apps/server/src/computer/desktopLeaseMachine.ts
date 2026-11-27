// FILE: desktopLeaseMachine.ts
// Purpose: Single declaration of the desktop exclusive-lease state machine.
// Layer: Server runtime (ComputerManager lease bookkeeping).
// Exports: the state union, the transition table, the guard and the ledger that applies it.
// Depends on: nothing.
//
// One desktop, one owner. A lease answers who may drive the pointer and the
// keyboard right now, and whether a release has been asked for but cannot be
// honoured yet because the owner still has a call in flight.
//
//   free ──> granted ──> renewed
//    │          │  \        │
//    │          │   └───────┴──> release-requested ──> released ──> free
//    │          └──────────────> stale-reclaimed
//    └──> background-leased <──> (background target ownership, no desktop lease)
//
// `released` is a single tick: the lease record is dropped and ownership moves
// straight on to the next holder, or back to `free`. `stale-reclaimed` names a
// lease whose owner went idle with nothing in flight and lost the desktop to
// another owner; it carries the new owner, so its outgoing edges match
// `granted`.
//
// The table is the authority. ComputerManager asks the ledger before every
// mutation instead of comparing lease fields by hand, and the lifecycle matrix
// in `desktopLeaseMachine.test.ts` fails when an edge here stops matching what
// the manager does.

/** Every phase one desktop's exclusive ownership can be in. */
export type DesktopLeaseState =
  | "free"
  | "granted"
  | "renewed"
  | "release-requested"
  | "released"
  | "background-leased"
  | "stale-reclaimed";

/** Every legal edge. A release in flight (`released`) always lands on a resting state. */
export const DESKTOP_LEASE_TRANSITIONS = {
  free: ["granted", "background-leased"],
  granted: ["renewed", "release-requested", "released", "stale-reclaimed"],
  renewed: ["renewed", "release-requested", "released", "stale-reclaimed"],
  "release-requested": ["release-requested", "renewed", "released", "stale-reclaimed"],
  released: ["free", "granted", "background-leased"],
  "background-leased": ["background-leased", "granted", "released"],
  "stale-reclaimed": [
    "stale-reclaimed",
    "renewed",
    "release-requested",
    "released",
    "background-leased",
  ],
} as const satisfies Record<DesktopLeaseState, ReadonlyArray<DesktopLeaseState>>;

const LEASE_STATE_SET: ReadonlySet<string> = new Set(Object.keys(DESKTOP_LEASE_TRANSITIONS));

export function isDesktopLeaseState(value: unknown): value is DesktopLeaseState {
  return typeof value === "string" && LEASE_STATE_SET.has(value);
}

/** Whether the desktop's ownership may move from `from` to `to`. */
export function canTransitionDesktopLease(from: DesktopLeaseState, to: DesktopLeaseState): boolean {
  return (DESKTOP_LEASE_TRANSITIONS[from] as ReadonlyArray<DesktopLeaseState>).includes(to);
}

/** Guard for a caller that cannot continue on an illegal edge. */
export function assertDesktopLeaseTransition(from: DesktopLeaseState, to: DesktopLeaseState): void {
  if (canTransitionDesktopLease(from, to)) return;
  throw new Error(`Illegal desktop lease transition: ${from} -> ${to}`);
}

/** States in which a thread owns the desktop itself. */
export function desktopLeaseHeld(state: DesktopLeaseState): boolean {
  return (
    state === "granted" ||
    state === "renewed" ||
    state === "release-requested" ||
    state === "stale-reclaimed"
  );
}

/** States in which the owner is being asked to give the desktop up. */
export function desktopLeaseReleasing(state: DesktopLeaseState): boolean {
  return state === "release-requested" || state === "released";
}

/**
 * The manager's lease facts, reduced to the one resting state that describes
 * them. `desktop` is the exclusive lease record (if any); `backgroundTargets`
 * is how many background-scoped targets the current owner holds.
 */
export function desktopLeaseStateOf(input: {
  readonly desktop: { readonly releaseRequested: boolean; readonly reclaimed: boolean } | null;
  readonly backgroundTargets: number;
}): DesktopLeaseState {
  if (input.desktop) {
    if (input.desktop.releaseRequested) return "release-requested";
    return input.desktop.reclaimed ? "stale-reclaimed" : "granted";
  }
  return input.backgroundTargets > 0 ? "background-leased" : "free";
}

/**
 * Applies the table to the manager's phase. Transitions are synchronous, so a
 * ledger is never observed mid-edge; the phase only changes through here.
 */
export class DesktopLeaseLedger {
  private phase: DesktopLeaseState = "free";

  get state(): DesktopLeaseState {
    return this.phase;
  }

  /** Move to `next`, or throw when the table has no such edge. */
  transition(next: DesktopLeaseState): DesktopLeaseState {
    assertDesktopLeaseTransition(this.phase, next);
    this.phase = next;
    return this.phase;
  }

  /** Move to `next` only when the edge exists; returns whether it moved. */
  tryTransition(next: DesktopLeaseState): boolean {
    if (!canTransitionDesktopLease(this.phase, next)) return false;
    this.phase = next;
    return true;
  }
}
