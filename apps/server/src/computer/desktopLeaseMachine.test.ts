// FILE: desktopLeaseMachine.test.ts
// Purpose: Lifecycle matrix for the desktop exclusive-lease machine.
// Layer: Server runtime unit test.
// Covers: every legal edge, every illegal edge, the pure state projection, and
// the turn-mismatch / deferred-release sequences the manager relies on.

import { describe, expect, it } from "vitest";

import {
  assertDesktopLeaseTransition,
  canTransitionDesktopLease,
  DESKTOP_LEASE_TRANSITIONS,
  DesktopLeaseLedger,
  desktopLeaseHeld,
  desktopLeaseReleasing,
  desktopLeaseStateOf,
  isDesktopLeaseState,
  type DesktopLeaseState,
} from "./desktopLeaseMachine.ts";

const STATES = Object.keys(DESKTOP_LEASE_TRANSITIONS) as DesktopLeaseState[];

/** Hand-written edges: the matrix fails if the table gains or loses one. */
const LEGAL_EDGES: ReadonlyArray<readonly [DesktopLeaseState, DesktopLeaseState]> = [
  ["free", "granted"],
  ["free", "background-leased"],
  ["granted", "renewed"],
  ["granted", "release-requested"],
  ["granted", "released"],
  ["granted", "stale-reclaimed"],
  ["renewed", "renewed"],
  ["renewed", "release-requested"],
  ["renewed", "released"],
  ["renewed", "stale-reclaimed"],
  ["release-requested", "release-requested"],
  ["release-requested", "renewed"],
  ["release-requested", "released"],
  ["release-requested", "stale-reclaimed"],
  ["released", "free"],
  ["released", "granted"],
  ["released", "background-leased"],
  ["background-leased", "background-leased"],
  ["background-leased", "granted"],
  ["background-leased", "released"],
  ["stale-reclaimed", "stale-reclaimed"],
  ["stale-reclaimed", "renewed"],
  ["stale-reclaimed", "release-requested"],
  ["stale-reclaimed", "released"],
  ["stale-reclaimed", "background-leased"],
];

const legalKeys = new Set(LEGAL_EDGES.map(([from, to]) => `${from}->${to}`));

describe("desktop lease lifecycle matrix", () => {
  for (const from of STATES) {
    for (const to of STATES) {
      const legal = legalKeys.has(`${from}->${to}`);
      it(`${from} -> ${to} is ${legal ? "legal" : "illegal"}`, () => {
        expect(canTransitionDesktopLease(from, to)).toBe(legal);
        if (legal) {
          expect(() => assertDesktopLeaseTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertDesktopLeaseTransition(from, to)).toThrow(
            `Illegal desktop lease transition: ${from} -> ${to}`,
          );
        }
      });
    }
  }

  it("declares exactly the hand-written edge set", () => {
    const declared = STATES.flatMap((from) =>
      (DESKTOP_LEASE_TRANSITIONS[from] as ReadonlyArray<DesktopLeaseState>).map(
        (to) => `${from}->${to}`,
      ),
    );
    expect(new Set(declared)).toEqual(legalKeys);
    expect(declared).toHaveLength(LEGAL_EDGES.length);
  });

  it("partitions held and releasing states", () => {
    expect(STATES.filter(desktopLeaseHeld)).toEqual([
      "granted",
      "renewed",
      "release-requested",
      "stale-reclaimed",
    ]);
    expect(STATES.filter(desktopLeaseReleasing)).toEqual(["release-requested", "released"]);
    expect(isDesktopLeaseState("granted")).toBe(true);
    expect(isDesktopLeaseState("held")).toBe(false);
  });
});

describe("desktop lease ledger", () => {
  it("walks a full acquire, renew, defer, release sequence", () => {
    const ledger = new DesktopLeaseLedger();
    expect(ledger.state).toBe("free");
    ledger.transition("granted");
    ledger.transition("renewed");
    ledger.transition("release-requested");
    // A renewed lease during the deferred release keeps the request alive.
    ledger.transition("renewed");
    ledger.transition("release-requested");
    ledger.transition("released");
    ledger.transition("free");
    expect(ledger.state).toBe("free");
  });

  it("releases a background-only owner through released to free", () => {
    const ledger = new DesktopLeaseLedger();
    ledger.transition("background-leased");
    ledger.transition("background-leased");
    ledger.transition("released");
    ledger.transition("free");
    expect(ledger.state).toBe("free");
  });

  it("refuses an illegal edge without moving", () => {
    const ledger = new DesktopLeaseLedger();
    ledger.transition("granted");
    expect(ledger.tryTransition("background-leased")).toBe(false);
    expect(ledger.state).toBe("granted");
    expect(() => ledger.transition("free")).toThrow(/granted -> free/);
    expect(ledger.state).toBe("granted");
  });

  it("reclaims a stale lease for a different owner", () => {
    const ledger = new DesktopLeaseLedger();
    ledger.transition("granted");
    // The idle owner's release arrives after the reclaim: the manager returns
    // early on the owner check, so the ledger stays with the new owner.
    ledger.transition("stale-reclaimed");
    ledger.transition("renewed");
    expect(ledger.state).toBe("renewed");
  });
});

describe("desktopLeaseStateOf", () => {
  it("projects the manager's lease facts onto one resting state", () => {
    expect(desktopLeaseStateOf({ desktop: null, backgroundTargets: 0 })).toBe("free");
    expect(desktopLeaseStateOf({ desktop: null, backgroundTargets: 2 })).toBe("background-leased");
    expect(
      desktopLeaseStateOf({
        desktop: { releaseRequested: false, reclaimed: false },
        backgroundTargets: 0,
      }),
    ).toBe("granted");
    expect(
      desktopLeaseStateOf({
        desktop: { releaseRequested: false, reclaimed: true },
        backgroundTargets: 0,
      }),
    ).toBe("stale-reclaimed");
    expect(
      desktopLeaseStateOf({
        desktop: { releaseRequested: true, reclaimed: true },
        backgroundTargets: 0,
      }),
    ).toBe("release-requested");
  });
});
