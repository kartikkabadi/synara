// FILE: checkpointRevertLifecycle.ts
// Purpose: The checkpoint-revert lifecycle as one explicit machine. Revert progress was
//          inferred by sorting three activity kinds and asking whether the newest one was
//          "started"; a start with no terminal activity blocked every later turn forever.
// Layer: Server orchestration (command invariants + startup reconciliation)
// Exports: the activity kinds, the state list and transition table, the guard, and the
//          derivation from a thread's activity timeline.
//
// STATES (idle | started | succeeded | failed)
//
//   idle ──start──> started ──succeed──> succeeded ──start──> started
//                      │
//                      └──fail──> failed ──start──> started
//
//   idle       no revert has ever run for this thread
//   started    a revert is in flight; new turns, deletes and rollbacks are refused
//   succeeded  the revert completed; a later revert may start again
//   failed     the revert did not complete; retrying is the same `start` edge
//
// ABANDONED START
//   `started` without a terminal activity is only credible while it is recent. A process
//   that dies between the start and terminal activity (or a revert whose reactor is torn
//   down) would otherwise wedge turn start indefinitely. After
//   `CHECKPOINT_REVERT_STARTED_TTL_MS` the state reads `failed`, so the thread can move
//   again. This is the one behavior change here: turn start no longer blocks on a start
//   activity that will never be closed.

import type { OrchestrationThreadActivity } from "@synara/contracts";

export const CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND = "checkpoint.revert.started";
export const CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND = "checkpoint.revert.succeeded";
export const CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND = "checkpoint.revert.failed";

/** A start older than this with no terminal activity is treated as failed/abandoned. */
export const CHECKPOINT_REVERT_STARTED_TTL_MS = 10 * 60 * 1_000;

export const CHECKPOINT_REVERT_STATES = ["idle", "started", "succeeded", "failed"] as const;
export type CheckpointRevertState = (typeof CHECKPOINT_REVERT_STATES)[number];

export const CHECKPOINT_REVERT_EVENTS = ["start", "succeed", "fail"] as const;
export type CheckpointRevertEvent = (typeof CHECKPOINT_REVERT_EVENTS)[number];

const CHECKPOINT_REVERT_EDGES: ReadonlyArray<{
  readonly from: CheckpointRevertState;
  readonly event: CheckpointRevertEvent;
  readonly to: CheckpointRevertState;
}> = [
  { from: "idle", event: "start", to: "started" },
  { from: "started", event: "succeed", to: "succeeded" },
  { from: "started", event: "fail", to: "failed" },
  { from: "succeeded", event: "start", to: "started" },
  { from: "failed", event: "start", to: "started" },
  // Startup reconciliation and the revert reactor may both close the same start.
  { from: "succeeded", event: "succeed", to: "succeeded" },
  { from: "failed", event: "fail", to: "failed" },
];

export function canTransitionCheckpointRevert(
  from: CheckpointRevertState,
  to: CheckpointRevertState,
): boolean {
  return CHECKPOINT_REVERT_EDGES.some((edge) => edge.from === from && edge.to === to);
}

export function checkpointRevertStatesAfter(
  from: CheckpointRevertState,
  event: CheckpointRevertEvent,
): ReadonlyArray<CheckpointRevertState> {
  return CHECKPOINT_REVERT_EDGES.filter(
    (edge) => edge.from === from && edge.event === event,
  ).map((edge) => edge.to);
}

/** Only `started` blocks new work; succeeded and failed are both settled. */
export function isCheckpointRevertInProgress(state: CheckpointRevertState): boolean {
  return state === "started";
}

/** The activity kind a state is recorded as, or null for idle. */
export function checkpointRevertActivityKind(
  state: CheckpointRevertState,
): string | null {
  switch (state) {
    case "idle":
      return null;
    case "started":
      return CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND;
    case "succeeded":
      return CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND;
    case "failed":
      return CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND;
  }
}

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The latest lifecycle activity wins, ordered by journal sequence then time then id — the
 * same total order the previous "newest activity" sort used.
 */
function latestCheckpointRevertActivity(
  activities: ReadonlyArray<
    Pick<OrchestrationThreadActivity, "createdAt" | "id" | "kind" | "sequence">
  >,
): Pick<OrchestrationThreadActivity, "createdAt" | "id" | "kind" | "sequence"> | undefined {
  return activities
    .filter(
      (activity) =>
        activity.kind === CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND ||
        activity.kind === CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND ||
        activity.kind === CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND,
    )
    .toSorted(
      (left, right) =>
        (right.sequence ?? -1) - (left.sequence ?? -1) ||
        right.createdAt.localeCompare(left.createdAt) ||
        right.id.localeCompare(left.id),
    )
    .at(0);
}

export function resolveCheckpointRevertState(
  activities: ReadonlyArray<
    Pick<OrchestrationThreadActivity, "createdAt" | "id" | "kind" | "sequence">
  >,
  nowMs: number = Date.now(),
): CheckpointRevertState {
  const latest = latestCheckpointRevertActivity(activities);
  if (latest === undefined) return "idle";
  if (latest.kind === CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND) {
    const startedAtMs = parseMs(latest.createdAt);
    if (startedAtMs !== null && nowMs - startedAtMs >= CHECKPOINT_REVERT_STARTED_TTL_MS) {
      return "failed";
    }
    return "started";
  }
  if (latest.kind === CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND) return "succeeded";
  if (latest.kind === CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND) return "failed";
  // Activity kinds outside the set were filtered above; this keeps the union exhaustive.
  return "idle";
}

/**
 * The timeline still ends on a start with no terminal activity, at any age. Startup
 * reconciliation uses this to append the missing terminal row even when the blocking
 * guard above has already stopped treating the start as in progress.
 */
export function hasUnresolvedCheckpointRevertStart(
  activities: ReadonlyArray<
    Pick<OrchestrationThreadActivity, "createdAt" | "id" | "kind" | "sequence">
  >,
): boolean {
  const latest = latestCheckpointRevertActivity(activities);
  return latest?.kind === CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND;
}

/** True when a revert is in flight and must block turn start, delete or rollback. */
export function threadHasCheckpointRevertInProgress(
  thread: {
    readonly activities: ReadonlyArray<
      Pick<OrchestrationThreadActivity, "createdAt" | "id" | "kind" | "sequence">
    >;
  },
  nowMs: number = Date.now(),
): boolean {
  return isCheckpointRevertInProgress(resolveCheckpointRevertState(thread.activities, nowMs));
}
