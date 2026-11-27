// FILE: providerLifecycleOwnership.ts
// Purpose: Single declaration of a lifecycle run's generation-ownership machine.
// Layer: Provider runtime infrastructure
// Exports: the ownership states, transition table, guard, and a small holder.
// Depends on: nothing.
//
// A lifecycle run publishes its generation eagerly, before it knows whether the
// operation it guards will change anything. Ownership is claimed afterwards:
//
//   provisional ─┬─> committed   (this run's generation is now observable)
//                ├─> adopted     (an existing generation is now observable)
//                ├─> retired     ("this thread has no generation" is now true)
//                └─> rewound     (nothing was claimed; restore the previous)
//
// `unowned` is the thread before any run publishes, or after a retire. Only a
// provisional run may settle; committed, adopted and retired are lasting and
// rewound is terminal for that run. Without this table the coordinator encoded
// the same rules in an `owned` boolean, a mutable `ownedGeneration`, and three
// branches that had to agree.

export const PROVIDER_LIFECYCLE_OWNERSHIP_STATES = [
  "unowned",
  "provisional",
  "committed",
  "adopted",
  "retired",
  "rewound",
] as const;

export type ProviderLifecycleOwnershipState = (typeof PROVIDER_LIFECYCLE_OWNERSHIP_STATES)[number];

export const PROVIDER_LIFECYCLE_OWNERSHIP_TRANSITIONS = {
  unowned: ["provisional"],
  provisional: ["committed", "adopted", "retired", "rewound"],
  committed: [],
  adopted: [],
  retired: [],
  rewound: [],
} as const satisfies Record<
  ProviderLifecycleOwnershipState,
  ReadonlyArray<ProviderLifecycleOwnershipState>
>;

export function canTransitionProviderLifecycleOwnership(
  from: ProviderLifecycleOwnershipState,
  to: ProviderLifecycleOwnershipState,
): boolean {
  return (
    PROVIDER_LIFECYCLE_OWNERSHIP_TRANSITIONS[from] as ReadonlyArray<ProviderLifecycleOwnershipState>
  ).includes(to);
}

export function assertProviderLifecycleOwnershipTransition(
  from: ProviderLifecycleOwnershipState,
  to: ProviderLifecycleOwnershipState,
): void {
  if (!canTransitionProviderLifecycleOwnership(from, to)) {
    throw new Error(`Invalid provider lifecycle ownership transition: ${from} -> ${to}`);
  }
}

/** The run took lasting ownership, so exiting it must not restore the previous generation. */
export function isProviderLifecycleOwnershipClaimed(
  state: ProviderLifecycleOwnershipState,
): boolean {
  return state === "committed" || state === "adopted" || state === "retired";
}

/**
 * One lifecycle run's ownership. It starts provisional because the coordinator
 * publishes the run's generation before the operation runs; a caller that
 * builds the holder for inspection can start it unowned instead.
 */
export class ProviderLifecycleOwnership {
  #state: ProviderLifecycleOwnershipState;

  constructor(initial: ProviderLifecycleOwnershipState = "provisional") {
    this.#state = initial;
  }

  get state(): ProviderLifecycleOwnershipState {
    return this.#state;
  }

  get claimed(): boolean {
    return isProviderLifecycleOwnershipClaimed(this.#state);
  }

  /** A refused settle is a logic error in the coordinator, never a silent no-op. */
  commit(): void {
    this.#settle("committed");
  }

  adopt(): void {
    this.#settle("adopted");
  }

  retire(): void {
    this.#settle("retired");
  }

  rewind(): void {
    this.#settle("rewound");
  }

  #settle(next: ProviderLifecycleOwnershipState): void {
    assertProviderLifecycleOwnershipTransition(this.#state, next);
    this.#state = next;
  }
}
