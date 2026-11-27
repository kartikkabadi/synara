import type {
  HubWorkRecord,
  OrchestrationThreadShell,
  ProjectManagedWorker,
} from "@synara/contracts";
import {
  canSessionAnswerPendingRequests,
} from "@synara/shared/groupThreadState";
import {
  type ThreadBusyState,
  isThreadAwaitingUser,
  isThreadBusyState,
  resolveThreadBusyState,
} from "@synara/shared/threadBusy";
import type { ProjectionThreadMessage } from "../persistence/Services/ProjectionThreadMessages";

export interface HubWorkLifecycleInput {
  readonly record: HubWorkRecord;
  readonly shell: OrchestrationThreadShell | null;
  readonly worker: ProjectManagedWorker | null;
  readonly hasPendingTurn: boolean;
  readonly admissionMessage: Pick<ProjectionThreadMessage, "startsNewTurn" | "turnId"> | null;
}

function shellBusyState(
  shell: OrchestrationThreadShell,
  awaitingUserActionable: boolean,
): ThreadBusyState {
  return resolveThreadBusyState({
    sessionStatus: shell.session?.status ?? null,
    activeTurnId: shell.session?.activeTurnId ?? null,
    latestTurnState: shell.latestTurn?.state ?? null,
    hasPendingApprovals: awaitingUserActionable && shell.hasPendingApprovals === true,
    hasPendingUserInput: awaitingUserActionable && shell.hasPendingUserInput === true,
  });
}

function hasLiveWork(busyState: ThreadBusyState): boolean {
  return busyState === "live" || busyState === "pending";
}

function admissionHasSettled(input: HubWorkLifecycleInput): boolean {
  const { record, shell, admissionMessage } = input;
  if (!record.admittedAt || !shell) return false;
  const terminalSession =
    shell.session &&
    ["error", "stopped", "interrupted"].includes(shell.session.status) &&
    shell.session.updatedAt >= record.admittedAt;
  const steeredTurn =
    admissionMessage?.startsNewTurn === false &&
    shell.latestTurn?.completedAt &&
    shell.latestTurn.completedAt >= record.admittedAt &&
    (admissionMessage.turnId === null || admissionMessage.turnId === shell.latestTurn.turnId);
  return Boolean(terminalSession || steeredTurn);
}

export function resolveHubWorkLifecycle(
  input: HubWorkLifecycleInput,
): Partial<HubWorkRecord> | null {
  const { record, shell, worker, hasPendingTurn } = input;
  // A pending request only makes a question actionable while its session can still
  // receive the answer; that gate stays here, the state comes from the busy machine.
  const awaitingUserActionable =
    shell != null &&
    (shell.hasPendingApprovals === true || shell.hasPendingUserInput === true) &&
    canSessionAnswerPendingRequests(shell.session);
  const busyState: ThreadBusyState = shell
    ? shellBusyState(shell, awaitingUserActionable)
    : "idle";
  const waiting = shell != null && isThreadAwaitingUser(busyState);
  const busy =
    shell != null &&
    shell.archivedAt === null &&
    (hasPendingTurn || isThreadBusyState(busyState));
  // Cancelling the delegated task does not prevent a person from reopening its thread.
  if (record.state === "cancelled") return { state: "cancelled", slotHeld: Boolean(busy) };
  if (!shell) return { state: "failed", slotHeld: false };
  if (shell.archivedAt !== null) return { state: "cancelled", slotHeld: false };
  if (hasPendingTurn) return { state: "working", slotHeld: true };
  if (waiting) return { state: "waiting", slotHeld: true };
  if (hasLiveWork(busyState))
    return { state: worker?.needsYou ? "waiting" : "working", slotHeld: true };
  if (
    record.slotHeld &&
    record.admittedAt &&
    (!shell.latestTurn || shell.latestTurn.requestedAt < record.admittedAt) &&
    !admissionHasSettled(input)
  )
    return null;
  const update: Partial<HubWorkRecord> = {
    slotHeld: false,
    admittedAt: null,
    admissionCommandId: null,
    admissionMessageId: null,
    admissionPreviousState: null,
    admissionPreviousSlotHeld: false,
  };
  if (worker?.needsYou) return { ...update, state: "waiting" };
  if (shell.session?.status === "error" || shell.latestTurn?.state === "error")
    return { ...update, state: "failed" };
  if (
    shell.latestTurn?.state === "completed" &&
    worker?.resultAt &&
    worker.resultAt >= shell.latestTurn.requestedAt
  )
    return {
      ...update,
      state: "completed",
      resultSummary: worker.resultSummary?.slice(0, 4_000) ?? null,
    };
  return { ...update, state: "idle" };
}
