import { EventId } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND,
  CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND,
  CHECKPOINT_REVERT_STATES,
  CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND,
  canTransitionCheckpointRevert,
  checkpointRevertActivityKind,
  checkpointRevertStatesAfter,
  isCheckpointRevertInProgress,
  hasUnresolvedCheckpointRevertStart,
  resolveCheckpointRevertState,
  threadHasCheckpointRevertInProgress,
  type CheckpointRevertEvent,
  type CheckpointRevertState,
} from "./checkpointRevertLifecycle";

const NOW = Date.parse("2026-11-27T06:00:00.000Z");
const RECENT = new Date(NOW - 1_000).toISOString();
// An hour behind: longer than any fixed expiry window the old guard used.
const LONG_RUNNING = new Date(NOW - 60 * 60 * 1_000).toISOString();

function activity(kind: string, createdAt: string, sequence = 1) {
  return {
    id: EventId.makeUnsafe(`${kind}:${sequence}:${createdAt}`),
    kind,
    createdAt,
    sequence,
  };
}

const LEGAL: ReadonlyArray<
  readonly [CheckpointRevertState, CheckpointRevertEvent, CheckpointRevertState]
> = [
  ["idle", "start", "started"],
  ["started", "succeed", "succeeded"],
  ["started", "fail", "failed"],
  ["succeeded", "start", "started"],
  ["failed", "start", "started"],
];

describe("checkpoint revert machine", () => {
  it("declares four states with idle as the only never-started one", () => {
    expect(CHECKPOINT_REVERT_STATES).toEqual(["idle", "started", "succeeded", "failed"]);
    for (const state of CHECKPOINT_REVERT_STATES) {
      expect(isCheckpointRevertInProgress(state)).toBe(state === "started");
      expect(checkpointRevertActivityKind(state)).toBe(
        state === "idle" ? null : `checkpoint.revert.${state === "started" ? "started" : state}`,
      );
    }
  });

  it.each(LEGAL)("walks %s --%s--> %s", (from, event, to) => {
    expect(checkpointRevertStatesAfter(from, event)).toContain(to);
    expect(canTransitionCheckpointRevert(from, to)).toBe(true);
  });

  it("rejects every illegal edge in the matrix", () => {
    const legal = new Set(
      LEGAL.map(([from, , to]) => `${from}:${to}`).concat(["succeeded:succeeded", "failed:failed"]),
    );
    for (const from of CHECKPOINT_REVERT_STATES) {
      for (const to of CHECKPOINT_REVERT_STATES) {
        expect(canTransitionCheckpointRevert(from, to), `${from} -> ${to}`).toBe(
          legal.has(`${from}:${to}`),
        );
      }
    }
  });

  it("cannot start twice without a terminal activity or settle from idle", () => {
    expect(checkpointRevertStatesAfter("started", "start")).toEqual([]);
    expect(checkpointRevertStatesAfter("idle", "succeed")).toEqual([]);
    expect(checkpointRevertStatesAfter("idle", "fail")).toEqual([]);
  });
});

describe("resolveCheckpointRevertState", () => {
  it("reads idle with no lifecycle activity", () => {
    expect(resolveCheckpointRevertState([])).toBe("idle");
    expect(resolveCheckpointRevertState([activity("tool.completed", RECENT, 1)])).toBe("idle");
  });

  it("reads the newest lifecycle activity by sequence, then time, then id", () => {
    expect(
      resolveCheckpointRevertState([
        activity(CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND, RECENT, 10),
        activity(CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND, RECENT, 11),
      ]),
    ).toBe("succeeded");
    expect(
      resolveCheckpointRevertState([
        activity(CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND, RECENT, 10),
        activity(CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND, RECENT, 12),
      ]),
    ).toBe("failed");
  });

  it("keeps a start in progress while no terminal activity follows it, at any age", () => {
    expect(
      threadHasCheckpointRevertInProgress({
        activities: [activity(CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND, RECENT)],
      }),
    ).toBe(true);
    // Regression: a revert queued behind the thread lease can outlive any fixed window.
    // Expiring it by wall clock would let a turn, delete or second revert run while the
    // first restore is still writing files.
    expect(
      threadHasCheckpointRevertInProgress({
        activities: [activity(CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND, LONG_RUNNING)],
      }),
    ).toBe(true);
    expect(
      resolveCheckpointRevertState([
        activity(CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND, LONG_RUNNING),
      ]),
    ).toBe("started");
  });

  it("closes an abandoned start only when startup proves the owner is gone", () => {
    const activities = [activity(CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND, LONG_RUNNING)];
    expect(hasUnresolvedCheckpointRevertStart(activities)).toBe(true);
    const closed = [...activities, activity(CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND, RECENT, 2)];
    expect(hasUnresolvedCheckpointRevertStart(closed)).toBe(false);
    expect(threadHasCheckpointRevertInProgress({ activities: closed })).toBe(false);
  });
});
