// FILE: deviceLifecycleMachine.test.ts
// Purpose: Lifecycle matrices for the device attachment and stream machines.
// Layer: Server runtime unit test.
// Covers: every legal and illegal edge of both machines, the published phase
// projection, and the superseded/terminal partitions.

import { describe, expect, it } from "vitest";

import {
  assertDeviceAttachmentTransition,
  assertDeviceStreamTransition,
  canTransitionDeviceAttachment,
  canTransitionDeviceStream,
  createDeviceAttachmentLedger,
  createDeviceStreamLedger,
  DEVICE_ATTACHMENT_TRANSITIONS,
  DEVICE_STREAM_TRANSITIONS,
  deviceAttachPhaseOf,
  deviceAttachmentInProgress,
  deviceStreamPublishes,
  isDeviceAttachmentState,
  isDeviceStreamState,
  type DeviceAttachmentState,
  type DeviceStreamState,
} from "./deviceLifecycleMachine.ts";

const ATTACH_STATES = Object.keys(DEVICE_ATTACHMENT_TRANSITIONS) as DeviceAttachmentState[];
const STREAM_STATES = Object.keys(DEVICE_STREAM_TRANSITIONS) as DeviceStreamState[];

const PROGRESS: ReadonlyArray<DeviceAttachmentState> = [
  "attach-intent",
  "booting",
  "waiting-for-display",
  "connecting",
];

/** Hand-written edges: the matrix fails if the table gains or loses one. */
const ATTACH_LEGAL: ReadonlyArray<readonly [DeviceAttachmentState, DeviceAttachmentState]> = [
  ["detached", "attach-intent"],
  ...PROGRESS.flatMap((from) =>
    (
      [
        "attach-intent",
        "booting",
        "waiting-for-display",
        "connecting",
        "live",
        "deferred",
        "failed",
        "detached",
        "superseded",
      ] satisfies ReadonlyArray<DeviceAttachmentState>
    ).map((to) => [from, to] as const),
  ),
  ["live", "attach-intent"],
  ["live", "connecting"],
  ["live", "deferred"],
  ["live", "failed"],
  ["live", "detached"],
  ["live", "superseded"],
  ["deferred", "attach-intent"],
  ["deferred", "connecting"],
  ["deferred", "live"],
  ["deferred", "deferred"],
  ["deferred", "failed"],
  ["deferred", "detached"],
  ["deferred", "superseded"],
  ["failed", "attach-intent"],
  ["failed", "booting"],
  ["failed", "waiting-for-display"],
  ["failed", "connecting"],
  ["failed", "live"],
  ["failed", "detached"],
  ["failed", "superseded"],
];

const attachLegalKeys = new Set(ATTACH_LEGAL.map(([from, to]) => `${from}->${to}`));

describe("device attachment lifecycle matrix", () => {
  for (const from of ATTACH_STATES) {
    for (const to of ATTACH_STATES) {
      it(`${from} -> ${to} matches the guard`, () => {
        const legal = attachLegalKeys.has(`${from}->${to}`);
        expect(canTransitionDeviceAttachment(from, to)).toBe(legal);
        if (legal) {
          expect(() => assertDeviceAttachmentTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertDeviceAttachmentTransition(from, to)).toThrow(
            `Illegal device attachment transition: ${from} -> ${to}`,
          );
        }
      });
    }
  }

  it("declares one edge per hand-written rule", () => {
    const declared = ATTACH_STATES.flatMap((from) =>
      (DEVICE_ATTACHMENT_TRANSITIONS[from] as ReadonlyArray<DeviceAttachmentState>).map(
        (to) => `${from}->${to}`,
      ),
    );
    expect(new Set(declared)).toEqual(attachLegalKeys);
    expect(declared).toHaveLength(ATTACH_LEGAL.length);
  });

  it("projects only the three wait states onto the published phase", () => {
    expect(ATTACH_STATES.filter((state) => deviceAttachPhaseOf(state) !== null)).toEqual([
      "booting",
      "waiting-for-display",
      "connecting",
    ]);
    expect(ATTACH_STATES.filter(deviceAttachmentInProgress)).toEqual(PROGRESS);
    expect(isDeviceAttachmentState("live")).toBe(true);
    expect(isDeviceAttachmentState("attached")).toBe(false);
  });

  it("treats superseded as terminal", () => {
    expect(DEVICE_ATTACHMENT_TRANSITIONS.superseded).toEqual([]);
    const ledger = createDeviceAttachmentLedger();
    ledger.transition("attach-intent");
    ledger.transition("superseded");
    expect(ledger.tryTransition("detached")).toBe(false);
    expect(ledger.state).toBe("superseded");
  });
});

describe("device stream lifecycle matrix", () => {
  for (const from of STREAM_STATES) {
    for (const to of STREAM_STATES) {
      it(`${from} -> ${to} matches the guard`, () => {
        const tableSays = (
          DEVICE_STREAM_TRANSITIONS[from] as ReadonlyArray<DeviceStreamState>
        ).includes(to);
        expect(canTransitionDeviceStream(from, to)).toBe(tableSays);
        if (tableSays) {
          expect(() => assertDeviceStreamTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertDeviceStreamTransition(from, to)).toThrow(
            `Illegal device stream transition: ${from} -> ${to}`,
          );
        }
      });
    }
  }

  it("declares exactly the hand-written edge set", () => {
    const expected = new Set([
      "idle->desired",
      "desired->attaching",
      "desired->idle",
      "desired->detaching",
      "attaching->active",
      "attaching->desired",
      "attaching->detaching",
      "attaching->idle",
      "active->detaching",
      "active->recovering",
      "active->idle",
      "detaching->idle",
      "detaching->desired",
      "detaching->attaching",
      "recovering->attaching",
      "recovering->active",
      "recovering->desired",
      "recovering->detaching",
      "recovering->idle",
    ]);
    const declared = new Set(
      STREAM_STATES.flatMap((from) =>
        (DEVICE_STREAM_TRANSITIONS[from] as ReadonlyArray<DeviceStreamState>).map(
          (to) => `${from}->${to}`,
        ),
      ),
    );
    expect(declared).toEqual(expected);
  });

  it("publishes frames only from active", () => {
    expect(STREAM_STATES.filter(deviceStreamPublishes)).toEqual(["active"]);
    expect(isDeviceStreamState("recovering")).toBe(true);
    expect(isDeviceStreamState("streaming")).toBe(false);
  });

  it("walks desired, attaching, active, detaching, idle", () => {
    const ledger = createDeviceStreamLedger();
    ledger.transition("desired");
    ledger.transition("attaching");
    ledger.transition("active");
    ledger.transition("detaching");
    ledger.transition("idle");
    expect(ledger.state).toBe("idle");
    expect(ledger.tryTransition("active")).toBe(false);
  });

  it("lets a desire change while attaching", () => {
    const ledger = createDeviceStreamLedger("attaching");
    ledger.transition("detaching");
    ledger.transition("attaching");
    ledger.transition("idle");
    expect(ledger.state).toBe("idle");
  });
});
