import { describe, expect, it } from "vitest";

import {
  PROVIDER_LIFECYCLE_OWNERSHIP_STATES,
  PROVIDER_LIFECYCLE_OWNERSHIP_TRANSITIONS,
  ProviderLifecycleOwnership,
  assertProviderLifecycleOwnershipTransition,
  canTransitionProviderLifecycleOwnership,
  isProviderLifecycleOwnershipClaimed,
} from "./providerLifecycleOwnership";

const states = PROVIDER_LIFECYCLE_OWNERSHIP_STATES;

describe("provider lifecycle ownership machine", () => {
  it("declares a row for every state", () => {
    expect(Object.keys(PROVIDER_LIFECYCLE_OWNERSHIP_TRANSITIONS).toSorted()).toEqual(
      [...states].toSorted(),
    );
  });

  it("walks every legal edge and rejects every illegal edge", () => {
    for (const from of states) {
      const legal = PROVIDER_LIFECYCLE_OWNERSHIP_TRANSITIONS[from] as ReadonlyArray<
        (typeof states)[number]
      >;
      for (const to of states) {
        const expected = legal.includes(to);
        expect(canTransitionProviderLifecycleOwnership(from, to), `${from} -> ${to}`).toBe(
          expected,
        );
        if (expected) {
          expect(() => assertProviderLifecycleOwnershipTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertProviderLifecycleOwnershipTransition(from, to)).toThrow(
            `Invalid provider lifecycle ownership transition: ${from} -> ${to}`,
          );
        }
      }
    }
  });

  it("lets only a provisional run settle", () => {
    expect(PROVIDER_LIFECYCLE_OWNERSHIP_TRANSITIONS.provisional).toEqual([
      "committed",
      "adopted",
      "retired",
      "rewound",
    ]);
    for (const settled of ["committed", "adopted", "retired", "rewound"] as const) {
      expect(PROVIDER_LIFECYCLE_OWNERSHIP_TRANSITIONS[settled]).toEqual([]);
    }
  });

  it("treats commit, adopt and retire as claimed, and rewind as not claimed", () => {
    expect(states.filter(isProviderLifecycleOwnershipClaimed)).toEqual([
      "committed",
      "adopted",
      "retired",
    ]);
  });
});

describe("ProviderLifecycleOwnership", () => {
  it("starts provisional and settles once", () => {
    const ownership = new ProviderLifecycleOwnership();
    expect(ownership.state).toBe("provisional");
    expect(() => ownership.commit()).not.toThrow();
    expect(ownership.state).toBe("committed");
    expect(ownership.claimed).toBe(true);
    // A second claim cannot rewrite the first; the run already ended its choice.
    expect(() => ownership.adopt()).toThrow(
      "Invalid provider lifecycle ownership transition: committed -> adopted",
    );
    expect(() => ownership.retire()).toThrow(
      "Invalid provider lifecycle ownership transition: committed -> retired",
    );
    expect(() => ownership.rewind()).toThrow(
      "Invalid provider lifecycle ownership transition: committed -> rewound",
    );
    expect(ownership.state).toBe("committed");
  });

  it("refuses to rewind a run that never published", () => {
    const ownership = new ProviderLifecycleOwnership("unowned");
    expect(() => ownership.rewind()).toThrow(
      "Invalid provider lifecycle ownership transition: unowned -> rewound",
    );
    expect(ownership.state).toBe("unowned");
  });

  it("keeps rewind unclaimed so the caller restores the previous generation", () => {
    const ownership = new ProviderLifecycleOwnership();
    expect(() => ownership.rewind()).not.toThrow();
    expect(ownership.state).toBe("rewound");
    expect(ownership.claimed).toBe(false);
  });
});
