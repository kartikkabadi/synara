import { ProjectionPendingInteractionStatus } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  PENDING_INTERACTION_AWAITING_STATUSES,
  PENDING_INTERACTION_CLAIMABLE_STATUSES,
  PENDING_INTERACTION_EDGES,
  PENDING_INTERACTION_EVENTS,
  PENDING_INTERACTION_STATUSES,
  canApplyPendingInteractionRequest,
  canTransitionPendingInteraction,
  isPendingInteractionAwaitingResponse,
  isPendingInteractionResponseClaimable,
  isPendingInteractionStatus,
  pendingInteractionStatusesAfter,
  pendingInteractionStatusesWithEvent,
  respondingInteractionReclaimAt,
  respondingInteractionReclaimCutoff,
} from "./pendingInteractions";

describe("pending interaction response claims", () => {
  it.each(["pending", "retryable", "uncertain"] as const)(
    "allows %s interactions to be claimed",
    (status) => {
      expect(
        isPendingInteractionResponseClaimable({
          status,
          responseRequestedAt: null,
          requestedAt: "2026-07-14T12:31:00.000Z",
        }),
      ).toBe(true);
    },
  );

  it("only reclaims responding interactions after the grace period", () => {
    expect(respondingInteractionReclaimCutoff("2026-07-14T12:31:00.000Z")).toBe(
      "2026-07-14T12:30:30.000Z",
    );
    expect(respondingInteractionReclaimAt("2026-07-14T12:30:30.000Z")).toBe(
      "2026-07-14T12:31:00.000Z",
    );
    expect(
      isPendingInteractionResponseClaimable({
        status: "responding",
        responseRequestedAt: "2026-07-14T12:30:31.000Z",
        requestedAt: "2026-07-14T12:31:00.000Z",
      }),
    ).toBe(false);
    expect(
      isPendingInteractionResponseClaimable({
        status: "responding",
        responseRequestedAt: "2026-07-14T12:30:30.000Z",
        requestedAt: "2026-07-14T12:31:00.000Z",
      }),
    ).toBe(true);
    expect(
      isPendingInteractionResponseClaimable({
        status: "responding",
        responseRequestedAt: null,
        requestedAt: "2026-07-14T12:31:00.000Z",
      }),
    ).toBe(true);
  });

  it("never reclaims confirmed interactions", () => {
    expect(
      isPendingInteractionResponseClaimable({
        status: "confirmed",
        responseRequestedAt: "2026-07-14T12:00:00.000Z",
        requestedAt: "2026-07-14T12:31:00.000Z",
      }),
    ).toBe(false);
  });
});

describe("pending interaction machine", () => {
  const statuses = PENDING_INTERACTION_STATUSES;

  it("declares exactly the contract statuses", () => {
    expect([...statuses]).toEqual([...ProjectionPendingInteractionStatus.literals]);
    for (const status of ProjectionPendingInteractionStatus.literals) {
      expect(isPendingInteractionStatus(status), status).toBe(true);
    }
    expect(isPendingInteractionStatus("requested")).toBe(false);
  });

  it("walks every legal status edge and rejects every illegal one", () => {
    for (const from of statuses) {
      for (const to of statuses) {
        const declared = PENDING_INTERACTION_EDGES.some(
          (edge) => edge.from === from && edge.to === to,
        );
        expect(canTransitionPendingInteraction(from, to), `${from} -> ${to}`).toBe(declared);
      }
    }
  });

  it("only knows the declared events, and every edge belongs to one", () => {
    for (const edge of PENDING_INTERACTION_EDGES) {
      expect(PENDING_INTERACTION_EVENTS, edge.event).toContain(edge.event);
      expect(statuses, `${edge.from} -> ${edge.to}`).toContain(edge.from);
      expect(statuses, `${edge.from} -> ${edge.to}`).toContain(edge.to);
    }
  });

  it("claims only the declared claimable statuses", () => {
    expect([...pendingInteractionStatusesWithEvent("claim")].toSorted()).toEqual(
      [...PENDING_INTERACTION_CLAIMABLE_STATUSES].toSorted(),
    );
    for (const status of statuses) {
      expect(canTransitionPendingInteraction(status, "responding"), status).toBe(
        (PENDING_INTERACTION_CLAIMABLE_STATUSES as ReadonlyArray<string>).includes(status),
      );
    }
  });

  it("counts only open questions as awaiting a response", () => {
    expect([...PENDING_INTERACTION_AWAITING_STATUSES]).toEqual(["pending", "retryable"]);
    for (const status of statuses) {
      expect(isPendingInteractionAwaitingResponse(status), status).toBe(
        status === "pending" || status === "retryable",
      );
    }
    // Awaiting is a strict subset of claimable: uncertain may be answered again but is
    // already in flight, so it must not be counted as an open question.
    for (const status of PENDING_INTERACTION_AWAITING_STATUSES) {
      expect(canTransitionPendingInteraction(status, "responding"), status).toBe(true);
    }
  });

  it("settles a failing response into exactly retryable, uncertain or confirmed", () => {
    expect(pendingInteractionStatusesAfter("responding", "response-failed")).toEqual([
      "retryable",
      "uncertain",
      "confirmed",
    ]);
    for (const status of statuses) {
      if (status === "responding") continue;
      expect(pendingInteractionStatusesAfter(status, "response-failed"), status).toEqual([]);
    }
  });

  it("reopens any status on a new request and settles any status on resolve or stale", () => {
    for (const status of statuses) {
      expect(pendingInteractionStatusesAfter(status, "request"), status).toEqual(["pending"]);
      expect(pendingInteractionStatusesAfter(status, "resolve"), status).toEqual(["confirmed"]);
      expect(pendingInteractionStatusesAfter(status, "stale"), status).toEqual(["confirmed"]);
    }
  });

  it("never lets a confirmed row be claimed", () => {
    expect(canTransitionPendingInteraction("confirmed", "responding")).toBe(false);
    expect(
      isPendingInteractionResponseClaimable({
        status: "confirmed",
        responseRequestedAt: null,
        requestedAt: "2026-07-14T12:31:00.000Z",
      }),
    ).toBe(false);
    // A reused request id with a new lifecycle generation can reopen it.
    expect(canTransitionPendingInteraction("confirmed", "pending")).toBe(true);
  });
});

describe("request arrival generations", () => {
  it.each(["pending", "retryable"] as const)(
    "restarts an unanswered %s row on a same-generation replay",
    (status) => {
      expect(
        canApplyPendingInteractionRequest({
          status,
          existingGeneration: "gen-1",
          incomingGeneration: "gen-1",
        }),
      ).toBe(true);
    },
  );

  it.each(["responding", "confirmed", "uncertain"] as const)(
    "does not reset a %s row on a same-generation replay",
    (status) => {
      expect(
        canApplyPendingInteractionRequest({
          status,
          existingGeneration: "gen-1",
          incomingGeneration: "gen-1",
        }),
      ).toBe(false);
    },
  );

  it.each(["pending", "responding", "confirmed", "retryable", "uncertain"] as const)(
    "resets a %s row when a new generation reuses the request id",
    (status) => {
      expect(
        canApplyPendingInteractionRequest({
          status,
          existingGeneration: "gen-1",
          incomingGeneration: "gen-2",
        }),
      ).toBe(true);
    },
  );

  it("treats null and undefined generations as the same request instance", () => {
    expect(
      canApplyPendingInteractionRequest({
        status: "confirmed",
        existingGeneration: null,
        incomingGeneration: undefined,
      }),
    ).toBe(false);
    expect(
      canApplyPendingInteractionRequest({
        status: "pending",
        existingGeneration: undefined,
        incomingGeneration: null,
      }),
    ).toBe(true);
    // A first generation is not "new": there is no stored instance to replace.
    expect(
      canApplyPendingInteractionRequest({
        status: "confirmed",
        existingGeneration: "gen-1",
        incomingGeneration: null,
      }),
    ).toBe(true);
  });

  it("keeps the coarse request edge for every status", () => {
    for (const status of PENDING_INTERACTION_STATUSES) {
      expect(pendingInteractionStatusesAfter(status, "request")).toEqual(["pending"]);
    }
  });
});
