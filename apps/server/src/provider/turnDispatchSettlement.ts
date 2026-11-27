// FILE: turnDispatchSettlement.ts
// Purpose: Single declaration of how a dispatched turn settles into the binding.
// Layer: Provider runtime infrastructure
// Exports: the states, transition table, guard, and a per-dispatch holder.
// Depends on: nothing.
//
// A dispatch is identified by a generation, not a turn id: the adapter can fail
// before naming a turn, and an older generation's result may need to be
// promoted after a newer one fails.
//
//   idle ──> dispatch-in-flight ──> success ──┬──> persisted
//                                              ├──> promoted ──> persisted
//                                              └──> rolled-back
//                 └──────────────> rolled-back
//
// `success` means the adapter accepted the turn and its result is retained but
// the binding row is not written yet. `promoted` means a newer generation
// settled without persisting, so this older retained result is now the latest
// candidate. `persisted` and `rolled-back` are final: a write that may have
// landed is never treated as a retryable failure.

export const TURN_DISPATCH_SETTLEMENT_STATES = [
  "idle",
  "dispatch-in-flight",
  "success",
  "persisted",
  "rolled-back",
  "promoted",
] as const;

export type TurnDispatchSettlementState = (typeof TURN_DISPATCH_SETTLEMENT_STATES)[number];

export const TURN_DISPATCH_SETTLEMENT_TRANSITIONS = {
  idle: ["dispatch-in-flight"],
  "dispatch-in-flight": ["success", "rolled-back"],
  success: ["persisted", "promoted", "rolled-back"],
  promoted: ["persisted", "rolled-back"],
  persisted: [],
  "rolled-back": [],
} as const satisfies Record<
  TurnDispatchSettlementState,
  ReadonlyArray<TurnDispatchSettlementState>
>;

export function canTransitionTurnDispatchSettlement(
  from: TurnDispatchSettlementState,
  to: TurnDispatchSettlementState,
): boolean {
  return (
    TURN_DISPATCH_SETTLEMENT_TRANSITIONS[from] as ReadonlyArray<TurnDispatchSettlementState>
  ).includes(to);
}

export function assertTurnDispatchSettlementTransition(
  from: TurnDispatchSettlementState,
  to: TurnDispatchSettlementState,
): void {
  if (!canTransitionTurnDispatchSettlement(from, to)) {
    throw new Error(`Invalid turn dispatch settlement transition: ${from} -> ${to}`);
  }
}

/** A retained result may still be written; a final one must not be selected again. */
export function isTurnDispatchResultRetained(state: TurnDispatchSettlementState): boolean {
  return state === "success" || state === "promoted";
}

/** The generation is done; the thread may forget it. */
export function isTurnDispatchSettlementFinal(state: TurnDispatchSettlementState): boolean {
  return state === "persisted" || state === "rolled-back";
}

/**
 * One generation's settlement. The provider service keeps one holder per
 * generation that still has an in-flight or retained result, so every decision
 * about that result (write it, drop it, promote it) is checked here instead of
 * being encoded again in the surrounding sets and maps. A generation whose
 * newer successor reaches the row first settles as `rolled-back`: its result is
 * discarded without a write and must never be selected again.
 */
export class TurnDispatchSettlement {
  #state: TurnDispatchSettlementState = "idle";

  constructor(initial: TurnDispatchSettlementState = "idle") {
    this.#state = initial;
  }

  get state(): TurnDispatchSettlementState {
    return this.#state;
  }

  get retained(): boolean {
    return isTurnDispatchResultRetained(this.#state);
  }

  get final(): boolean {
    return isTurnDispatchSettlementFinal(this.#state);
  }

  begin(): boolean {
    return this.#move("dispatch-in-flight");
  }

  succeed(): boolean {
    return this.#move("success");
  }

  persist(): boolean {
    return this.#move("persisted");
  }

  promote(): boolean {
    return this.#move("promoted");
  }

  rollback(): boolean {
    return this.#move("rolled-back");
  }

  /**
   * The owning session exited. A retained result can no longer be written, so
   * the generation settles as discarded instead of staying selectable.
   */
  discard(): boolean {
    if (this.final) return false;
    return this.#move("rolled-back");
  }

  #move(next: TurnDispatchSettlementState): boolean {
    if (!canTransitionTurnDispatchSettlement(this.#state, next)) return false;
    this.#state = next;
    return true;
  }
}
