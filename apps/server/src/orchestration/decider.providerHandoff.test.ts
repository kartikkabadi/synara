import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ProjectId,
  ThreadId,
  TurnId,
  type ModelSelection,
  type OrchestrationReadModel,
} from "@synara/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { decideOrchestrationCommand } from "./decider.ts";

const NOW = "2026-10-02T18:00:00.000Z";
const THREAD_ID = ThreadId.makeUnsafe("thread-provider-handoff");
const SOURCE: ModelSelection = { provider: "codex", model: "gpt-5.4" };
const TARGET: ModelSelection = { provider: "claudeAgent", model: "claude-sonnet-4-6" };

function makeReadModel(
  session: OrchestrationReadModel["threads"][number]["session"] = null,
): OrchestrationReadModel {
  return {
    snapshotSequence: 1,
    updatedAt: NOW,
    spaces: [],
    projects: [],
    threads: [
      {
        id: THREAD_ID,
        projectId: ProjectId.makeUnsafe("project-provider-handoff"),
        title: "Provider handoff",
        modelSelection: SOURCE,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: "feature/handoff",
        worktreePath: "/tmp/worktrees/handoff",
        createdAt: NOW,
        updatedAt: NOW,
        latestTurn: null,
        handoff: null,
        messages: [],
        session,
        activities: [],
        proposedPlans: [],
        checkpoints: [],
        deletedAt: null,
      },
    ],
  };
}

function withThread(
  patch: Partial<OrchestrationReadModel["threads"][number]>,
): OrchestrationReadModel {
  const base = makeReadModel();
  return { ...base, threads: [{ ...base.threads[0]!, ...patch }] };
}

const decideHandoff = (modelSelection: ModelSelection, readModel = makeReadModel()) =>
  Effect.runPromise(
    decideOrchestrationCommand({
      command: {
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("cmd-provider-handoff"),
        threadId: THREAD_ID,
        modelSelection,
        providerHandoff: true,
      },
      readModel,
    }),
  );

describe("decider same-thread provider handoff", () => {
  it("records the source selection alongside the target selection", async () => {
    const event = await decideHandoff({ provider: "claudeAgent", model: "claude-sonnet-4-6" });
    const single = Array.isArray(event) ? event[0] : event;
    expect(single).toMatchObject({
      type: "thread.meta-updated",
      payload: {
        threadId: THREAD_ID,
        modelSelection: { provider: "claudeAgent", model: "claude-sonnet-4-6" },
        providerHandoff: { sourceModelSelection: SOURCE },
      },
    });
    // The handoff only rebinds the provider; the workspace stays untouched.
    expect(single?.payload).not.toHaveProperty("worktreePath");
    expect(single?.payload).not.toHaveProperty("branch");
  });

  it("hands off to another account of the same provider in place", async () => {
    const target = { provider: "codex", instanceId: "codex-work", model: "gpt-5.4" } as const;
    const event = await decideHandoff(target as ModelSelection);
    const single = Array.isArray(event) ? event[0] : event;
    expect(single).toMatchObject({
      type: "thread.meta-updated",
      payload: { modelSelection: target, providerHandoff: { sourceModelSelection: SOURCE } },
    });
  });

  it("rejects a handoff to the account the thread already runs on", async () => {
    await expect(decideHandoff({ provider: "codex", model: "gpt-5.5" })).rejects.toThrow(
      /already runs on 'codex'/,
    );
    await expect(
      decideHandoff({ provider: "codex", instanceId: "codex", model: "gpt-5.5" } as ModelSelection),
    ).rejects.toThrow(/already runs on 'codex'/);
  });

  it("rejects a handoff while the session is running", async () => {
    await expect(
      decideHandoff(
        TARGET,
        makeReadModel({
          threadId: THREAD_ID,
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        }),
      ),
    ).rejects.toThrow(/still has a turn in flight/);
  });

  it.each(["interrupted", "ready", "idle"] as const)(
    "rejects a handoff while a %s session still owns an active turn id",
    async (status) => {
      // The provider was asked to stop but has not settled the turn yet. The old check
      // only listed starting/running, so this handed off and orphaned the turn.
      await expect(
        decideHandoff(
          TARGET,
          makeReadModel({
            threadId: THREAD_ID,
            status,
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: TurnId.makeUnsafe("turn-still-owned"),
            lastError: null,
            updatedAt: NOW,
          }),
        ),
      ).rejects.toThrow(/still has a turn in flight/);
    },
  );

  it("rejects a handoff while the latest turn is still running", async () => {
    const readModel = withThread({
      latestTurn: {
        turnId: "turn-running",
        state: "running",
        requestedAt: NOW,
        startedAt: NOW,
        completedAt: null,
        assistantMessageId: null,
      } as NonNullable<OrchestrationReadModel["threads"][number]["latestTurn"]>,
    });
    await expect(decideHandoff(TARGET, readModel)).rejects.toThrow(/still has a turn in flight/);
  });

  it("rejects a handoff while an approval answer is being delivered", async () => {
    const readModel = withThread({
      pendingInteractions: [
        {
          interactionKind: "approval",
          requestId: "request-responding" as NonNullable<
            OrchestrationReadModel["threads"][number]["pendingInteractions"]
          >[number]["requestId"],
          threadId: THREAD_ID,
          turnId: null,
          lifecycleGeneration: null,
          status: "responding",
          decision: null,
          responseCommandId: null,
          responseRequestedAt: NOW,
          createdAt: NOW,
          resolvedAt: null,
        },
      ],
    });
    await expect(decideHandoff(TARGET, readModel)).rejects.toThrow(
      /unsettled approval or question/,
    );
  });

  it("rejects a handoff while a cold-cache review is pending", async () => {
    const readModel = withThread({
      claudeCacheReview: {
        reviewId: "review-pending",
        messageId: "message-1",
        sourceEventSequence: 1,
        assessment: {
          state: "likely-expired",
          observedAt: NOW,
        },
        status: "pending",
        createdAt: NOW,
      } as NonNullable<OrchestrationReadModel["threads"][number]["claudeCacheReview"]>,
    });
    await expect(decideHandoff(TARGET, readModel)).rejects.toThrow(/pending Claude context review/);
  });

  it("rejects a handoff while any review row exists, including a failed one", async () => {
    const readModel = withThread({
      claudeCacheReview: {
        reviewId: "review-failed",
        messageId: "message-1",
        sourceEventSequence: 1,
        assessment: { state: "likely-expired", observedAt: NOW },
        status: "failed",
        createdAt: NOW,
      } as NonNullable<OrchestrationReadModel["threads"][number]["claudeCacheReview"]>,
    });
    await expect(decideHandoff(TARGET, readModel)).rejects.toThrow(/pending Claude context review/);
  });

  it("allows a handoff when every interaction is confirmed and nothing is in flight", async () => {
    const readModel = withThread({
      pendingInteractions: [
        {
          interactionKind: "approval",
          requestId: "request-confirmed" as NonNullable<
            OrchestrationReadModel["threads"][number]["pendingInteractions"]
          >[number]["requestId"],
          threadId: THREAD_ID,
          turnId: null,
          lifecycleGeneration: null,
          status: "confirmed",
          decision: "accept",
          responseCommandId: null,
          responseRequestedAt: NOW,
          createdAt: NOW,
          resolvedAt: NOW,
        },
      ],
    });
    const event = await decideHandoff(TARGET, readModel);
    expect(Array.isArray(event) ? event[0] : event).toMatchObject({
      type: "thread.meta-updated",
    });
  });
});
