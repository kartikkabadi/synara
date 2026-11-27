// FILE: deviceLifecycleMachine.ts
// Purpose: Single declaration of the two device state machines: per-thread
// attachment, and the native helper's single stream ownership.
// Layer: Server runtime (DeviceManager).
// Exports: both state unions, both transition tables, their guards and helpers.
// Depends on: the published `DeviceAttachPhase` contract.
//
// A thread's attachment answers "what is the pane waiting on?":
//
//   detached ──> attach-intent ──┬──> booting ──> waiting-for-display ──> connecting ──> live
//                                ├──> connecting ──> live
//                                ├──> deferred          (agent-only, or the stream is another thread's)
//                                ├──> failed            (until the next attach or retry)
//                                └──> superseded        (a newer attach took the thread)
//   any live/waiting state ──> detached
//
// The stream half owns one native helper at a time, and it may change its mind
// while an attach is in flight:
//
//   idle ──> desired ──> attaching ──> active ──> detaching ──> idle
//               │            │            │
//               │            └──> detaching
//               └──> detaching            └──> recovering ──> attaching | active | idle
//
// The tables are the authority. DeviceManager moves both ledgers instead of
// letting readers combine `attachedDeviceUdid`, `attachPhase`, `lastError`,
// `activeStreamUdid` and `desiredStreamUdid`; the lifecycle matrices in
// `deviceLifecycleMachine.test.ts` fail when an edge stops matching the code.

import type { DeviceAttachPhase } from "@synara/contracts";

// ── Per-thread attachment ────────────────────────────────────────────

/** Every phase one thread's device attachment can be in. */
export type DeviceAttachmentState =
  | "detached"
  | "attach-intent"
  | "booting"
  | "waiting-for-display"
  | "connecting"
  | "live"
  | "deferred"
  | "failed"
  | "superseded";

/** Every legal attachment edge. `superseded` is terminal for the losing attempt. */
export const DEVICE_ATTACHMENT_TRANSITIONS = {
  detached: ["attach-intent"],
  "attach-intent": [
    "attach-intent",
    "booting",
    "waiting-for-display",
    "connecting",
    "live",
    "deferred",
    "failed",
    "detached",
    "superseded",
  ],
  booting: [
    "attach-intent",
    "booting",
    "waiting-for-display",
    "connecting",
    "live",
    "deferred",
    "failed",
    "detached",
    "superseded",
  ],
  "waiting-for-display": [
    "attach-intent",
    "waiting-for-display",
    "booting",
    "connecting",
    "live",
    "deferred",
    "failed",
    "detached",
    "superseded",
  ],
  connecting: [
    "attach-intent",
    "connecting",
    "booting",
    "waiting-for-display",
    "live",
    "deferred",
    "failed",
    "detached",
    "superseded",
  ],
  live: ["attach-intent", "connecting", "deferred", "failed", "detached", "superseded"],
  deferred: ["attach-intent", "connecting", "live", "deferred", "failed", "detached", "superseded"],
  failed: [
    "attach-intent",
    "booting",
    "waiting-for-display",
    "connecting",
    "live",
    "detached",
    "superseded",
  ],
  superseded: [],
} as const satisfies Record<DeviceAttachmentState, ReadonlyArray<DeviceAttachmentState>>;

const ATTACHMENT_STATE_SET: ReadonlySet<string> = new Set(
  Object.keys(DEVICE_ATTACHMENT_TRANSITIONS),
);

export function isDeviceAttachmentState(value: unknown): value is DeviceAttachmentState {
  return typeof value === "string" && ATTACHMENT_STATE_SET.has(value);
}

export function canTransitionDeviceAttachment(
  from: DeviceAttachmentState,
  to: DeviceAttachmentState,
): boolean {
  return (DEVICE_ATTACHMENT_TRANSITIONS[from] as ReadonlyArray<DeviceAttachmentState>).includes(to);
}

export function assertDeviceAttachmentTransition(
  from: DeviceAttachmentState,
  to: DeviceAttachmentState,
): void {
  if (canTransitionDeviceAttachment(from, to)) return;
  throw new Error(`Illegal device attachment transition: ${from} -> ${to}`);
}

/** The published wait phase for an attachment state; null for every settled state. */
export function deviceAttachPhaseOf(state: DeviceAttachmentState): DeviceAttachPhase | null {
  return state === "booting" || state === "waiting-for-display" || state === "connecting"
    ? state
    : null;
}

/** The attachment is still coming up and a later stage may follow. */
export function deviceAttachmentInProgress(state: DeviceAttachmentState): boolean {
  return (
    state === "attach-intent" ||
    state === "booting" ||
    state === "waiting-for-display" ||
    state === "connecting"
  );
}

// ── Native stream ownership ──────────────────────────────────────────

/** Every phase the single native stream can be in. */
export type DeviceStreamState =
  | "idle"
  | "desired"
  | "attaching"
  | "active"
  | "detaching"
  | "recovering";

/** Every legal stream edge. `active` is the only state a frame may publish from. */
export const DEVICE_STREAM_TRANSITIONS = {
  idle: ["desired"],
  desired: ["attaching", "idle", "detaching"],
  attaching: ["active", "desired", "detaching", "idle"],
  active: ["detaching", "recovering", "idle"],
  detaching: ["idle", "desired", "attaching"],
  recovering: ["attaching", "active", "desired", "detaching", "idle"],
} as const satisfies Record<DeviceStreamState, ReadonlyArray<DeviceStreamState>>;

const STREAM_STATE_SET: ReadonlySet<string> = new Set(Object.keys(DEVICE_STREAM_TRANSITIONS));

export function isDeviceStreamState(value: unknown): value is DeviceStreamState {
  return typeof value === "string" && STREAM_STATE_SET.has(value);
}

export function canTransitionDeviceStream(from: DeviceStreamState, to: DeviceStreamState): boolean {
  return (DEVICE_STREAM_TRANSITIONS[from] as ReadonlyArray<DeviceStreamState>).includes(to);
}

export function assertDeviceStreamTransition(from: DeviceStreamState, to: DeviceStreamState): void {
  if (canTransitionDeviceStream(from, to)) return;
  throw new Error(`Illegal device stream transition: ${from} -> ${to}`);
}

/** Whether frames for this stream may reach subscribers right now. */
export function deviceStreamPublishes(state: DeviceStreamState): boolean {
  return state === "active";
}

// ── Ledgers ──────────────────────────────────────────────────────────

/** Applies one machine's table, synchronously, so a phase is never read mid-edge. */
export class StateLedger<S extends string> {
  constructor(
    private phase: S,
    private readonly canTransition: (from: S, to: S) => boolean,
    private readonly assertTransition: (from: S, to: S) => void,
  ) {}

  get state(): S {
    return this.phase;
  }

  transition(next: S): S {
    this.assertTransition(this.phase, next);
    this.phase = next;
    return this.phase;
  }

  tryTransition(next: S): boolean {
    if (!this.canTransition(this.phase, next)) return false;
    this.phase = next;
    return true;
  }
}

export function createDeviceAttachmentLedger(
  initial: DeviceAttachmentState = "detached",
): StateLedger<DeviceAttachmentState> {
  return new StateLedger(initial, canTransitionDeviceAttachment, assertDeviceAttachmentTransition);
}

export function createDeviceStreamLedger(
  initial: DeviceStreamState = "idle",
): StateLedger<DeviceStreamState> {
  return new StateLedger(initial, canTransitionDeviceStream, assertDeviceStreamTransition);
}
