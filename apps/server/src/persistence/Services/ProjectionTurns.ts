/**
 * ProjectionTurnRepository - Projection repository interface for unified turn state.
 *
 * Owns persistence operations for pending starts, running/completed turn lifecycle,
 * and checkpoint metadata in a single projection table.
 *
 * @module ProjectionTurnRepository
 */
import {
  CheckpointRef,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  OrchestrationProposedPlanId,
  OrchestrationCheckpointFile,
  OrchestrationCheckpointStatus,
  ThreadId,
  TurnId,
} from "@synara/contracts";
import { Option, Schema, ServiceMap } from "effect";
import type { Effect } from "effect";

import type { ProjectionRepositoryError } from "../Errors.ts";

export const ProjectionTurnState = Schema.Literals([
  "pending",
  "running",
  "interrupted",
  "completed",
  "error",
]);
export type ProjectionTurnState = typeof ProjectionTurnState.Type;

export const ProjectionTurn = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.NullOr(TurnId),
  pendingMessageId: Schema.NullOr(MessageId),
  sourceProposedPlanThreadId: Schema.NullOr(ThreadId),
  sourceProposedPlanId: Schema.NullOr(OrchestrationProposedPlanId),
  assistantMessageId: Schema.NullOr(MessageId),
  state: ProjectionTurnState,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  /** True when the turn began before its workspace was initialized as a Git repository. */
  startedWithoutGitWorkspace: Schema.optional(Schema.Boolean).pipe(
    Schema.withDecodingDefault(() => false),
  ),
  checkpointTurnCount: Schema.NullOr(NonNegativeInt),
  checkpointRef: Schema.NullOr(CheckpointRef),
  checkpointStatus: Schema.NullOr(OrchestrationCheckpointStatus),
  checkpointFiles: Schema.Array(OrchestrationCheckpointFile),
});
export type ProjectionTurn = typeof ProjectionTurn.Type;

/**
 * Explicit phase of a projection turn row. A row starts as a `pending-start`
 * placeholder before the provider issues a turn id, then becomes one of the four
 * concrete turn phases. Storage still keys the placeholder by a NULL `turn_id`;
 * the phase is the state a reader must branch on, so a `NULL` check cannot leak
 * into a lifecycle decision.
 */
export const ProjectionTurnPhase = Schema.Literals([
  "pending-start",
  "running",
  "interrupted",
  "completed",
  "error",
]);
export type ProjectionTurnPhase = typeof ProjectionTurnPhase.Type;

export const PROJECTION_TURN_PHASE_BY_STATE = {
  pending: "pending-start",
  running: "running",
  interrupted: "interrupted",
  completed: "completed",
  error: "error",
} as const satisfies Record<ProjectionTurnState, ProjectionTurnPhase>;

/** The stored state for a phase; `pending-start` is the placeholder state `pending`. */
export const PROJECTION_TURN_STATE_BY_PHASE = {
  "pending-start": "pending",
  running: "running",
  interrupted: "interrupted",
  completed: "completed",
  error: "error",
} as const satisfies Record<ProjectionTurnPhase, ProjectionTurnState>;

/**
 * Every phase a row may move to from the keyed phase. Self edges are idempotent
 * re-projections. The placeholder can be replaced by a started turn; a started
 * turn can be reopened by live reconciliation only from `interrupted`.
 */
export const PROJECTION_TURN_PHASE_TRANSITIONS = {
  "pending-start": ["pending-start", "running", "interrupted", "completed", "error"],
  running: ["running", "interrupted", "completed", "error"],
  interrupted: ["interrupted", "running", "completed", "error"],
  completed: ["completed"],
  error: ["error"],
} as const satisfies Record<ProjectionTurnPhase, ReadonlyArray<ProjectionTurnPhase>>;

export type ProjectionTurnRowViolation =
  | "pending-state-with-turn-id"
  | "started-state-without-turn-id";

/** The row's phase violates the identity invariant; `null` when it is legal. */
export function projectionTurnRowViolation(
  row: Pick<ProjectionTurn, "turnId" | "state">,
): ProjectionTurnRowViolation | null {
  if (row.turnId === null) {
    return row.state === "pending" ? null : "started-state-without-turn-id";
  }
  return row.state === "pending" ? "pending-state-with-turn-id" : null;
}

/** The phase a row carries. Throws when the row is not a legal phase. */
export function projectionTurnPhaseOf(
  row: Pick<ProjectionTurn, "turnId" | "state">,
): ProjectionTurnPhase {
  const violation = projectionTurnRowViolation(row);
  if (violation !== null) {
    throw new Error(`projection turn row is not a legal phase: ${violation}`);
  }
  return row.turnId === null ? "pending-start" : PROJECTION_TURN_PHASE_BY_STATE[row.state];
}

export interface PendingProjectionTurnStartRow {
  readonly kind: "pending-start";
  readonly row: ProjectionTurn;
}

export interface StartedProjectionTurnRow {
  readonly kind: "started";
  readonly row: ProjectionTurn & { readonly turnId: TurnId };
}

export type ClassifiedProjectionTurn = PendingProjectionTurnStartRow | StartedProjectionTurnRow;

/** Split a row into the two identities instead of testing `turnId` at each call site. */
export function classifyProjectionTurn(row: ProjectionTurn): ClassifiedProjectionTurn {
  return row.turnId === null
    ? { kind: "pending-start", row }
    : { kind: "started", row: row as ProjectionTurn & { readonly turnId: TurnId } };
}

/** A row that carries a provider turn id; the placeholder answers `false`. */
export function isStartedProjectionTurn(
  row: Pick<ProjectionTurn, "turnId">,
): row is ProjectionTurn & { readonly turnId: TurnId } {
  return row.turnId !== null;
}

export function canTransitionProjectionTurn(
  from: ProjectionTurnPhase,
  to: ProjectionTurnPhase,
): boolean {
  return (PROJECTION_TURN_PHASE_TRANSITIONS[from] as ReadonlyArray<ProjectionTurnPhase>).includes(
    to,
  );
}

/** The row is closed: no phase it can move to would reopen it. */
export function isTerminalProjectionTurnPhase(phase: ProjectionTurnPhase): boolean {
  return PROJECTION_TURN_PHASE_TRANSITIONS[phase].every((next) => next === phase);
}

export const ProjectionTurnById = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  pendingMessageId: Schema.NullOr(MessageId),
  sourceProposedPlanThreadId: Schema.NullOr(ThreadId),
  sourceProposedPlanId: Schema.NullOr(OrchestrationProposedPlanId),
  assistantMessageId: Schema.NullOr(MessageId),
  state: ProjectionTurnState,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  /** True when the turn began before its workspace was initialized as a Git repository. */
  startedWithoutGitWorkspace: Schema.optional(Schema.Boolean).pipe(
    Schema.withDecodingDefault(() => false),
  ),
  checkpointTurnCount: Schema.NullOr(NonNegativeInt),
  checkpointRef: Schema.NullOr(CheckpointRef),
  checkpointStatus: Schema.NullOr(OrchestrationCheckpointStatus),
  checkpointFiles: Schema.Array(OrchestrationCheckpointFile),
});
export type ProjectionTurnById = typeof ProjectionTurnById.Type;

export const ProjectionPendingTurnStart = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  sourceProposedPlanThreadId: Schema.NullOr(ThreadId),
  sourceProposedPlanId: Schema.NullOr(OrchestrationProposedPlanId),
  requestedAt: IsoDateTime,
  /** True when the turn began before its workspace was initialized as a Git repository. */
  startedWithoutGitWorkspace: Schema.optional(Schema.Boolean).pipe(
    Schema.withDecodingDefault(() => false),
  ),
});
export type ProjectionPendingTurnStart = typeof ProjectionPendingTurnStart.Type;

export const ListProjectionTurnsByThreadInput = Schema.Struct({
  threadId: ThreadId,
});
export type ListProjectionTurnsByThreadInput = typeof ListProjectionTurnsByThreadInput.Type;

export const GetProjectionTurnByTurnIdInput = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
});
export type GetProjectionTurnByTurnIdInput = typeof GetProjectionTurnByTurnIdInput.Type;

export interface ProjectionTurnWaitSnapshot {
  readonly existingThreadIds: ReadonlyArray<GetProjectionTurnByTurnIdInput["threadId"]>;
  readonly turns: ReadonlyArray<{
    readonly threadId: GetProjectionTurnByTurnIdInput["threadId"];
    readonly turnId: GetProjectionTurnByTurnIdInput["turnId"];
    readonly state: ProjectionTurnState;
  }>;
}

export const GetProjectionPendingTurnStartInput = Schema.Struct({
  threadId: ThreadId,
});
export type GetProjectionPendingTurnStartInput = typeof GetProjectionPendingTurnStartInput.Type;

export const DeleteProjectionTurnsByThreadInput = Schema.Struct({
  threadId: ThreadId,
});
export type DeleteProjectionTurnsByThreadInput = typeof DeleteProjectionTurnsByThreadInput.Type;

export const ClearCheckpointTurnConflictInput = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
});
export type ClearCheckpointTurnConflictInput = typeof ClearCheckpointTurnConflictInput.Type;

export interface ProjectionTurnRepositoryShape {
  /**
   * Inserts or updates the canonical row for a concrete `{threadId, turnId}` turn lifecycle state.
   */
  readonly upsertByTurnId: (
    row: ProjectionTurnById,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Replaces any existing pending-start placeholder rows for a thread with exactly one latest pending-start row.
   */
  readonly replacePendingTurnStart: (
    row: ProjectionPendingTurnStart,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Records workspace classification on the request's current pending or concrete row. */
  readonly markStartedWithoutGitWorkspace: (input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
  }) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Returns the newest pending-start placeholder for a thread; this is expected to be at most one row after replacement writes.
   */
  readonly getPendingTurnStartByThreadId: (
    input: GetProjectionPendingTurnStartInput,
  ) => Effect.Effect<Option.Option<ProjectionPendingTurnStart>, ProjectionRepositoryError>;

  /**
   * Deletes only pending-start placeholder rows (`turnId = null`) for a thread and leaves concrete turn rows untouched.
   */
  readonly deletePendingTurnStartByThreadId: (
    input: GetProjectionPendingTurnStartInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Lists all projection rows for a thread, including pending placeholders, with checkpoint rows ordered before non-checkpoint rows.
   */
  readonly listByThreadId: (
    input: ListProjectionTurnsByThreadInput,
  ) => Effect.Effect<ReadonlyArray<ProjectionTurn>, ProjectionRepositoryError>;

  /**
   * Looks up a concrete turn row by `{threadId, turnId}` and never returns pending placeholder rows.
   */
  readonly getByTurnId: (
    input: GetProjectionTurnByTurnIdInput,
  ) => Effect.Effect<Option.Option<ProjectionTurnById>, ProjectionRepositoryError>;

  /** Batch lookup used by long-poll status readers to avoid one query per turn. */
  readonly getManyByTurnId: (
    input: ReadonlyArray<GetProjectionTurnByTurnIdInput>,
  ) => Effect.Effect<ReadonlyArray<ProjectionTurnById>, ProjectionRepositoryError>;

  /** One lightweight query for pinned turn states plus current thread existence. */
  readonly getManyWaitSnapshot: (input: {
    readonly threadIds: ReadonlyArray<GetProjectionTurnByTurnIdInput["threadId"]>;
    readonly turns: ReadonlyArray<GetProjectionTurnByTurnIdInput>;
  }) => Effect.Effect<ProjectionTurnWaitSnapshot, ProjectionRepositoryError>;

  /**
   * Clears checkpoint fields on conflicting rows that reuse the same checkpoint turn count in a thread, excluding the provided turn.
   */
  readonly clearCheckpointTurnConflict: (
    input: ClearCheckpointTurnConflictInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Hard-deletes all projection rows for a thread, including pending-start placeholders and checkpoint metadata rows.
   */
  readonly deleteByThreadId: (
    input: DeleteProjectionTurnsByThreadInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

export class ProjectionTurnRepository extends ServiceMap.Service<
  ProjectionTurnRepository,
  ProjectionTurnRepositoryShape
>()("synara/persistence/Services/ProjectionTurns/ProjectionTurnRepository") {}
