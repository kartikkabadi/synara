// FILE: computerApprovalMachine.ts
// Purpose: Single declaration of the computer consent (approval gate) state machine.
// Layer: Server runtime (ComputerApprovalGate bookkeeping).
// Exports: the state union, the transition table and the guards.
// Depends on: nothing.
//
// One consent card per thread, per turn, per consent kind (routine actions and
// visible use are separate machines). A card answers one question: is there a
// standing answer for this exact turn, or must the next action ask again?
//
//   none ──> pending ──┬──> granted ──> revoked
//                      ├──> declined
//                      ├──> cancelled
//                      ├──> expired
//                      └──> none        (the turn's record was replaced)
//
// `revoked` names a grant that a desktop interruption (lock, sleep, session
// switch) withdrew: the turn must be asked again. `declined` deliberately
// survives both revocation and a later request in the same turn, because a
// refusal is not authority and re-asking it would nag. `cancelled` and
// `expired` were never answered, so the next request publishes a fresh card.

/** Every phase one turn-slot consent can be in. */
export type ComputerApprovalState =
  | "none"
  | "pending"
  | "granted"
  | "declined"
  | "cancelled"
  | "expired"
  | "revoked";

/** Every legal edge. `none` is the absence of a card for the turn. */
export const COMPUTER_APPROVAL_TRANSITIONS = {
  none: ["pending"],
  pending: ["granted", "declined", "cancelled", "expired", "none"],
  granted: ["revoked", "none"],
  declined: ["none"],
  cancelled: ["pending", "none"],
  expired: ["pending", "none"],
  revoked: ["pending", "none"],
} as const satisfies Record<ComputerApprovalState, ReadonlyArray<ComputerApprovalState>>;

const APPROVAL_STATE_SET: ReadonlySet<string> = new Set(Object.keys(COMPUTER_APPROVAL_TRANSITIONS));

export function isComputerApprovalState(value: unknown): value is ComputerApprovalState {
  return typeof value === "string" && APPROVAL_STATE_SET.has(value);
}

export function canTransitionComputerApproval(
  from: ComputerApprovalState,
  to: ComputerApprovalState,
): boolean {
  return (COMPUTER_APPROVAL_TRANSITIONS[from] as ReadonlyArray<ComputerApprovalState>).includes(to);
}

export function assertComputerApprovalTransition(
  from: ComputerApprovalState,
  to: ComputerApprovalState,
): void {
  if (canTransitionComputerApproval(from, to)) return;
  throw new Error(`Illegal computer approval transition: ${from} -> ${to}`);
}

/** The turn already has an answer; a further request must not publish a card. */
export function approvalStateAnswersRequest(state: ComputerApprovalState): boolean {
  return state === "granted" || state === "declined";
}

/** The state a request start may publish from; every other answered state re-asks. */
export function approvalStateCanPrompt(state: ComputerApprovalState): boolean {
  return !approvalStateAnswersRequest(state);
}

/** A minimal carrier the guards mutate in place. */
export interface ComputerApprovalCarrier {
  state: ComputerApprovalState;
}

/** Apply one hand-written edge to `carrier`, or throw when the table forbids it. */
export function transitionComputerApproval<T extends ComputerApprovalCarrier>(
  carrier: T,
  to: ComputerApprovalState,
): T {
  assertComputerApprovalTransition(carrier.state, to);
  carrier.state = to;
  return carrier;
}
