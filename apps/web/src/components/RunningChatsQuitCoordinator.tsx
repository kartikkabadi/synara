// FILE: RunningChatsQuitCoordinator.tsx
// Purpose: Answers Electron quit requests with the running-chats confirmation.
// Layer: Root web coordinator
// Depends on: Desktop bridge quit IPC, the orchestration store, and the quit-resume RPC.

import {
  ORCHESTRATION_WS_METHODS,
  ThreadId,
  type CommandId,
  type TurnId,
  type NativeApi,
  type OrchestrationShellSnapshot,
} from "@synara/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { APP_DISPLAY_NAME } from "~/branding";
import { t } from "~/i18n";
import { getConnectionClients } from "~/lib/hosts/connectionClients";
import { readExecutionContext } from "~/lib/hosts/executionContext";
import {
  confirmQuitResumeCancellation,
  listRunningChatsFromDesktopStore,
  listRunningChatsForQuit,
  quitResumeContinuationPrompt,
  stopRunningChatsForQuit,
  type RunningChatQuitSummary,
} from "~/lib/runningChatsQuitConfirmation";
import { newCommandId, randomUUID } from "~/lib/utils";
import { readNativeApi } from "~/nativeApi";
import { useStore } from "~/store";

import { RunningChatsQuitDialog, type RunningChatsQuitDecision } from "./RunningChatsQuitDialog";
import { toastManager } from "./ui/toast";

type QuitOrchestration = Pick<
  NativeApi["orchestration"],
  "dispatchCommand" | "prepareQuitResume" | "cancelQuitResume"
>;

function showQuitInterruptFailure() {
  toastManager.add({
    type: "error",
    title: t("workspace:toast_failedToStopRun"),
    description: t("common:pleaseTryAgain"),
  });
}

export function RunningChatsQuitCoordinator() {
  const [chats, setChats] = useState<ReadonlyArray<RunningChatQuitSummary> | null>(null);
  // Keep the confirmation open while the server records the requested stops.
  const [quitting, setQuitting] = useState(false);
  const pendingRequestIdRef = useRef<string | null>(null);
  const settlingRequestIdRef = useRef<string | null>(null);
  const outstandingResumeRef = useRef<{ requestId: string; confirmationId: string } | null>(null);
  const getOrchestrationRef = useRef<(() => QuitOrchestration | undefined) | undefined>(undefined);
  const activeTurnsRef = useRef(new Map<string, TurnId>());
  const interruptCommandsRef = useRef(
    new Map<string, { commandId: CommandId; createdAt: string }>(),
  );

  const settle = useCallback(
    (decision: RunningChatsQuitDecision | null) => {
      const requestId = pendingRequestIdRef.current;
      if (!requestId || settlingRequestIdRef.current === requestId) {
        return;
      }
      const allow = decision != null;
      const chatsToStop = allow ? chats : null;
      const outstandingResume = outstandingResumeRef.current;

      const reply = (allowQuit: boolean) => {
        window.desktopBridge?.replyQuitConfirmation({
          requestId,
          phase: "decision",
          allow: allowQuit,
        });
      };

      if (!allow || (chatsToStop?.length === 0 && outstandingResume === null)) {
        pendingRequestIdRef.current = null;
        setChats(null);
        reply(allow);
        return;
      }
      if (chatsToStop == null) return;

      let orchestration: QuitOrchestration | undefined;
      try {
        orchestration = getOrchestrationRef.current?.();
      } catch {
        // Treat a controller that cannot be reached as an unacknowledged stop.
      }
      const dispatchInterrupt = (threadId: string) => {
        if (!orchestration) return Promise.reject(new Error("Local orchestration unavailable"));
        let command = interruptCommandsRef.current.get(threadId);
        if (!command) {
          command = {
            commandId: newCommandId(),
            createdAt: new Date().toISOString(),
          };
          interruptCommandsRef.current.set(threadId, command);
        }
        const turnId = activeTurnsRef.current.get(threadId);
        return orchestration.dispatchCommand({
          type: "thread.turn.interrupt",
          threadId: ThreadId.makeUnsafe(threadId),
          ...(turnId === undefined ? {} : { turnId }),
          ...command,
        });
      };

      settlingRequestIdRef.current = requestId;
      setQuitting(true);
      const stop = async () => {
        if (
          outstandingResume !== null &&
          (!decision.resume || outstandingResume.requestId !== requestId)
        ) {
          const canceled = await confirmQuitResumeCancellation(async () =>
            orchestration?.cancelQuitResume({ confirmationId: outstandingResume.confirmationId }),
          );
          if (!canceled || pendingRequestIdRef.current !== requestId) return false;
          outstandingResumeRef.current = null;
        }

        // Once preparation is unconfirmed, retry its fallback without replacing
        // the server record. An acknowledged cancellation permits a new intent.
        const prepareResume = decision.resume && outstandingResumeRef.current === null;
        return stopRunningChatsForQuit({
          chats: chatsToStop,
          dispatchInterrupt,
          ...(prepareResume
            ? {
                resume: {
                  prepare: (threadIds) => {
                    if (!orchestration)
                      return Promise.reject(new Error("Local orchestration unavailable"));
                    const confirmationId = randomUUID();
                    outstandingResumeRef.current = { requestId, confirmationId };
                    return orchestration.prepareQuitResume({
                      confirmationId,
                      threadIds: threadIds.map((threadId) => ThreadId.makeUnsafe(threadId)),
                      continuationPrompt: quitResumeContinuationPrompt(APP_DISPLAY_NAME),
                    });
                  },
                },
              }
            : {}),
        });
      };

      void stop().then((recorded) => {
        if (pendingRequestIdRef.current !== requestId) return;
        settlingRequestIdRef.current = null;
        setQuitting(false);
        if (!recorded) {
          showQuitInterruptFailure();
          return;
        }
        pendingRequestIdRef.current = null;
        setChats(null);
        reply(true);
      });
    },
    [chats],
  );

  useEffect(() => {
    const subscribe = window.desktopBridge?.onQuitConfirmationRequest;
    const reply = window.desktopBridge?.replyQuitConfirmation;
    if (typeof subscribe !== "function" || typeof reply !== "function") {
      return;
    }

    return subscribe(async (request) => {
      pendingRequestIdRef.current = request.requestId;
      settlingRequestIdRef.current = null;
      getOrchestrationRef.current = undefined;
      interruptCommandsRef.current.clear();
      activeTurnsRef.current.clear();
      setQuitting(false);
      let running: ReadonlyArray<RunningChatQuitSummary>;
      if (readExecutionContext()?.remote) {
        // The selected execution store belongs to another device. Own only the
        // local controller's stops and continue to target it if execution changes.
        setChats(null);
        try {
          const { controller } = getConnectionClients();
          const snapshot = await controller.request<OrchestrationShellSnapshot>(
            ORCHESTRATION_WS_METHODS.getShellSnapshot,
            undefined,
            { timeoutMs: 750 },
          );
          if (pendingRequestIdRef.current !== request.requestId) return;
          getOrchestrationRef.current = () => ({
            dispatchCommand: (command) =>
              controller.request(ORCHESTRATION_WS_METHODS.dispatchCommand, { command }),
            prepareQuitResume: (input) =>
              controller.request(ORCHESTRATION_WS_METHODS.prepareQuitResume, input),
            cancelQuitResume: (input) =>
              controller.request(ORCHESTRATION_WS_METHODS.cancelQuitResume, input),
          });
          for (const thread of snapshot.threads) {
            if (thread.latestTurn?.state === "running") {
              activeTurnsRef.current.set(thread.id, thread.latestTurn.turnId);
            }
          }
          running = listRunningChatsForQuit(
            snapshot.threads.map((thread) => ({
              id: thread.id,
              title: thread.title,
              hasLiveTailWork: thread.latestTurn?.state === "running",
              session: thread.session,
            })),
          );
        } catch {
          if (pendingRequestIdRef.current !== request.requestId) return;
          pendingRequestIdRef.current = null;
          setChats(null);
          showQuitInterruptFailure();
          reply({ requestId: request.requestId, phase: "decision", allow: false });
          return;
        }
        if (pendingRequestIdRef.current !== request.requestId) return;
      } else {
        getOrchestrationRef.current = () =>
          readExecutionContext()?.remote ? undefined : readNativeApi()?.orchestration;
        const state = useStore.getState();
        running = listRunningChatsFromDesktopStore(state);
        for (const { id } of running) {
          const turn = state.sidebarThreadSummaryById[id]?.latestTurn;
          if (turn?.state === "running") activeTurnsRef.current.set(id, turn.turnId);
        }
      }
      reply({
        requestId: request.requestId,
        phase: "ready",
        runningCount: running.length,
        chats: running,
      });
      setChats(running);
    });
  }, []);

  return (
    <RunningChatsQuitDialog
      chats={chats}
      quitting={quitting}
      onStay={() => settle(null)}
      onQuit={settle}
    />
  );
}
