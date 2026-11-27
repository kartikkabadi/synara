// FILE: threadGoalPursuit.ts
// Purpose: A thread's persistent goal as one explicit pursuit machine. The state used to
//          be implied by three signals at once: a non-empty `goal` string, a nullable
//          `goalStartedAt` and a nullable `goalPausedAt`, with "achieved" existing only as
//          a cleared goal plus an appended achievement record.
// Layer: Shared orchestration utility (server decider + provider prompt policy)
// Exports: the state list, the transition table and guards, the derivation, and the
//          active/paused readings.
//
// STATES (none | active | paused | achieved)
//
//   none ──set──> active ──pause──> paused ──resume──> active
//     ^              │  ^               │
//     │              │  └──edit─────────┘   (an edit keeps the clock and the pause)
//     │              │
//     ├──clear────────┤
//     ├──achieve──────┴──> achieved ──set──> active
//     └──set (new goal)──> active
//
//   none      no goal; also the stored state after an achievement cleared it
//   active    the pursuit clock runs from `goalStartedAt`
//   paused    the clock is frozen at `goalPausedAt`; resumes rebase `goalStartedAt`
//   achieved  the achievement event has landed for this goal: the objective is cleared and
//             an achievement record (elapsed ms, turn id) is appended
//
// `achieved` is a lifecycle state, not a stored one: an achieved goal is stored as `none`
// with an achievement record, which is why the transition table (not a field read) owns it.

export const THREAD_GOAL_PURSUIT_STATES = ["none", "active", "paused", "achieved"] as const;
export type ThreadGoalPursuitState = (typeof THREAD_GOAL_PURSUIT_STATES)[number];

export const THREAD_GOAL_PURSUIT_EVENTS = [
  "set",
  "edit",
  "pause",
  "resume",
  "clear",
  "achieve",
] as const;
export type ThreadGoalPursuitEvent = (typeof THREAD_GOAL_PURSUIT_EVENTS)[number];

const THREAD_GOAL_PURSUIT_EDGES: ReadonlyArray<{
  readonly from: ThreadGoalPursuitState;
  readonly event: ThreadGoalPursuitEvent;
  readonly to: ThreadGoalPursuitState;
}> = [
  { from: "none", event: "set", to: "active" },
  { from: "none", event: "clear", to: "none" },
  { from: "active", event: "set", to: "active" },
  { from: "active", event: "edit", to: "active" },
  { from: "active", event: "pause", to: "paused" },
  { from: "active", event: "clear", to: "none" },
  { from: "active", event: "achieve", to: "achieved" },
  { from: "paused", event: "edit", to: "paused" },
  { from: "paused", event: "resume", to: "active" },
  { from: "paused", event: "pause", to: "paused" },
  { from: "paused", event: "clear", to: "none" },
  { from: "paused", event: "achieve", to: "achieved" },
  // A new goal starts a new pursuit; the old achievement stays in history.
  { from: "achieved", event: "set", to: "active" },
  { from: "achieved", event: "clear", to: "none" },
  { from: "achieved", event: "achieve", to: "achieved" },
];

export function threadGoalPursuitStatesAfter(
  from: ThreadGoalPursuitState,
  event: ThreadGoalPursuitEvent,
): ReadonlyArray<ThreadGoalPursuitState> {
  return THREAD_GOAL_PURSUIT_EDGES.filter((edge) => edge.from === from && edge.event === event).map(
    (edge) => edge.to,
  );
}

export function canTransitionThreadGoalPursuit(
  from: ThreadGoalPursuitState,
  to: ThreadGoalPursuitState,
): boolean {
  return THREAD_GOAL_PURSUIT_EDGES.some((edge) => edge.from === from && edge.to === to);
}

export function canApplyThreadGoalPursuitEvent(
  from: ThreadGoalPursuitState,
  event: ThreadGoalPursuitEvent,
): boolean {
  return threadGoalPursuitStatesAfter(from, event).length > 0;
}

/** The stored pursuit state: the two timestamps stop carrying the meaning. */
export function resolveThreadGoalPursuitState(thread: {
  readonly goal?: string | null | undefined;
  readonly goalPausedAt?: string | null | undefined;
}): ThreadGoalPursuitState {
  if ((thread.goal ?? "").trim().length === 0) return "none";
  return thread.goalPausedAt != null ? "paused" : "active";
}

/** The goal is being pursued: set, not paused, not cleared. */
export function isThreadGoalActive(state: ThreadGoalPursuitState): boolean {
  return state === "active";
}

export function isThreadGoalPaused(state: ThreadGoalPursuitState): boolean {
  return state === "paused";
}

/** The goal exists at all, paused or not. */
export function hasThreadGoal(state: ThreadGoalPursuitState): boolean {
  return state === "active" || state === "paused";
}
