// FILE: pendingInteractions.ts
// Purpose: Shared policy for claiming responses and recognizing invalidated approval/user-input callbacks.
// Layer: Cross-package orchestration utility
// Exports: the interaction transition table and guard, stale-callback matcher, reclaim timing,
//          and the status partitions the app reads.
//
// A projected interaction row is an explicit machine. `requested` is the arrival event, not a
// stored status: a new request writes `pending`. ProjectionPipeline decides each move and also
// checks lifecycle generation and stale-callback evidence, which a pure status table cannot
// express; the table below is the set of edges it is allowed to produce.
//
//   request ─> pending ─claim─> responding ─response-failed─> retryable | uncertain | confirmed
//                 │                 │
//                 │                 └─resolve | stale─> confirmed
//                 ├─resolve | stale─> confirmed
//                 └─request (same generation)─> pending
//   retryable | uncertain | responding ─claim─> responding   (reclaim; responding only after the grace window)
//   any status ─request (new lifecycle generation)─> pending
//   any status ─resolve, or proven-stale callback─> confirmed
//
// Three status sets are read across the app, each with a distinct meaning. They are declared
// next to the table and the matrix test checks them against it:
//   awaiting response  pending | retryable              an open question; counted and shown
//   claimable          + uncertain, + stale responding  a response may (re)claim the row
//   unsettled          everything except confirmed      must be settled when its runtime dies

import type {
  OrchestrationPendingInteraction,
  OrchestrationThreadActivity,
} from "@synara/contracts";
import { isStalePendingRequestFailureDetail, pendingRequestInstanceKey } from "./threadSummary";

export const PENDING_INTERACTION_STATUSES = [
  "pending",
  "responding",
  "confirmed",
  "retryable",
  "uncertain",
] as const satisfies ReadonlyArray<OrchestrationPendingInteraction["status"]>;

export type PendingInteractionStatus = (typeof PENDING_INTERACTION_STATUSES)[number];

/** What happened to a request. `request` is the arrival event; it writes `pending`. */
export const PENDING_INTERACTION_EVENTS = [
  "request",
  "claim",
  "response-failed",
  "resolve",
  "stale",
] as const;

export type PendingInteractionEvent = (typeof PENDING_INTERACTION_EVENTS)[number];

interface PendingInteractionEdge {
  readonly from: PendingInteractionStatus;
  readonly event: PendingInteractionEvent;
  readonly to: PendingInteractionStatus;
}

/** How a request arrival relates to the instance already stored for that request id. */
export type PendingInteractionRequestGeneration = "same" | "new";

/**
 * Request edges, split by generation. A same-generation replay may only restart an
 * unanswered row; a new generation may start from any status because the id names a new
 * request instance.
 */
export const PENDING_INTERACTION_REQUEST_EDGES: ReadonlyArray<{
  readonly from: PendingInteractionStatus;
  readonly generation: PendingInteractionRequestGeneration;
  readonly to: "pending";
}> = [
  { from: "pending", generation: "same", to: "pending" },
  { from: "retryable", generation: "same", to: "pending" },
  ...PENDING_INTERACTION_STATUSES.map((from) => ({
    from,
    generation: "new" as const,
    to: "pending" as const,
  })),
];

/**
 * Every status move the projection may produce, as (from, event) -> to. A response failure
 * has three outcomes, and two events (`resolve`, `stale`) settle the same way from different
 * evidence, so the machine is an edge list rather than a function of (from, event).
 */
export const PENDING_INTERACTION_EDGES: ReadonlyArray<PendingInteractionEdge> = [
  // Request arrival; the precise generation rule is `canApplyPendingInteractionRequest`.
  // One (status, event) edge per status: the generation split is a guard, not a second row.
  ...Array.from(new Set(PENDING_INTERACTION_REQUEST_EDGES.map((edge) => edge.from))).map(
    (from) => ({ from, event: "request" as const, to: "pending" as const }),
  ),
  // Claiming an answer that is not in flight, or reclaiming one whose grace window expired.
  { from: "pending", event: "claim", to: "responding" },
  { from: "retryable", event: "claim", to: "responding" },
  { from: "uncertain", event: "claim", to: "responding" },
  { from: "responding", event: "claim", to: "responding" },
  // The provider rejected the answer, or never confirmed it.
  { from: "responding", event: "response-failed", to: "retryable" },
  { from: "responding", event: "response-failed", to: "uncertain" },
  { from: "responding", event: "response-failed", to: "confirmed" },
  // The provider settled the request, or a stale callback proved no answer was in flight.
  ...PENDING_INTERACTION_STATUSES.map((from) => ({
    from,
    event: "resolve" as const,
    to: "confirmed" as const,
  })),
  ...PENDING_INTERACTION_STATUSES.map((from) => ({
    from,
    event: "stale" as const,
    to: "confirmed" as const,
  })),
];

const PENDING_INTERACTION_STATUS_SET: ReadonlySet<string> = new Set(PENDING_INTERACTION_STATUSES);

/** True when the projection may move a row from `from` to `to`. */
export function canTransitionPendingInteraction(
  from: PendingInteractionStatus,
  to: PendingInteractionStatus,
): boolean {
  return PENDING_INTERACTION_EDGES.some((edge) => edge.from === from && edge.to === to);
}

/** The statuses a row can reach from `status` by `event`. */
export function pendingInteractionStatusesAfter(
  status: PendingInteractionStatus,
  event: PendingInteractionEvent,
): ReadonlyArray<PendingInteractionStatus> {
  return PENDING_INTERACTION_EDGES.filter(
    (edge) => edge.from === status && edge.event === event,
  ).map((edge) => edge.to);
}

/**
 * May a request arrival move the stored row? Same generation: only an unanswered row
 * (`pending` / `retryable`) restarts. New generation: the id names a new instance, so any
 * status resets. This is the rule the projector applies before writing `pending`.
 */
export function canApplyPendingInteractionRequest(input: {
  readonly status: PendingInteractionStatus;
  readonly existingGeneration: string | null | undefined;
  readonly incomingGeneration: string | null | undefined;
}): boolean {
  const sameGeneration = (input.existingGeneration ?? null) === (input.incomingGeneration ?? null);
  const requiredGeneration: PendingInteractionRequestGeneration = sameGeneration ? "same" : "new";
  return PENDING_INTERACTION_REQUEST_EDGES.some(
    (edge) => edge.from === input.status && edge.generation === requiredGeneration,
  );
}

/** Statuses that declare `event`, in declaration order; the partitions below must agree. */
export function pendingInteractionStatusesWithEvent(
  event: PendingInteractionEvent,
): ReadonlyArray<PendingInteractionStatus> {
  const seen = new Set<PendingInteractionStatus>();
  for (const edge of PENDING_INTERACTION_EDGES) {
    if (edge.event === event) seen.add(edge.from);
  }
  return PENDING_INTERACTION_STATUSES.filter((status) => seen.has(status));
}

/** An open question for the user; `responding`/`uncertain` have an answer in flight or delivered. */
export const PENDING_INTERACTION_AWAITING_STATUSES = [
  "pending",
  "retryable",
] as const satisfies ReadonlyArray<PendingInteractionStatus>;

/** A response may claim these; `responding` only once its grace window has expired. */
export const PENDING_INTERACTION_CLAIMABLE_STATUSES = [
  "pending",
  "retryable",
  "uncertain",
  "responding",
] as const satisfies ReadonlyArray<PendingInteractionStatus>;

export function isPendingInteractionStatus(value: string): value is PendingInteractionStatus {
  return PENDING_INTERACTION_STATUS_SET.has(value);
}

/** Index explicit callback invalidations without mixing runtime and orchestration sequences. */
export function createStalePendingInteractionMatcher(
  activities: ReadonlyArray<Pick<OrchestrationThreadActivity, "kind" | "payload" | "createdAt">>,
): (
  interaction: Pick<
    OrchestrationPendingInteraction,
    "interactionKind" | "requestId" | "createdAt"
  > & {
    readonly lifecycleGeneration?: string | null;
  },
) => boolean {
  const staleAtByInstance = new Map<string, string>();
  const keyOf = (kind: string, requestId: string, generation?: string | null) =>
    `${kind}\u0000${pendingRequestInstanceKey(requestId, generation ?? undefined)}`;
  for (const activity of activities) {
    const kind =
      activity.kind === "provider.approval.respond.failed"
        ? "approval"
        : activity.kind === "provider.user-input.respond.failed"
          ? "userInput"
          : null;
    if (kind === null || activity.payload === null || typeof activity.payload !== "object") {
      continue;
    }
    const payload = activity.payload as Record<string, unknown>;
    if (
      typeof payload.requestId !== "string" ||
      !isStalePendingRequestFailureDetail(
        typeof payload.detail === "string" ? payload.detail : undefined,
      )
    ) {
      continue;
    }
    const generation =
      typeof payload.lifecycleGeneration === "string" && payload.lifecycleGeneration.length > 0
        ? payload.lifecycleGeneration
        : undefined;
    const key = keyOf(kind, payload.requestId, generation);
    const previous = staleAtByInstance.get(key);
    if (previous === undefined || activity.createdAt > previous) {
      staleAtByInstance.set(key, activity.createdAt);
    }
  }
  return (interaction) => {
    if (
      interaction.lifecycleGeneration != null &&
      staleAtByInstance.has(
        keyOf(interaction.interactionKind, interaction.requestId, interaction.lifecycleGeneration),
      )
    ) {
      return true;
    }
    const legacyStaleAt = staleAtByInstance.get(
      keyOf(interaction.interactionKind, interaction.requestId),
    );
    // A legacy marker cannot identify a generation, so it only closes requests
    // that existed when the callback was invalidated, not later request-ID reuse.
    return legacyStaleAt !== undefined && legacyStaleAt >= interaction.createdAt;
  };
}

export const RESPONDING_INTERACTION_RECLAIM_GRACE_MS = 30_000;

export function respondingInteractionReclaimCutoff(requestedAt: string): string {
  const requestedAtMs = Date.parse(requestedAt);
  return Number.isNaN(requestedAtMs)
    ? requestedAt
    : new Date(requestedAtMs - RESPONDING_INTERACTION_RECLAIM_GRACE_MS).toISOString();
}

export function respondingInteractionReclaimAt(responseRequestedAt: string): string {
  const responseRequestedAtMs = Date.parse(responseRequestedAt);
  return Number.isNaN(responseRequestedAtMs)
    ? responseRequestedAt
    : new Date(responseRequestedAtMs + RESPONDING_INTERACTION_RECLAIM_GRACE_MS).toISOString();
}

/**
 * The row is an open question for the user: it counts toward pending approvals/inputs.
 * `responding` and `uncertain` rows have an answer in flight or possibly delivered.
 * Membership is declared next to the transition table; the matrix test keeps it from
 * drifting away from the claimable set.
 */
export function isPendingInteractionAwaitingResponse(
  status: OrchestrationPendingInteraction["status"] | null,
): boolean {
  return (
    status !== null &&
    (PENDING_INTERACTION_AWAITING_STATUSES as ReadonlyArray<string>).includes(status)
  );
}

export function isPendingInteractionResponseClaimable(input: {
  readonly status: OrchestrationPendingInteraction["status"];
  readonly responseRequestedAt: string | null;
  readonly requestedAt: string;
}): boolean {
  // Claimable is "the table has a claim edge from this status", minus the grace window that
  // only a responding row has to clear.
  if (!canTransitionPendingInteraction(input.status, "responding")) {
    return false;
  }
  if (input.status !== "responding") {
    return true;
  }
  return (
    input.responseRequestedAt === null ||
    input.responseRequestedAt <= respondingInteractionReclaimCutoff(input.requestedAt)
  );
}
