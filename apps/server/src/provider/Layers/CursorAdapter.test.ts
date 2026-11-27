// FILE: CursorAdapter.test.ts
// Purpose: Characterizes Cursor terminal-event account identity.
// Layer: Provider adapter tests

import {
  EventId,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  ThreadId,
  TurnId,
} from "@synara/contracts";
import { describe, expect, it } from "vitest";

import type * as Acp from "@agentclientprotocol/sdk";

import {
  cursorPromptUsageSnapshot,
  recordCursorToolCallUpdate,
  resolveCursorToolCallTurnId,
  stampCursorTerminalEventInstance,
} from "./CursorAdapter.ts";
import { makeAcpTokenUsageEvent } from "../acp/AcpCoreRuntimeEvents.ts";

describe("CursorAdapter terminal event identity", () => {
  it("keeps the stopped account identity after the thread is rebound to another account", () => {
    const accountA = "cursor_account_a" as ProviderInstanceId;
    const accountB = "cursor_account_b" as ProviderInstanceId;
    const terminalEvent: ProviderRuntimeEvent = {
      type: "session.exited",
      eventId: EventId.makeUnsafe("cursor-exit-a"),
      provider: "cursor",
      threadId: ThreadId.makeUnsafe("shared-cursor-thread"),
      createdAt: "2026-07-11T00:00:00.000Z",
      payload: { exitKind: "graceful" },
    };

    const stamped = stampCursorTerminalEventInstance(terminalEvent, accountA);

    expect(accountB).not.toBe(accountA);
    expect(stamped.providerInstanceId).toBe(accountA);
  });
});

describe("CursorAdapter ACP usage", () => {
  it("keeps the native session identity on token events for session-scoped accounting", () => {
    const event = makeAcpTokenUsageEvent({
      stamp: {
        eventId: EventId.makeUnsafe("cursor-usage-event"),
        createdAt: "2026-10-08T00:00:00.000Z",
      },
      provider: "cursor",
      threadId: ThreadId.makeUnsafe("cursor-thread"),
      turnId: undefined,
      providerRefs: { providerThreadId: "cursor-native-session" },
      usage: { usedTokens: 0, totalProcessedTokens: 12 },
      rawPayload: {},
    });

    expect(event.providerRefs).toEqual({ providerThreadId: "cursor-native-session" });
  });

  it("projects cumulative PromptResponse usage into profile token accounting", () => {
    expect(
      cursorPromptUsageSnapshot({
        totalTokens: 1_234.9,
        inputTokens: 900.2,
        outputTokens: 200.8,
        thoughtTokens: 100.4,
        cachedReadTokens: 30.6,
        cachedWriteTokens: 3.2,
      } satisfies Acp.Usage),
    ).toEqual({
      usedTokens: 0,
      totalProcessedTokens: 1_234,
      inputTokens: 900,
      outputTokens: 200,
      reasoningOutputTokens: 100,
      cachedInputTokens: 30,
      cacheCreationInputTokens: 3,
    });
  });

  it("ignores missing or invalid cumulative usage", () => {
    expect(cursorPromptUsageSnapshot(undefined)).toBeUndefined();
    expect(
      cursorPromptUsageSnapshot({
        totalTokens: Number.NaN,
        inputTokens: 0,
        outputTokens: 0,
      } satisfies Acp.Usage),
    ).toBeUndefined();
    expect(
      cursorPromptUsageSnapshot({
        totalTokens: 10,
        inputTokens: -1,
        outputTokens: 2,
      } satisfies Acp.Usage),
    ).toEqual({
      usedTokens: 0,
      totalProcessedTokens: 10,
      outputTokens: 2,
    });
  });

  it("preserves the latest context occupancy when adding cumulative spend", () => {
    expect(
      cursorPromptUsageSnapshot(
        { totalTokens: 400, inputTokens: 350, outputTokens: 50 } satisfies Acp.Usage,
        {
          usedTokens: 32_000,
          usedPercent: 12.5,
          maxTokens: 256_000,
          compactsAutomatically: true,
        },
      ),
    ).toMatchObject({
      usedTokens: 32_000,
      usedPercent: 12.5,
      maxTokens: 256_000,
      totalProcessedTokens: 400,
    });
  });
});

describe("CursorAdapter tool-call turn attribution", () => {
  it("keeps a queued tool update on its originating turn after the next turn starts", () => {
    const turnA = TurnId.makeUnsafe("turn-a");
    const turnB = TurnId.makeUnsafe("turn-b");

    expect(
      resolveCursorToolCallTurnId({
        activeTurnId: turnB,
        turnToolCallIds: new Map([["call-a", turnA]]),
        toolCallId: "call-a",
      }),
    ).toBe(turnA);
    expect(
      resolveCursorToolCallTurnId({
        activeTurnId: turnB,
        turnToolCallIds: new Map(),
        toolCallId: "call-b",
      }),
    ).toBe(turnB);
    expect(
      resolveCursorToolCallTurnId({
        activeTurnId: undefined,
        turnToolCallIds: new Map([["call-a", turnA]]),
        toolCallId: "call-a",
      }),
    ).toBe(turnA);
  });

  it("does not let a queued failure from a settled turn become the active turn's error", () => {
    const turnA = TurnId.makeUnsafe("turn-a-failed");
    const turnB = TurnId.makeUnsafe("turn-b-active");
    const ctx = {
      activeTurnId: turnB,
      turnToolCallIds: new Map<string, TurnId>([["call-a", turnA]]),
      activeTurnFailedToolDetail: undefined as string | undefined,
    };

    // Turn A's tool failure arrives while B is the active turn.
    const owner = recordCursorToolCallUpdate(ctx, {
      toolCallId: "call-a",
      failedToolDetail: "turn A failed",
    });

    expect(owner).toBe(turnA);
    // B's completion must not report A's error.
    expect(ctx.activeTurnFailedToolDetail).toBeUndefined();

    // The active turn's own failure is still recorded for its completion.
    expect(
      recordCursorToolCallUpdate(ctx, {
        toolCallId: "call-b",
        failedToolDetail: "turn B failed",
      }),
    ).toBe(turnB);
    expect(ctx.turnToolCallIds.get("call-b")).toBe(turnB);
    expect(ctx.activeTurnFailedToolDetail).toBe("turn B failed");
  });
});
