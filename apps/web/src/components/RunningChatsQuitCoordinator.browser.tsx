import "../index.css";

import {
  ORCHESTRATION_WS_METHODS,
  ThreadId,
  TurnId,
  type DesktopBridge,
  type DesktopQuitConfirmationRequest,
  type NativeApi,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page, userEvent } from "vitest/browser";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { useStore } from "~/store";
import { APP_DISPLAY_NAME } from "~/branding";
import { APP_SETTINGS_STORAGE_KEY } from "~/appSettingsStorage";
import { getConnectionClients } from "~/lib/hosts/connectionClients";
import { readExecutionContext } from "~/lib/hosts/executionContext";

import { RunningChatsQuitCoordinator } from "./RunningChatsQuitCoordinator";

vi.mock("~/lib/wsHttpUrl", async (original) => ({
  ...(await original<typeof import("../lib/wsHttpUrl")>()),
  resolveWsHttpUrl: () => "",
}));

vi.mock("~/lib/hosts/executionContext", async (original) => ({
  ...(await original<typeof import("~/lib/hosts/executionContext")>()),
  readExecutionContext: vi.fn(),
}));

vi.mock("~/lib/hosts/connectionClients", async (original) => {
  const actual = await original<typeof import("~/lib/hosts/connectionClients")>();
  return { ...actual, getConnectionClients: vi.fn(actual.getConnectionClients) };
});

const originalBridge = window.desktopBridge;
const originalState = useStore.getState();
const originalNativeApi = window.nativeApi;
const originalSettings = localStorage.getItem(APP_SETTINGS_STORAGE_KEY);

afterEach(() => {
  vi.mocked(readExecutionContext).mockReset();
  vi.mocked(getConnectionClients).mockReset();
  if (originalBridge) window.desktopBridge = originalBridge;
  else delete window.desktopBridge;
  if (originalNativeApi) window.nativeApi = originalNativeApi;
  else delete window.nativeApi;
  if (originalSettings === null) localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);
  else localStorage.setItem(APP_SETTINGS_STORAGE_KEY, originalSettings);
  window.dispatchEvent(new StorageEvent("storage", { key: APP_SETTINGS_STORAGE_KEY }));
  useStore.setState(originalState, true);
});

it("requires confirmation for an idle quit, supports Escape, and asks again after cancel", async () => {
  const title = `Quit ${APP_DISPLAY_NAME}?`;
  let request: ((payload: DesktopQuitConfirmationRequest) => void) | undefined;
  const reply = vi.fn();
  window.desktopBridge = {
    onQuitConfirmationRequest: (listener) => {
      request = listener;
      return () => {
        request = undefined;
      };
    },
    replyQuitConfirmation: reply,
  } as Pick<DesktopBridge, "onQuitConfirmationRequest" | "replyQuitConfirmation"> as DesktopBridge;
  useStore.setState({ sidebarThreadSummaryById: {}, threadSessionById: {}, threadShellById: {} });

  const queryClient = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  const screen = await render(
    <QueryClientProvider client={queryClient}>
      <RunningChatsQuitCoordinator />
    </QueryClientProvider>,
  );
  try {
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    request?.({ requestId: "q1", presentation: "in-app" });
    await expect
      .element(page.getByRole("alertdialog", { name: title }), { timeout: 5000 })
      .toBeVisible();
    expect(reply).toHaveBeenCalledWith({
      requestId: "q1",
      phase: "ready",
      runningCount: 0,
      chats: [],
    });
    expect(reply).not.toHaveBeenCalledWith(
      expect.objectContaining({ phase: "decision", allow: true }),
    );
    await expect.element(page.getByRole("checkbox")).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(reply).toHaveBeenCalledWith({ requestId: "q1", phase: "decision", allow: false });

    request?.({ requestId: "q2", presentation: "in-app" });
    await expect
      .element(page.getByRole("alertdialog", { name: title }), { timeout: 5000 })
      .toBeVisible();
    await page.getByRole("button", { name: "Quit", exact: true }).click();
    expect(reply).toHaveBeenCalledWith({ requestId: "q2", phase: "decision", allow: true });
  } finally {
    await screen.unmount();
  }
});

it.each([
  { remote: false, mode: "plain retry" },
  { remote: true, mode: "plain retry" },
  { remote: false, mode: "resume retry" },
  { remote: true, mode: "resume retry" },
  { remote: false, mode: "switch to plain" },
  { remote: true, mode: "switch to plain" },
  { remote: false, mode: "switch to plain, then back to resume" },
  { remote: false, mode: "stay and quit with no chats" },
  { remote: false, mode: "stay and prepare a new resume" },
])(
  "handles a missing stop acknowledgment (remote view: $remote, $mode)",
  async ({ remote, mode }) => {
    const resume = mode !== "plain retry";
    const reopenWithNoChats = mode === "stay and quit with no chats";
    const reopenWithResume = mode === "stay and prepare a new resume";
    const reopen = reopenWithNoChats || reopenWithResume;
    const reselectResume = mode === "switch to plain, then back to resume";
    const cancelPrevious = mode === "switch to plain" || reopen || reselectResume;
    let request: ((payload: DesktopQuitConfirmationRequest) => void) | undefined;
    const reply = vi.fn();
    window.desktopBridge = {
      onQuitConfirmationRequest: (listener) => {
        request = listener;
        return () => {
          request = undefined;
        };
      },
      replyQuitConfirmation: reply,
    } as Pick<
      DesktopBridge,
      "onQuitConfirmationRequest" | "replyQuitConfirmation"
    > as DesktopBridge;
    let acknowledge!: (result: { sequence: number }) => void;
    const pendingStop = new Promise<{ sequence: number }>((resolve) => {
      acknowledge = resolve;
    });
    const dispatchCommand = vi
      .fn<NativeApi["orchestration"]["dispatchCommand"]>()
      .mockRejectedValueOnce(new Error("The acknowledgment was lost"));
    if (reselectResume) {
      dispatchCommand.mockRejectedValueOnce(new Error("The plain stop acknowledgment was lost"));
    } else {
      dispatchCommand.mockReturnValueOnce(pendingStop);
    }
    const prepareQuitResume = vi
      .fn<NativeApi["orchestration"]["prepareQuitResume"]>()
      .mockRejectedValue(new Error("Could not confirm the resume record"));
    if (cancelPrevious) {
      prepareQuitResume.mockReturnValueOnce(new Promise(() => {}));
    }
    let confirmCancellation!: (result: { canceled: true }) => void;
    const cancellation = new Promise<{ canceled: true }>((resolve) => {
      confirmCancellation = resolve;
    });
    const cancelQuitResume = vi
      .fn<NativeApi["orchestration"]["cancelQuitResume"]>()
      .mockRejectedValueOnce(new Error("Could not confirm resume cancellation"))
      .mockReturnValueOnce(cancellation);
    const remoteRequest = vi.fn();
    window.nativeApi = {
      orchestration: { dispatchCommand, prepareQuitResume, cancelQuitResume },
    } as unknown as NativeApi;
    const threadId = ThreadId.makeUnsafe("thread-running");
    const turnId = TurnId.makeUnsafe("turn-running");
    const renderedThreadId = remote ? ThreadId.makeUnsafe("remote-thread") : threadId;
    if (remote) {
      vi.mocked(readExecutionContext).mockReturnValue({ remote: {} } as NonNullable<
        ReturnType<typeof readExecutionContext>
      >);
      const controllerRequest = vi.fn((method: string, input?: unknown) => {
        if (method === ORCHESTRATION_WS_METHODS.getShellSnapshot) {
          return Promise.resolve({
            threads: [
              {
                id: threadId,
                title: "Local chat still running",
                latestTurn: { state: "running", turnId },
                session: { status: "running" },
              },
            ],
          });
        }
        if (method === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return dispatchCommand(
            (input as { command: Parameters<typeof dispatchCommand>[0] }).command,
          );
        }
        if (method === ORCHESTRATION_WS_METHODS.prepareQuitResume) {
          return prepareQuitResume(input as Parameters<typeof prepareQuitResume>[0]);
        }
        if (method === ORCHESTRATION_WS_METHODS.cancelQuitResume) {
          return cancelQuitResume(input as Parameters<typeof cancelQuitResume>[0]);
        }
        throw new Error("Unexpected controller request");
      });
      vi.mocked(getConnectionClients).mockReturnValue({
        controller: { request: controllerRequest },
        execution: { request: remoteRequest },
      } as unknown as ReturnType<typeof getConnectionClients>);
    }
    useStore.setState({
      sidebarThreadSummaryById: {
        [renderedThreadId]: {
          id: renderedThreadId,
          title: remote ? "Remote chat still running" : "Local chat still running",
          hasLiveTailWork: true,
          latestTurn: { state: "running", turnId },
          session: null,
        } as (typeof originalState.sidebarThreadSummaryById)[string],
      },
      threadSessionById: {},
      threadShellById: {},
    });
    localStorage.setItem(
      APP_SETTINGS_STORAGE_KEY,
      JSON.stringify({ resumeChatsAfterQuit: resume }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: APP_SETTINGS_STORAGE_KEY }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { enabled: false, retry: false } },
    });
    const screen = await render(
      <QueryClientProvider client={queryClient}>
        <RunningChatsQuitCoordinator />
      </QueryClientProvider>,
    );
    try {
      const firstRequestId = "quit-with-running-chat";
      const nextRequestId = reopen ? "quit-after-stay" : firstRequestId;
      request?.({ requestId: firstRequestId, presentation: "in-app" });
      const dialog = page.getByRole("alertdialog");
      const quit = page.getByRole("button", { name: "Quit", exact: true });
      await expect.element(dialog).toBeVisible();
      await expect.element(page.getByText("Local chat still running")).toBeVisible();
      await expect.element(page.getByText("Remote chat still running")).not.toBeInTheDocument();
      await quit.click();
      await expect.poll(() => dispatchCommand.mock.calls.length, { timeout: 5_000 }).toBe(1);
      await expect.element(quit).toBeEnabled();
      expect(reply).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "decision" }));
      const firstConfirmationId = prepareQuitResume.mock.calls[0]?.[0].confirmationId;
      if (resume) {
        expect(firstConfirmationId).toEqual(expect.any(String));
        expect(firstConfirmationId).not.toBe(firstRequestId);
      }

      if (cancelPrevious) {
        if (reopen) {
          await userEvent.keyboard("{Escape}");
          expect(reply).toHaveBeenCalledWith({
            requestId: firstRequestId,
            phase: "decision",
            allow: false,
          });
          reply.mockClear();
          if (reopenWithNoChats) {
            useStore.setState({
              sidebarThreadSummaryById: {},
              threadSessionById: {},
              threadShellById: {},
            });
          } else {
            prepareQuitResume.mockResolvedValue({
              recordedThreadIds: [threadId],
              recordedAt: new Date().toISOString(),
            });
          }
          request?.({ requestId: nextRequestId, presentation: "in-app" });
          await expect.element(dialog).toBeVisible();
        } else {
          await page.getByRole("checkbox").click();
        }
        await quit.click();
        await expect.poll(() => cancelQuitResume.mock.calls.length).toBe(1);
        await expect.element(quit).toBeEnabled();
        expect(dispatchCommand).toHaveBeenCalledTimes(1);
        expect(reply).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "decision" }));
      }

      await quit.click();
      if (cancelPrevious) {
        await expect.poll(() => cancelQuitResume.mock.calls.length).toBe(2);
        expect(cancelQuitResume.mock.calls).toEqual([
          [{ confirmationId: firstConfirmationId }],
          [{ confirmationId: firstConfirmationId }],
        ]);
        expect(prepareQuitResume).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ confirmationId: firstConfirmationId, threadIds: [threadId] }),
        );
        expect(dispatchCommand).toHaveBeenCalledTimes(1);
        expect(reply).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "decision" }));
        await expect.element(dialog).toBeVisible();
        confirmCancellation({ canceled: true });
        if (reopen) {
          await expect
            .poll(() => reply.mock.lastCall?.[0])
            .toEqual({ requestId: nextRequestId, phase: "decision", allow: true });
          expect(dispatchCommand).toHaveBeenCalledTimes(1);
          if (reopenWithResume) {
            expect(prepareQuitResume).toHaveBeenCalledTimes(2);
            expect(prepareQuitResume).toHaveBeenLastCalledWith(
              expect.objectContaining({
                confirmationId: expect.any(String),
                threadIds: [threadId],
              }),
            );
            expect(prepareQuitResume.mock.lastCall?.[0].confirmationId).not.toBe(
              firstConfirmationId,
            );
          } else {
            expect(prepareQuitResume).toHaveBeenCalledTimes(1);
          }
          return;
        }
      } else {
        expect(cancelQuitResume).not.toHaveBeenCalled();
      }
      await expect.poll(() => dispatchCommand.mock.calls.length).toBe(2);
      expect(dispatchCommand.mock.calls[0]).toEqual(dispatchCommand.mock.calls[1]);
      expect(dispatchCommand.mock.calls[0]?.[0].commandId).not.toMatch(/^quit-resume-interrupt:/);
      expect(dispatchCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "thread.turn.interrupt",
          threadId,
          turnId,
        }),
      );
      await expect.element(dialog).toBeVisible();
      expect(reply).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "decision" }));
      if (resume) {
        expect(prepareQuitResume).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ confirmationId: firstConfirmationId, threadIds: [threadId] }),
        );
      } else {
        expect(prepareQuitResume).not.toHaveBeenCalled();
      }
      expect(remoteRequest).not.toHaveBeenCalled();

      if (reselectResume) {
        await expect.element(quit).toBeEnabled();
        prepareQuitResume.mockResolvedValue({
          recordedThreadIds: [threadId],
          recordedAt: new Date().toISOString(),
        });
        await page.getByRole("checkbox").click();
        await quit.click();
        await expect.poll(() => prepareQuitResume.mock.calls.length).toBe(2);
        expect(prepareQuitResume).toHaveBeenLastCalledWith(
          expect.objectContaining({ confirmationId: expect.any(String), threadIds: [threadId] }),
        );
        expect(prepareQuitResume.mock.lastCall?.[0].confirmationId).not.toBe(firstConfirmationId);
        expect(cancelQuitResume).toHaveBeenCalledTimes(2);
        expect(dispatchCommand).toHaveBeenCalledTimes(2);
      } else {
        acknowledge({ sequence: 7 });
      }
      await expect
        .poll(() => reply.mock.lastCall?.[0])
        .toEqual({
          requestId: nextRequestId,
          phase: "decision",
          allow: true,
        });
    } finally {
      await screen.unmount();
    }
  },
);
