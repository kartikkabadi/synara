import { PendingClaudeCacheReview } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  type ClaudeCacheReviewState,
  CLAUDE_CACHE_REVIEW_EDGES,
  CLAUDE_CACHE_REVIEW_EVENTS,
  CLAUDE_CACHE_REVIEW_STATUSES,
  canApplyClaudeCacheReviewEvent,
  canCloseClaudeCacheReview,
  canTransitionClaudeCacheReview,
  claudeCacheReviewStatesAfter,
  isClaudeCacheReviewBlocking,
  isClaudeCacheReviewStatus,
  type ClaudeCacheReviewEvent,
  type ClaudeCacheReviewStatus,
} from "./cacheReviewLifecycle";

const LEGAL: ReadonlyArray<
  readonly [ClaudeCacheReviewStatus, ClaudeCacheReviewEvent, ClaudeCacheReviewState]
> = [
  ["pending", "respond", "responding"],
  ["failed", "respond", "responding"],
  ["responding", "context-changed", "pending"],
  ["compacting", "context-changed", "pending"],
  ["responding", "start-compaction", "compacting"],
  ["uncertain", "start-compaction", "compacting"],
  ["compacting", "compacted", "responding"],
  ["uncertain", "compacted", "responding"],
  ["pending", "attempt-rejected", "failed"],
  ["responding", "attempt-rejected", "failed"],
  ["compacting", "attempt-rejected", "failed"],
  ["uncertain", "attempt-rejected", "failed"],
  ["responding", "attempt-unconfirmed", "uncertain"],
  ["compacting", "attempt-unconfirmed", "uncertain"],
  ["compacting", "clear", "none"],
];

describe("claude cache review machine", () => {
  it("declares exactly the contract statuses", () => {
    expect(CLAUDE_CACHE_REVIEW_STATUSES).toEqual(PendingClaudeCacheReview.fields.status.literals);
    expect(CLAUDE_CACHE_REVIEW_STATUSES).toEqual([
      "pending",
      "responding",
      "compacting",
      "failed",
      "uncertain",
    ]);
  });

  it.each(LEGAL)("walks %s --%s--> %s", (from, event, to) => {
    expect(claudeCacheReviewStatesAfter(from, event)).toContain(to);
    expect(canTransitionClaudeCacheReview(from, to)).toBe(true);
  });

  it("rejects every illegal edge in the matrix", () => {
    const legal = new Set(CLAUDE_CACHE_REVIEW_EDGES.map((edge) => `${edge.from}:${edge.to}`));
    const targets: ReadonlyArray<ClaudeCacheReviewState> = [
      ...CLAUDE_CACHE_REVIEW_STATUSES,
      "none",
    ];
    for (const from of CLAUDE_CACHE_REVIEW_STATUSES) {
      for (const to of targets) {
        expect(canTransitionClaudeCacheReview(from, to), `${from} -> ${to}`).toBe(
          legal.has(`${from}:${to}`),
        );
      }
    }
  });

  it("lets a new review reset any stored status to pending", () => {
    for (const from of CLAUDE_CACHE_REVIEW_STATUSES) {
      expect(claudeCacheReviewStatesAfter(from, "review")).toEqual(["pending"]);
    }
  });

  it("only closes a compaction from an open compaction run", () => {
    expect(canCloseClaudeCacheReview("compacting")).toBe(true);
    expect(canCloseClaudeCacheReview("uncertain")).toBe(true);
    expect(canCloseClaudeCacheReview("pending")).toBe(false);
    expect(canCloseClaudeCacheReview("responding")).toBe(false);
    expect(canCloseClaudeCacheReview("failed")).toBe(false);
  });

  it("refuses a response from a status that is not waiting for one", () => {
    expect(canApplyClaudeCacheReviewEvent("pending", "respond")).toBe(true);
    expect(canApplyClaudeCacheReviewEvent("failed", "respond")).toBe(true);
    expect(canApplyClaudeCacheReviewEvent("responding", "respond")).toBe(false);
    expect(canApplyClaudeCacheReviewEvent("compacting", "respond")).toBe(false);
    expect(canApplyClaudeCacheReviewEvent("uncertain", "respond")).toBe(false);
  });

  it("treats every stored status except failed as blocking", () => {
    expect(isClaudeCacheReviewBlocking(null)).toBe(false);
    expect(isClaudeCacheReviewBlocking(undefined)).toBe(false);
    expect(isClaudeCacheReviewBlocking("failed")).toBe(false);
    for (const status of CLAUDE_CACHE_REVIEW_STATUSES) {
      if (status === "failed") continue;
      expect(isClaudeCacheReviewBlocking(status), status).toBe(true);
    }
  });

  it("declares every event it names", () => {
    for (const edge of CLAUDE_CACHE_REVIEW_EDGES) {
      expect(CLAUDE_CACHE_REVIEW_EVENTS).toContain(edge.event);
      expect(isClaudeCacheReviewStatus(edge.from)).toBe(true);
    }
    expect(isClaudeCacheReviewStatus("none")).toBe(false);
  });
});
