// FILE: threadSettlement.ts
// Purpose: A thread's inbox settlement (Done) and snooze as one explicit machine. Today
//          `settledAt`, `snoozedUntil` and `snoozeReminderAt` are three independent
//          nullable columns, and the metadata patch writes them as loose spreads, so a
//          reminder quietly un-settles a Done thread as a side effect.
// Layer: Shared orchestration utility (server decider + web sidebar reminder)
// Exports: the state list, the event edge table and guards, the derivation, and the
//          metadata patch the decider writes.
//
// STATES (unsettled | settled | snoozed | reminded)
//
//   unsettled ──settle──> settled ──snooze──> snoozed ──reminder-due──> reminded
//       ^  │                 │ ^                  │  ^ │                    │  │
//       │  └──unsettle───────┘ └──cancel-snooze───┘  │ └──snooze───────────┘  │ (reschedule)
//       │                    settle/unsettle ────────┘                        │
//       └──────────────────cancel-snooze───────────┘ / dismiss-reminder      │
//                                                  └──────settle <───────────┘
//
//   unsettled  the thread is in the inbox and never marked done
//   settled    Done: `settledAt` is set
//   snoozed    hidden until `snoozedUntil`; a Done thread may also be snoozed
//   reminded   the snooze elapsed: `snoozeReminderAt` is set and the thread is back in the
//              inbox, which is the only reason a reminder clears `settledAt`
//
// REMINDER CONTRACT
//   A reminder of a Done thread restores it to the inbox (the recorded product behavior,
//   `decider.snooze.test`: "expires the matching due deadline and restores a Done thread").
//   The important part here is that this is the explicit `snoozed -> reminded` edge and
//   nothing else: the settlement column is never cleared as an incidental spread, and a
//   thread that was not settled keeps its reminder without touching settlement at all.

export const THREAD_SETTLEMENT_STATES = ["unsettled", "settled", "snoozed", "reminded"] as const;

export type ThreadSettlementState = (typeof THREAD_SETTLEMENT_STATES)[number];

export const THREAD_SETTLEMENT_EVENTS = [
  "settle",
  "unsettle",
  "snooze",
  "cancel-snooze",
  "reminder-due",
  "dismiss-reminder",
] as const;

export type ThreadSettlementEvent = (typeof THREAD_SETTLEMENT_EVENTS)[number];

interface ThreadSettlementEdge {
  readonly from: ThreadSettlementState;
  readonly event: ThreadSettlementEvent;
  readonly to: ThreadSettlementState;
}

export const THREAD_SETTLEMENT_EDGES: ReadonlyArray<ThreadSettlementEdge> = [
  { from: "unsettled", event: "settle", to: "settled" },
  { from: "settled", event: "settle", to: "settled" },
  { from: "settled", event: "unsettle", to: "unsettled" },
  { from: "reminded", event: "unsettle", to: "unsettled" },
  // Marking a reminded thread Done is a real move: the reminder is showing, so the same
  // click also dismisses it (`threadSettlementMetadataPatch` clears the reminder instant).
  { from: "reminded", event: "settle", to: "settled" },
  // A second client can still show the unsnoozed row and send Done (or its undo) while the
  // thread is snoozed. Both writes are real, and neither may drop the snooze deadline.
  { from: "snoozed", event: "settle", to: "settled" },
  { from: "snoozed", event: "unsettle", to: "unsettled" },
  // Snoozing and rescheduling work from any state, including a Done thread.
  ...(["unsettled", "settled", "snoozed", "reminded"] as const).map((from) => ({
    from,
    event: "snooze" as const,
    to: "snoozed" as const,
  })),
  // Clearing the snooze fields is legal from any state (a client may send an explicit null
  // while a reminder is showing); whether it also restores Done comes from `settledAt`,
  // which is why that field survives a snooze.
  ...(["unsettled", "settled", "snoozed", "reminded"] as const).flatMap((from) => [
    { from, event: "cancel-snooze" as const, to: "unsettled" as const },
    { from, event: "cancel-snooze" as const, to: "settled" as const },
  ]),
  { from: "reminded", event: "dismiss-reminder", to: "unsettled" },
  { from: "reminded", event: "dismiss-reminder", to: "settled" },
  { from: "snoozed", event: "reminder-due", to: "reminded" },
];

export function threadSettlementStatesAfter(
  from: ThreadSettlementState,
  event: ThreadSettlementEvent,
): ReadonlyArray<ThreadSettlementState> {
  return THREAD_SETTLEMENT_EDGES.filter((edge) => edge.from === from && edge.event === event).map(
    (edge) => edge.to,
  );
}

export function canApplyThreadSettlementEvent(
  from: ThreadSettlementState,
  event: ThreadSettlementEvent,
): boolean {
  return threadSettlementStatesAfter(from, event).length > 0;
}

export function canTransitionThreadSettlement(
  from: ThreadSettlementState,
  to: ThreadSettlementState,
): boolean {
  return THREAD_SETTLEMENT_EDGES.some((edge) => edge.from === from && edge.to === to);
}

/** The persisted state, read from the three columns in precedence order. */
export function resolveThreadSettlementState(thread: {
  readonly settledAt?: string | null | undefined;
  readonly snoozedUntil?: string | null | undefined;
  readonly snoozeReminderAt?: string | null | undefined;
}): ThreadSettlementState {
  if (thread.snoozedUntil != null) return "snoozed";
  if (thread.snoozeReminderAt != null) return "reminded";
  if (thread.settledAt != null) return "settled";
  return "unsettled";
}

/** The thread is Done from the inbox's point of view (snoozed or not). */
export function isThreadSettled(state: ThreadSettlementState): boolean {
  return state === "settled" || state === "snoozed";
}

export interface ThreadSettlementMetadataPatch {
  readonly settledAt?: string | null;
  readonly snoozedUntil?: string | null;
  readonly snoozeReminderAt?: string | null;
}

/**
 * The metadata fields one settlement event writes. `at` is the event instant; `snoozedUntil`
 * is required for `snooze`. The caller applies events in order (settle, then snooze, then an
 * expiry) exactly like the object spread this replaces.
 */
export function threadSettlementMetadataPatch(input: {
  readonly state: ThreadSettlementState;
  readonly event: ThreadSettlementEvent;
  readonly at: string;
  readonly snoozedUntil?: string | null | undefined;
}): ThreadSettlementMetadataPatch {
  if (!canApplyThreadSettlementEvent(input.state, input.event)) return {};
  switch (input.event) {
    case "settle":
      // A reminded thread is back in the inbox with its reminder showing: Done dismisses
      // that reminder too, otherwise the column precedence keeps reporting `reminded`.
      return input.state === "reminded"
        ? { settledAt: input.at, snoozeReminderAt: null }
        : { settledAt: input.at };
    case "unsettle":
      return { settledAt: null };
    case "snooze":
      // Snoozing never changes Done; a Done thread stays Done while it is hidden.
      return { snoozedUntil: input.snoozedUntil ?? null, snoozeReminderAt: null };
    case "cancel-snooze":
      return { snoozedUntil: null, snoozeReminderAt: null };
    case "reminder-due":
      // The declared edge that restores a Done thread: a reminder is not a silent clear.
      return { snoozedUntil: null, snoozeReminderAt: input.at, settledAt: null };
    case "dismiss-reminder":
      return { snoozeReminderAt: null };
  }
}

/** The state after an event, so sequential patches read the machine, not stale fields. */
export function threadSettlementStateAfter(
  state: ThreadSettlementState,
  event: ThreadSettlementEvent,
  evidence: { readonly settledAt?: string | null | undefined } = {},
): ThreadSettlementState {
  if (event === "cancel-snooze" || event === "dismiss-reminder") {
    return evidence.settledAt != null ? "settled" : "unsettled";
  }
  return threadSettlementStatesAfter(state, event)[0] ?? state;
}
