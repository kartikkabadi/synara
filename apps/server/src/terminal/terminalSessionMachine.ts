// FILE: terminalSessionMachine.ts
// Purpose: Single declaration of the server-side terminal session machine.
// Layer: Terminal infrastructure (TerminalManager).
// Exports: the transition table, the guard and the transition applier.
// Depends on: the published `TerminalSessionStatus` contract.
//
// One PTY session answers whether it has a live process:
//
//   starting ──> running ──> exited
//      │  ↑         │          │
//      │  └─────────┘          │
//      ├──> error ─────────────┤
//      └──> exited <───────────┘
//
// `starting` is re-entered by a restart (a stop, then a fresh spawn), which is
// also how `exited` and `error` recover. `exited` is idempotent: a close after
// the process already ended must be a no-op, not an illegal edge. `running`
// may fall to `error` when setup fails after the PTY spawned (listener
// registration or a synchronous start request) and the manager tears the
// process down instead of leaving a half-started session.

import type { TerminalSessionStatus } from "@synara/contracts";

/** Every legal edge between session statuses. */
export const TERMINAL_SESSION_TRANSITIONS = {
  starting: ["starting", "running", "error", "exited"],
  running: ["starting", "error", "exited"],
  exited: ["starting", "exited"],
  error: ["starting", "error", "exited"],
} as const satisfies Record<TerminalSessionStatus, ReadonlyArray<TerminalSessionStatus>>;

const SESSION_STATUS_SET: ReadonlySet<string> = new Set(Object.keys(TERMINAL_SESSION_TRANSITIONS));

export function isTerminalSessionStatus(value: unknown): value is TerminalSessionStatus {
  return typeof value === "string" && SESSION_STATUS_SET.has(value);
}

export function canTransitionTerminalSession(
  from: TerminalSessionStatus,
  to: TerminalSessionStatus,
): boolean {
  return (TERMINAL_SESSION_TRANSITIONS[from] as ReadonlyArray<TerminalSessionStatus>).includes(to);
}

export function assertTerminalSessionTransition(
  from: TerminalSessionStatus,
  to: TerminalSessionStatus,
): void {
  if (canTransitionTerminalSession(from, to)) return;
  throw new Error(`Illegal terminal session transition: ${from} -> ${to}`);
}

/**
 * Apply one hand-written edge to a session record. `undefined` while the
 * session has no process is not a phase change; the status is authoritative.
 */
export function transitionTerminalSession(
  session: { status: TerminalSessionStatus },
  to: TerminalSessionStatus,
): void {
  assertTerminalSessionTransition(session.status, to);
  session.status = to;
}
