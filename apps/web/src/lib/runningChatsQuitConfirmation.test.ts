import { describe, expect, it, vi } from "vitest";

import {
  confirmQuitResumeCancellation,
  isRunningChatForQuit,
  listRunningChatsFromDesktopStore,
  QUIT_RESUME_PREPARE_TIMEOUT_MS,
  stopRunningChatsForQuit,
} from "./runningChatsQuitConfirmation";

describe("running chats quit confirmation", () => {
  it("requires explicit proof that the outstanding resume was canceled", async () => {
    await expect(confirmQuitResumeCancellation(async () => ({ canceled: true }))).resolves.toBe(
      true,
    );
    await expect(confirmQuitResumeCancellation(async () => ({ canceled: false }))).resolves.toBe(
      false,
    );
    await expect(confirmQuitResumeCancellation(async () => undefined)).resolves.toBe(false);
    await expect(
      confirmQuitResumeCancellation(async () => {
        throw new Error("The server does not support quit resume cancellation");
      }),
    ).resolves.toBe(false);
  });

  it("does not accept a cancellation acknowledgment that arrives after the deadline", async () => {
    vi.useFakeTimers();
    try {
      let acknowledge!: (acknowledgment: { canceled: boolean }) => void;
      const cancellation = new Promise<{ canceled: boolean }>((resolve) => {
        acknowledge = resolve;
      });
      const result = confirmQuitResumeCancellation(() => cancellation);
      await vi.advanceTimersByTimeAsync(QUIT_RESUME_PREPARE_TIMEOUT_MS);
      await expect(result).resolves.toBe(false);
      acknowledge({ canceled: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for every running chat to acknowledge its stop command", async () => {
    let acknowledgeSecond!: () => void;
    const pendingStop = new Promise<void>((resolve) => {
      acknowledgeSecond = resolve;
    });
    const dispatchInterrupt = vi.fn((id: string) =>
      id === "second" ? pendingStop : Promise.resolve(),
    );
    const records = stopRunningChatsForQuit({
      chats: [{ id: "first" }, { id: "second" }],
      dispatchInterrupt,
    });
    const settled = vi.fn();
    void records.then(settled);
    await Promise.resolve();
    expect(dispatchInterrupt.mock.calls).toEqual([["first"], ["second"]]);
    expect(settled).not.toHaveBeenCalled();
    acknowledgeSecond();
    await expect(records).resolves.toBe(true);
  });

  it("reports an unacknowledged stop at the bounded deadline", async () => {
    vi.useFakeTimers();
    try {
      const records = stopRunningChatsForQuit({
        chats: [{ id: "pending" }],
        dispatchInterrupt: () => new Promise(() => {}),
      });
      await vi.advanceTimersByTimeAsync(QUIT_RESUME_PREPARE_TIMEOUT_MS);
      await expect(records).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats running, connecting, and live-tail chats as in progress", () => {
    expect(isRunningChatForQuit({ session: { status: "running" } })).toBe(true);
    expect(isRunningChatForQuit({ session: { status: "connecting" } })).toBe(true);
    expect(isRunningChatForQuit({ hasLiveTailWork: true, session: { status: "ready" } })).toBe(
      true,
    );
    expect(isRunningChatForQuit({ session: { status: "ready" } })).toBe(false);
    expect(isRunningChatForQuit({ session: null })).toBe(false);
  });

  it("lists sidebar and session-only running chats without duplicates", () => {
    const chats = listRunningChatsFromDesktopStore({
      sidebarThreadSummaryById: {
        a: { id: "a", title: "Sidebar running", session: { status: "running" } },
        idle: { id: "idle", title: "Idle", session: { status: "ready" } },
      },
      threadSessionById: {
        a: { status: "running" },
        b: { status: "connecting" },
        idle: { status: "ready" },
      },
      threadShellById: {
        b: { title: "Session-only connecting" },
      },
    });

    expect(chats).toEqual([
      { id: "b", title: "Session-only connecting" },
      { id: "a", title: "Sidebar running" },
    ]);
  });

  it("reports a rejected interrupt receipt", async () => {
    await expect(
      stopRunningChatsForQuit({
        chats: [{ id: "a" }],
        dispatchInterrupt: async () => {
          throw new Error("rpc failed");
        },
      }),
    ).resolves.toBe(false);
  });

  it("lets the server record and interrupt when resume is requested", async () => {
    const prepared: ReadonlyArray<string>[] = [];
    const interrupted: string[] = [];

    await expect(
      stopRunningChatsForQuit({
        chats: [{ id: "a" }, { id: "b" }],
        dispatchInterrupt: (threadId) => {
          interrupted.push(threadId);
        },
        resume: {
          prepare: async (threadIds) => {
            prepared.push(threadIds);
          },
        },
      }),
    ).resolves.toBe(true);

    expect(prepared).toEqual([["a", "b"]]);
    expect(interrupted).toEqual([]);
  });

  it("falls back to plain interrupts when recording fails", async () => {
    const interrupted: string[] = [];

    await expect(
      stopRunningChatsForQuit({
        chats: [{ id: "a" }],
        dispatchInterrupt: (threadId) => {
          interrupted.push(threadId);
        },
        resume: {
          prepare: async () => {
            throw new Error("rpc failed");
          },
        },
      }),
    ).resolves.toBe(true);

    expect(interrupted).toEqual(["a"]);
  });

  it("waits for the fallback receipt when resume preparation is rejected", async () => {
    let acknowledgeStop!: () => void;
    const stop = new Promise<void>((resolve) => {
      acknowledgeStop = resolve;
    });
    let markFallbackStarted!: () => void;
    const fallbackStarted = new Promise<void>((resolve) => {
      markFallbackStarted = resolve;
    });
    const result = stopRunningChatsForQuit({
      chats: [{ id: "a" }],
      dispatchInterrupt: () => {
        markFallbackStarted();
        return stop;
      },
      resume: {
        prepare: () => Promise.reject(new Error("Resume record was rejected")),
      },
    });

    await fallbackStarted;
    const pending = Symbol("pending");
    expect(await Promise.race([result, Promise.resolve(pending)])).toBe(pending);
    acknowledgeStop();
    await expect(result).resolves.toBe(true);
  });

  it("bounds how long a timed-out resume preparation and unacknowledged fallback can wait", async () => {
    vi.useFakeTimers();
    try {
      const dispatchInterrupt = vi.fn(() => new Promise(() => {}));
      const prepare = vi.fn(() => new Promise(() => {}));
      const result = stopRunningChatsForQuit({
        chats: [{ id: "a" }],
        dispatchInterrupt,
        resume: { prepare, timeoutMs: 5 },
      });
      const settled = vi.fn();
      void result.then(settled);
      await vi.advanceTimersByTimeAsync(4);
      expect(prepare).toHaveBeenCalledExactlyOnceWith(["a"]);
      expect(dispatchInterrupt).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(dispatchInterrupt).toHaveBeenCalledExactlyOnceWith("a");
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(QUIT_RESUME_PREPARE_TIMEOUT_MS);
      await expect(result).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("survives an interrupt dispatcher that throws synchronously", async () => {
    await expect(
      stopRunningChatsForQuit({
        chats: [{ id: "a" }],
        dispatchInterrupt: () => {
          throw new Error("sync failure");
        },
      }),
    ).resolves.toBe(false);
  });

  it("skips recording entirely when there is nothing running", async () => {
    let prepared = false;
    await expect(
      stopRunningChatsForQuit({
        chats: [],
        dispatchInterrupt: () => {},
        resume: {
          prepare: async () => {
            prepared = true;
          },
        },
      }),
    ).resolves.toBe(true);
    expect(prepared).toBe(false);
  });
});
