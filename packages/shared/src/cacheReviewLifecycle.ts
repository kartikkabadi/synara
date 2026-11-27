// FILE: cacheReviewLifecycle.ts
// Purpose: The Claude cold-cache review as one explicit machine. Its legality lived in
//          scattered status lists (`!== "compacting" && !== "uncertain"`,
//          `(status !== "pending" && status !== "failed")`, `!== "failed"`).
// Layer: Shared orchestration utility (server decider, reactor and desktop update gate)
// Exports: status list, event edge table and guards, plus the blocking predicate.
//
// STATES (pending | responding | compacting | failed | uncertain)
//
//   pending ──respond──> responding ──start-compaction──> compacting ──compacted──> responding
//      │  ^                  │  ^                              │
//      │  └──context-changed─┘  └──────────compacted───────────┘
//      │                     │                                 │
//      ├──attempt-rejected──> failed <──attempt-rejected───────┤
//      └──review──> pending  │                                 │
//                            └──attempt-unconfirmed──> uncertain
//   failed ──respond──> responding      uncertain ──start-compaction──> compacting
//   any ──clear──> (record removed)
//
//   pending     the user is asked whether to resume with a cold cache; nothing is in flight
//   responding  a response is being delivered (continue, or the compaction hand-off)
//   compacting  a native compaction turn is running; only a compacted/failed/uncertain
//               outcome may close it
//   failed      the attempt was refused or could not start; the user may respond again
//   uncertain   the attempt may or may not have reached the provider; the user may retry
//
// `context-changed` is the refresh path: the live assessment no longer matches the review,
// so the reactor writes a new review id back to pending instead of acting on stale evidence.

import type { PendingClaudeCacheReview } from "@synara/contracts";

export const CLAUDE_CACHE_REVIEW_STATUSES = [
  "pending",
  "responding",
  "compacting",
  "failed",
  "uncertain",
] as const satisfies ReadonlyArray<PendingClaudeCacheReview["status"]>;

export type ClaudeCacheReviewStatus = (typeof CLAUDE_CACHE_REVIEW_STATUSES)[number];

export const CLAUDE_CACHE_REVIEW_EVENTS = [
  "review",
  "respond",
  "context-changed",
  "start-compaction",
  "compacted",
  "attempt-rejected",
  "attempt-unconfirmed",
  "clear",
] as const;

export type ClaudeCacheReviewEvent = (typeof CLAUDE_CACHE_REVIEW_EVENTS)[number];

/** Statuses a `clear` event leaves behind: the record is removed entirely. */
export type ClaudeCacheReviewState = ClaudeCacheReviewStatus | "none";

interface ClaudeCacheReviewEdge {
  readonly from: ClaudeCacheReviewStatus;
  readonly event: ClaudeCacheReviewEvent;
  readonly to: ClaudeCacheReviewState;
}

export const CLAUDE_CACHE_REVIEW_EDGES: ReadonlyArray<ClaudeCacheReviewEdge> = [
  // A new review is always written as pending, from any stored status.
  ...CLAUDE_CACHE_REVIEW_STATUSES.map((from) => ({
    from,
    event: "review" as const,
    to: "pending" as const,
  })),
  // The user answered "continue" or chose to compact.
  { from: "pending", event: "respond", to: "responding" },
  { from: "failed", event: "respond", to: "responding" },
  // Reassessment found a different context; the decision is no longer valid.
  { from: "responding", event: "context-changed", to: "pending" },
  { from: "compacting", event: "context-changed", to: "pending" },
  // Native compaction.
  { from: "responding", event: "start-compaction", to: "compacting" },
  { from: "uncertain", event: "start-compaction", to: "compacting" },
  { from: "compacting", event: "compacted", to: "responding" },
  { from: "uncertain", event: "compacted", to: "responding" },
  // Attempt outcome.
  { from: "pending", event: "attempt-rejected", to: "failed" },
  { from: "responding", event: "attempt-rejected", to: "failed" },
  { from: "compacting", event: "attempt-rejected", to: "failed" },
  { from: "uncertain", event: "attempt-rejected", to: "failed" },
  { from: "failed", event: "attempt-rejected", to: "failed" },
  { from: "responding", event: "attempt-unconfirmed", to: "uncertain" },
  { from: "compacting", event: "attempt-unconfirmed", to: "uncertain" },
  // Deleting, archiving or stopping the thread drops the review.
  ...CLAUDE_CACHE_REVIEW_STATUSES.map((from) => ({
    from,
    event: "clear" as const,
    to: "none" as const,
  })),
];

export function claudeCacheReviewStatesAfter(
  from: ClaudeCacheReviewStatus,
  event: ClaudeCacheReviewEvent,
): ReadonlyArray<ClaudeCacheReviewState> {
  return CLAUDE_CACHE_REVIEW_EDGES.filter((edge) => edge.from === from && edge.event === event).map(
    (edge) => edge.to,
  );
}

/** True when the machine declares this event from this status. */
export function canApplyClaudeCacheReviewEvent(
  from: ClaudeCacheReviewStatus,
  event: ClaudeCacheReviewEvent,
): boolean {
  return claudeCacheReviewStatesAfter(from, event).length > 0;
}

export function canTransitionClaudeCacheReview(
  from: ClaudeCacheReviewStatus,
  to: ClaudeCacheReviewState,
): boolean {
  return CLAUDE_CACHE_REVIEW_EDGES.some((edge) => edge.from === from && edge.to === to);
}

const CLAUDE_CACHE_REVIEW_STATUS_SET: ReadonlySet<string> = new Set(CLAUDE_CACHE_REVIEW_STATUSES);

export function isClaudeCacheReviewStatus(value: string): value is ClaudeCacheReviewStatus {
  return CLAUDE_CACHE_REVIEW_STATUS_SET.has(value);
}

/** Only `failed` is settled: every other stored review still expects an outcome. */
export function isClaudeCacheReviewBlocking(
  status: ClaudeCacheReviewStatus | null | undefined,
): boolean {
  return status != null && status !== "failed";
}

/** A compaction result may only close a run that is still open. */
export function canCloseClaudeCacheReview(status: ClaudeCacheReviewStatus): boolean {
  return canApplyClaudeCacheReviewEvent(status, "compacted");
}
