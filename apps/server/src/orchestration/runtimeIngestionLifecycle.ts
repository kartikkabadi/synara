// FILE: runtimeIngestionLifecycle.ts
// Purpose: The three implicit state machines inside provider runtime ingestion, made
//          explicit: the assistant text segment, the request/ turn delivery-mode match, and
//          the native child slot budget. Ingestion used to carry the same facts as loose
//          booleans (`hasText` + `splitPending`, two FIFO maps + a debt counter, `initialized`
//          + a size check) with the legal moves only in the reader's head.
// Layer: Server orchestration (runtime event ingestion)
// Exports: state lists, transition tables and guards for all three machines.
//
// SEGMENT (empty | open | boundary) — one assistant message being streamed.
//   empty    no text committed yet; the next delta must start a segment
//   open     text has streamed since the last row-making event
//   boundary a row-making event (message, tool, plan, activity) arrived after the text, so
//            the next delta belongs to a new segment at the new timestamp
//
//   empty --delta--> open          open --delta--> open       boundary --delta--> open
//   empty --row--> empty           open --row--> boundary     boundary --row--> boundary
//
//   A retried journal row reuses its first decision, so this table is only consulted for
//   a new sequence; `startsNewAssistantSegment` is the single "may a delta open a segment"
//   answer.
//
// DELIVERY MATCH (matched | awaiting-turn | awaiting-request | settled-unmatched) — one
// assistant delivery-mode correlation (a request mode and a provider turn id that can
// arrive in either order).
//   awaiting-turn      a request arrived, its turn has not
//   awaiting-request   a turn started, its request has not
//   matched            both sides seen; the turn's mode is bound
//   settled-unmatched  the unmatched turn ended, leaving one debt slot so a later,
//                      unrelated request is consumed instead of claiming the dead turn
//
//   awaiting-turn --turn-start--> matched        awaiting-turn --request--> awaiting-turn
//   awaiting-request --request--> matched        awaiting-request --turn-settle--> settled-unmatched
//   settled-unmatched --request--> settled-unmatched (debt consumed, slot gone)
//   matched --any--> matched (idempotent re-observation)
//
// CHILD SLOT (uninitialized | open | full) — the per-parent-turn native child budget.
//   uninitialized  the budget has not been hydrated from the projection yet
//   open           fewer children than the cap; a claim is admitted
//   full           the cap is reached; a claim is refused and the notice fires once
//
//   uninitialized --hydrate--> open | full      open --claim--> open | full
//   full --claim--> full                        (an already-admitted child re-claims freely)

export const ASSISTANT_SEGMENT_STATES = ["empty", "open", "boundary"] as const;
export type AssistantSegmentState = (typeof ASSISTANT_SEGMENT_STATES)[number];

export const ASSISTANT_SEGMENT_EVENTS = ["delta", "row-making"] as const;
export type AssistantSegmentEvent = (typeof ASSISTANT_SEGMENT_EVENTS)[number];

export const ASSISTANT_SEGMENT_TRANSITIONS = {
  empty: { delta: "open", "row-making": "empty" },
  open: { delta: "open", "row-making": "boundary" },
  boundary: { delta: "open", "row-making": "boundary" },
} as const satisfies Record<
  AssistantSegmentState,
  Record<AssistantSegmentEvent, AssistantSegmentState>
>;

export function nextAssistantSegmentState(
  from: AssistantSegmentState,
  event: AssistantSegmentEvent,
): AssistantSegmentState {
  return ASSISTANT_SEGMENT_TRANSITIONS[from][event];
}

/** A delta on empty or boundary text opens a new segment; open text keeps streaming. */
export function startsNewAssistantSegment(from: AssistantSegmentState): boolean {
  return from !== "open";
}

/** The two booleans ingestion used to carry, read as one state. */
export function assistantSegmentStateFrom(evidence: {
  readonly hasText: boolean;
  readonly splitPending: boolean;
}): AssistantSegmentState {
  if (!evidence.hasText) return "empty";
  return evidence.splitPending ? "boundary" : "open";
}

export const DELIVERY_MATCH_STATES = [
  "matched",
  "awaiting-turn",
  "awaiting-request",
  "settled-unmatched",
] as const;
export type DeliveryMatchState = (typeof DELIVERY_MATCH_STATES)[number];

export const DELIVERY_MATCH_EVENTS = ["request", "turn-start", "turn-settle"] as const;
export type DeliveryMatchEvent = (typeof DELIVERY_MATCH_EVENTS)[number];

/** Edges as (from, event) -> to; `settled-unmatched` self-loops while its debt is consumed. */
export const DELIVERY_MATCH_EDGES: ReadonlyArray<{
  readonly from: DeliveryMatchState;
  readonly event: DeliveryMatchEvent;
  readonly to: DeliveryMatchState;
}> = [
  { from: "awaiting-turn", event: "request", to: "awaiting-turn" },
  { from: "awaiting-turn", event: "turn-start", to: "matched" },
  { from: "awaiting-request", event: "request", to: "matched" },
  { from: "awaiting-request", event: "turn-start", to: "awaiting-request" },
  { from: "awaiting-request", event: "turn-settle", to: "settled-unmatched" },
  { from: "matched", event: "request", to: "matched" },
  { from: "matched", event: "turn-start", to: "matched" },
  { from: "matched", event: "turn-settle", to: "matched" },
  { from: "settled-unmatched", event: "request", to: "settled-unmatched" },
  { from: "settled-unmatched", event: "turn-start", to: "awaiting-request" },
  { from: "settled-unmatched", event: "turn-settle", to: "settled-unmatched" },
];

const DELIVERY_MATCH_STATE_SET: ReadonlySet<string> = new Set(DELIVERY_MATCH_STATES);

export function isDeliveryMatchState(value: string): value is DeliveryMatchState {
  return DELIVERY_MATCH_STATE_SET.has(value);
}

export function canTransitionDeliveryMatch(
  from: DeliveryMatchState,
  to: DeliveryMatchState,
): boolean {
  return DELIVERY_MATCH_EDGES.some((edge) => edge.from === from && edge.to === to);
}

export function deliveryMatchStatesAfter(
  from: DeliveryMatchState,
  event: DeliveryMatchEvent,
): ReadonlyArray<DeliveryMatchState> {
  return DELIVERY_MATCH_EDGES.filter((edge) => edge.from === from && edge.event === event).map(
    (edge) => edge.to,
  );
}

/** The single next state for a (from, event) pair; the first edge is the only one. */
export function nextDeliveryMatchState(
  from: DeliveryMatchState,
  event: DeliveryMatchEvent,
): DeliveryMatchState {
  const next = deliveryMatchStatesAfter(from, event)[0];
  if (next === undefined) {
    throw new Error(`delivery match has no edge from ${from} on ${event}`);
  }
  return next;
}

export const CHILD_SLOT_STATES = ["uninitialized", "open", "full"] as const;
export type ChildSlotState = (typeof CHILD_SLOT_STATES)[number];

export const CHILD_SLOT_TRANSITIONS = {
  uninitialized: ["uninitialized", "open", "full"],
  open: ["open", "full"],
  full: ["full"],
} as const satisfies Record<ChildSlotState, ReadonlyArray<ChildSlotState>>;

export function canTransitionChildSlot(from: ChildSlotState, to: ChildSlotState): boolean {
  return (CHILD_SLOT_TRANSITIONS[from] as ReadonlyArray<ChildSlotState>).includes(to);
}

/** Hydrate or re-read the budget: a stale "open" cannot survive a full child set. */
export function childSlotState(input: {
  readonly initialized: boolean;
  readonly size: number;
  readonly limit: number;
}): ChildSlotState {
  if (!input.initialized) return "uninitialized";
  return input.size >= input.limit ? "full" : "open";
}

/** A claim is admitted from any state that is not full; "full" refuses it. */
export function canClaimChildSlot(state: ChildSlotState): boolean {
  return state !== "full";
}

/** The budget after admitting one child. A full slot stays full. */
export function childSlotStateAfterClaim(input: {
  readonly state: ChildSlotState;
  readonly nextSize: number;
  readonly limit: number;
}): ChildSlotState {
  if (input.state === "full") return "full";
  return input.nextSize >= input.limit ? "full" : "open";
}
