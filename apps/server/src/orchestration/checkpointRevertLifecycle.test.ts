import { EventId } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND,
  CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND,
  CHECKPOINT_REVERT_STARTED_TTL_MS,
  CHECKPOINT_REVERT_STATES,
  CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND,
  canTransitionCheckpointRevert,
  checkpointRevertActivityKind,
  checkpointRevertStatesAfter,
  isCheckpointRevertInProgress,
  resolveCheckpointRevertState,
  threadHasCheckpointRevertInProgress,
  type CheckpointRevertEvent,
  type CheckpointRevertState,
} from "./checkpointRevertLifecycle";

const NOW = Date.parse("2026-11-27T06:00:00.000Z");
const RECENT = new Date(NOW - 1_000).toISOString();
const STALE = new Date(NOW - CHECKPOINT_REVERT_STARTED_TTL_MS - 1_000).toISOString();

function activity(kind: string, createdAt: string, sequence = 1) {
  return {
    id: EventId.makeUnsafe(`${kind}:${sequence}:${createdAt}`),
    kind,
    createdAt,
    sequence,
  };
}

const LEGAL: ReadonlyArray<readonly [CheckpointRevertState, CheckpointRevertEvent, CheckpointRevertState]> = [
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
      LEGAL.map(([from, , to]) => `${from}:${to}`).concat([
        "succeeded:succeeded",
        "failed:failed",
      ]),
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
    expect(resolveCheckpointRevertState([], NOW)).toBe("idle");
    expect(
      resolveCheckpointRevertState(
        [activity("tool.completed", RECENT, 1)],
        NOW,
      ),
    ).toBe("idle");
  });

  it("reads the newest lifecycle activity by sequence, then time, then id", () => {
    expect(
      resolveCheckpointRevertState(
        [
          activity(CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND, RECENT, 10),
          activity(CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND, RECENT, 11),
        ],
        NOW,
      ),
    ).toBe("succeeded");
    expect(
      resolveCheckpointRevertState(
        [
          activity(CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND, RECENT, 10),
          activity(CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND, RECENT, 12),
        ],
        NOW,
      ),
    ).toBe("failed");
  });

  it("treats a fresh start as in progress and a stale start as abandoned", () => {
    expect(
      threadHasCheckpointRevertInProgress(
        { activities: [activity(CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND, RECENT)] },
        NOW,
      ),
    ).toBe(true);
    // The wedge this machine fixes: no terminal activity ever arrives.
    expect(
      threadHasCheckpointRevertInProgress(
        { activities: [activity(CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND, STALE)] },
        NOW,
      ),
    ).toBe(false);
    expect(
      resolveCheckpointRevertState(
        [activity(CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND, STALE)],
        NOW,
      ),
    ).toBe("failed");
  });

  it("allows a retry after an abandoned start", () => {
    const abandoned = resolveCheckpointRevertState(
      [activity(CHECKPOINT_REVERT_STARTED_ACTIVITY_KIND, STALE)],
      NOW,
    );
    expect(canTransitionCheckpointRevert(abandoned, "started")).toBe(true);
  });
});
