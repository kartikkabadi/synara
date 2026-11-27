// FILE: terminalRuntimeMachine.ts
// Purpose: Single declaration of the web terminal runtime status machine.
// Layer: Terminal runtime infrastructure (terminalRuntime.ts).
// Exports: the transition table, the guard and helpers.
// Depends on: `TerminalRuntimeStatus` from terminalRuntimeTypes.
//
// One xterm runtime answers what the pane can do right now:
//
//   connecting ──> replaying ──> ready
//        │  ↑          │          │
//        │  └──────────┴──────────┘   (transport drop reconnects)
//        ├──> exited <───────────────┘
//        └──> error
//
// Every non-exited status may fall to `exited` or `error`, because the server
// owns the process and can report either at any time. `ready` is reachable
// from `exited` and `error` because a `started`/`restarted` event revives the
// pane. Re-entering the current status is not an edge: the runtime's single
// status setter returns early, so the guard only ever sees real changes.

import type { TerminalRuntimeStatus } from "./terminalRuntimeTypes";

/** Every legal edge between runtime statuses. Self edges are no-ops by design. */
export const TERMINAL_RUNTIME_TRANSITIONS = {
  connecting: ["replaying", "ready", "exited", "error"],
  replaying: ["ready", "connecting", "exited", "error"],
  ready: ["replaying", "connecting", "exited", "error"],
  exited: ["connecting", "replaying", "ready", "error"],
  error: ["connecting", "replaying", "ready", "exited"],
} as const satisfies Record<TerminalRuntimeStatus, ReadonlyArray<TerminalRuntimeStatus>>;

const RUNTIME_STATUS_SET: ReadonlySet<string> = new Set(Object.keys(TERMINAL_RUNTIME_TRANSITIONS));

export function isTerminalRuntimeStatus(value: unknown): value is TerminalRuntimeStatus {
  return typeof value === "string" && RUNTIME_STATUS_SET.has(value);
}

export function canTransitionTerminalRuntime(
  from: TerminalRuntimeStatus,
  to: TerminalRuntimeStatus,
): boolean {
  return (TERMINAL_RUNTIME_TRANSITIONS[from] as ReadonlyArray<TerminalRuntimeStatus>).includes(to);
}

export function assertTerminalRuntimeTransition(
  from: TerminalRuntimeStatus,
  to: TerminalRuntimeStatus,
): void {
  if (canTransitionTerminalRuntime(from, to)) return;
  throw new Error(`Illegal terminal runtime transition: ${from} -> ${to}`);
}

/** A status change is only a transition when it differs from the current one. */
export function terminalRuntimeTransitionIsNoop(
  from: TerminalRuntimeStatus,
  to: TerminalRuntimeStatus,
): boolean {
  return from === to;
}

/** The pane is showing live output or actively settling a reconnect. */
export function terminalRuntimeIsBusy(status: TerminalRuntimeStatus): boolean {
  return status === "connecting" || status === "replaying";
}
