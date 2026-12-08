import { describe, expect, it, vi } from "vitest";

import type {
  CapturedProcess,
  CapturedProcessTree,
  ProcessTreeKiller,
  TerminalKillSignal,
} from "../terminal/processTreeKiller";
import {
  ProviderProcessExitUnprovenError,
  teardownProviderProcessTree,
} from "./supervisedProcessTeardown";
import { defaultProcessTreeKiller } from "../platform/processTreeController";
import type { TeardownProcessChildrenSnapshotObserver } from "../platform/windowsProcessSnapshot";

function deterministicClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (milliseconds: number) => {
      now += milliseconds;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("teardownProviderProcessTree", () => {
  it("borrows the runtime observer for fresh Windows capture, liveness, and exit proof", async () => {
    const rootExit = deferred<void>();
    let current = new Map([
      [0, [{ pid: 91, command: "provider.exe", startedAt: "root-start" }]],
      [91, [{ pid: 92, command: "worker.exe", startedAt: "worker-start" }]],
    ]);
    const observer: TeardownProcessChildrenSnapshotObserver = {
      capture: vi.fn(async () => current),
      captureWithin: vi.fn(async () => current),
      retryDelayMs: () => 0,
      dispose: vi.fn(),
    };
    const signal = vi.spyOn(defaultProcessTreeKiller, "signal").mockImplementation(() => {
      current = new Map();
      rootExit.resolve(undefined);
    });
    try {
      const result = await teardownProviderProcessTree(
        { rootPid: 91, rootExited: rootExit.promise },
        { platform: "win32", windowsProcessSnapshotObserver: observer, ...deterministicClock() },
      );
      expect(result).toEqual({ escalated: false, signalErrors: [], capturedBeforeRootExit: true });
      expect(observer.captureWithin).toHaveBeenNthCalledWith(1, 3_000);
      expect(observer.captureWithin).toHaveBeenNthCalledWith(2, 250);
      expect(observer.captureWithin).toHaveBeenNthCalledWith(3, 1_500);
      expect(signal).toHaveBeenCalledWith(
        expect.objectContaining({
          signal: "SIGTERM",
          tree: expect.objectContaining({
            descendants: [{ pid: 92, command: "worker.exe", startedAt: "worker-start" }],
            captureComplete: true,
          }),
        }),
      );
      expect(observer.dispose).not.toHaveBeenCalled();
    } finally {
      signal.mockRestore();
      observer.dispose();
    }
  });

  it("keeps failed borrowed Windows snapshots unproven after the root exits", async () => {
    const observer: TeardownProcessChildrenSnapshotObserver = {
      capture: vi.fn(async () => null),
      captureWithin: vi.fn(async () => null),
      retryDelayMs: () => 0,
      dispose: vi.fn(),
    };
    const signal = vi.spyOn(defaultProcessTreeKiller, "signal").mockImplementation(() => {});
    try {
      const failure = await teardownProviderProcessTree(
        { rootPid: 91, rootExited: Promise.resolve(), termGraceMs: 5, forceExitMs: 5 },
        { platform: "win32", windowsProcessSnapshotObserver: observer, ...deterministicClock() },
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
      expect(failure).toMatchObject({
        rootExited: true,
        captureComplete: false,
        remainingDescendantPids: null,
      });
      expect(signal).toHaveBeenCalledTimes(2);
      for (const [input] of signal.mock.calls) expect(input.includeRootTree).toBe(false);
      expect(observer.dispose).not.toHaveBeenCalled();
    } finally {
      signal.mockRestore();
      observer.dispose();
    }
  });

  it.each(["linux", "win32"] as const)(
    "does not certify cleanup when the OS root is gone before its exit notification on %s",
    async (platform) => {
      const rootExit = deferred<void>();
      const tree: CapturedProcessTree = { descendants: [], captureComplete: true };
      const result = await teardownProviderProcessTree(
        { rootPid: 91, rootExited: rootExit.promise },
        {
          platform,
          isRootRunning: async () => false,
          processTreeKiller: {
            capture: () => tree,
            inspect: () => ({ verified: true, survivors: [] }),
            signal: () => rootExit.resolve(undefined),
          },
          ...deterministicClock(),
        },
      );
      expect(result.capturedBeforeRootExit).toBe(false);
    },
  );

  it("does not certify cleanup if the native liveness probe fails", async () => {
    const rootExit = deferred<void>();
    const result = await teardownProviderProcessTree(
      { rootPid: 91, rootExited: rootExit.promise },
      {
        isRootRunning: async () => {
          throw new Error("process table unavailable");
        },
        processTreeKiller: {
          capture: () => ({ descendants: [], captureComplete: true }),
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => rootExit.resolve(undefined),
        },
        ...deterministicClock(),
      },
    );
    expect(result.capturedBeforeRootExit).toBe(false);
  });

  it.each(["linux", "win32"] as const)(
    "does not certify a pre-exit capture when the root exits during the initial snapshot on %s",
    async (platform) => {
      const tree: CapturedProcessTree = { descendants: [], captureComplete: true };
      const captureStarted = deferred<void>();
      const capturedTree = deferred<CapturedProcessTree>();
      const rootExit = deferred<void>();
      const signals: Array<{ signal: TerminalKillSignal; includeRootTree: boolean | undefined }> =
        [];
      const clock = deterministicClock();

      const teardown = teardownProviderProcessTree(
        { rootPid: 91, rootExited: rootExit.promise, termGraceMs: 5, forceExitMs: 5, pollMs: 1 },
        {
          platform,
          captureProcessTree: async () => {
            captureStarted.resolve(undefined);
            return capturedTree.promise;
          },
          inspectProcessTree: async () => ({ verified: true, survivors: [] }),
          processTreeKiller: {
            capture: () => tree,
            signal: ({ signal, includeRootTree }) => signals.push({ signal, includeRootTree }),
          },
          ...clock,
        },
      );

      await captureStarted.promise;
      rootExit.resolve(undefined);
      await Promise.resolve();
      capturedTree.resolve(tree);

      await expect(teardown).resolves.toEqual({
        escalated: false,
        signalErrors: [],
        capturedBeforeRootExit: false,
      });
      expect(signals).toEqual([{ signal: "SIGTERM", includeRootTree: false }]);
    },
  );

  it("does not certify an empty PPID snapshot collected after root exit", async () => {
    // An orphan can still run under init even though PPID traversal from the
    // former provider root returns an empty, complete snapshot.
    const tree: CapturedProcessTree = { descendants: [], captureComplete: true };
    const result = await teardownProviderProcessTree(
      { rootPid: 91, rootExited: Promise.resolve() },
      {
        platform: "linux",
        processTreeKiller: {
          capture: () => tree,
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        ...deterministicClock(),
      },
    );
    expect(result.capturedBeforeRootExit).toBe(false);
  });

  it("verifies retained pre-exit descendants when the snapshot is collected after root exit", async () => {
    const retained: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    const live: CapturedProcessTree = { descendants: [], captureComplete: true };
    const inspected: Array<CapturedProcessTree> = [];
    const result = await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipSnapshot: { descendants: [retained], captureComplete: true },
      },
      {
        platform: "linux",
        processTreeKiller: {
          capture: () => live,
          inspect: (tree) => {
            inspected.push(tree);
            return { verified: true, survivors: [] };
          },
          signal: () => undefined,
        },
        ...deterministicClock(),
      },
    );
    // The late live snapshot is empty, but the retained identity is verified
    // against the current process table before any signal is sent.
    expect(inspected[0]?.descendants).toEqual([retained]);
    expect(result).toEqual({
      escalated: false,
      signalErrors: [],
      capturedBeforeRootExit: false,
      ownershipSnapshotUsed: true,
      lateOwnershipVerified: true,
    });
  });

  it("does not certify a late snapshot when the ownership snapshot is incomplete", async () => {
    const retained: CapturedProcess = { pid: 92, command: "worker" };
    const live: CapturedProcessTree = { descendants: [], captureComplete: true };
    await expect(
      teardownProviderProcessTree(
        {
          rootPid: 91,
          rootExited: Promise.resolve(),
          ownershipSnapshot: { descendants: [retained], captureComplete: false },
        },
        {
          platform: "linux",
          processTreeKiller: {
            capture: () => live,
            inspect: () => ({ verified: true, survivors: [] }),
            signal: () => undefined,
          },
          ...deterministicClock(),
        },
      ),
    ).rejects.toBeInstanceOf(ProviderProcessExitUnprovenError);
  });

  it("does not signal a retained PID whose identity was reused", async () => {
    const retained: CapturedProcess = { pid: 92, command: "worker", startedAt: "old-start" };
    const live: CapturedProcessTree = { descendants: [], captureComplete: true };
    const current = new Map<number, CapturedProcess>([
      [92, { pid: 92, command: "unrelated", startedAt: "new-start" }],
    ]);
    const signaled: Array<CapturedProcessTree> = [];
    await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipSnapshot: { descendants: [retained], captureComplete: true },
      },
      {
        platform: "linux",
        processTreeKiller: {
          capture: () => live,
          inspect: (tree) => ({
            verified: true,
            survivors: tree.descendants.filter(
              (process) => current.get(process.pid)?.startedAt === process.startedAt,
            ),
          }),
          signal: ({ tree }) => {
            signaled.push(tree);
          },
        },
        ...deterministicClock(),
      },
    );
    // The captured start time no longer matches, so pid 92 is never signaled.
    expect(signaled[0]?.descendants).toEqual([]);
  });

  it("keeps captured descendants and reports an unproven stop when root ownership is lost", async () => {
    const child: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    const tree: CapturedProcessTree = { descendants: [child], captureComplete: true };
    const signaled: Array<CapturedProcessTree> = [];
    const failure = await teardownProviderProcessTree(
      { rootPid: 91, rootExited: Promise.resolve(), termGraceMs: 5, forceExitMs: 5, pollMs: 1 },
      {
        platform: "linux",
        isRootRunning: async () => false,
        processTreeKiller: {
          capture: () => tree,
          inspect: (candidate) => ({ verified: true, survivors: [...candidate.descendants] }),
          signal: ({ tree: signaledTree }) => {
            signaled.push(signaledTree);
          },
        },
        ...deterministicClock(),
      },
    ).catch((error: unknown) => error);
    // Descendants the scan found are still inspected and signalled, but lost
    // ownership means the stop is never reported as proven.
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(signaled[0]?.descendants).toEqual([child]);
  });

  it("does not signal descendants captured from a reused root PID", async () => {
    const retained: CapturedProcess = { pid: 92, command: "worker", startedAt: "old-start" };
    const reusedLive: CapturedProcess = { pid: 93, command: "unrelated", startedAt: "new-start" };
    const current = new Map<number, CapturedProcess>([
      [92, { pid: 92, command: "unrelated-worker", startedAt: "reused-start" }],
      [93, reusedLive],
    ]);
    const signaled: Array<CapturedProcessTree> = [];
    await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipSnapshot: { descendants: [retained], captureComplete: true },
      },
      {
        platform: "linux",
        processTreeKiller: {
          // The root PID was reused: this tree belongs to an unrelated process.
          capture: () => ({
            descendants: [reusedLive],
            captureComplete: true,
            root: { pid: 91, command: "unrelated-root", startedAt: "new-root-start" },
          }),
          inspect: (tree) => ({
            verified: true,
            survivors: tree.descendants.filter(
              (process) => current.get(process.pid)?.startedAt === process.startedAt,
            ),
          }),
          signal: ({ tree }) => {
            signaled.push(tree);
          },
        },
        ...deterministicClock(),
      },
    );
    // Only retained identities may be considered after root ownership is lost;
    // pid 93 was never owned by the original root.
    expect(signaled[0]?.descendants).toEqual([]);
  });

  it("signals the owned process group and proves it empty", async () => {
    const worker: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    let groupAlive = true;
    const groupSignals: TerminalKillSignal[] = [];
    const result = await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipGroupPid: 91,
        ownershipSnapshot: { descendants: [worker], captureComplete: true },
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 1,
      },
      {
        platform: "linux",
        processTreeKiller: {
          capture: () => ({ descendants: [], captureComplete: true }),
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        captureProcessGroup: async () => ({ descendants: [worker], captureComplete: true }),
        isProcessGroupRunning: () => groupAlive,
        signalProcessGroup: (_groupPid, signal) => {
          groupSignals.push(signal);
          groupAlive = false;
          return null;
        },
        ...deterministicClock(),
      },
    );
    // The kernel group covers reparented workers, so its emptiness is proof.
    expect(groupSignals).toEqual(["SIGTERM"]);
    expect(result).toMatchObject({ capturedBeforeRootExit: false, ownershipGroupUsed: true });
  });

  it("recovers from an incomplete startup scan once the owned group is empty", async () => {
    const worker: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    let groupAlive = true;
    const result = await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipGroupPid: 91,
        // The launch scan failed, but it still retained this identity.
        ownershipSnapshot: { descendants: [worker], captureComplete: false },
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 1,
      },
      {
        platform: "linux",
        processTreeKiller: {
          capture: () => ({ descendants: [], captureComplete: true }),
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        captureProcessGroup: async () => ({
          descendants: [worker],
          captureComplete: true,
        }),
        isProcessGroupRunning: () => groupAlive,
        signalProcessGroup: () => {
          groupAlive = false;
          return null;
        },
        ...deterministicClock(),
      },
    );
    // The failed scan is history; an emptied owned group is fresh proof.
    expect(result).toMatchObject({ ownershipGroupUsed: true });
  });

  it("does not signal a process group that no retained identity matches", async () => {
    const worker: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    const groupSignals: TerminalKillSignal[] = [];
    const failure = await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipGroupPid: 91,
        ownershipSnapshot: { descendants: [worker], captureComplete: true },
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 1,
      },
      {
        platform: "linux",
        processTreeKiller: {
          capture: () => ({
            descendants: [],
            captureComplete: true,
            root: { pid: 91, command: "unrelated-root", startedAt: "new-root-start" },
          }),
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        // The stored numeric group id now belongs to an unrelated process.
        captureProcessGroup: async () => ({
          descendants: [{ pid: 555, command: "unrelated", startedAt: "new-start" }],
          captureComplete: true,
        }),
        isProcessGroupRunning: () => true,
        signalProcessGroup: (_groupPid, signal) => {
          groupSignals.push(signal);
          return null;
        },
        ...deterministicClock(),
      },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(groupSignals).toEqual([]);
  });

  it("verifies a Windows late scan only for the recorded root identity", async () => {
    const retainedRoot: CapturedProcess = {
      pid: 91,
      command: "provider.exe",
      startedAt: "root-start",
    };
    const run = (lateRoot: CapturedProcess | undefined) =>
      teardownProviderProcessTree(
        {
          rootPid: 91,
          rootExited: Promise.resolve(),
          ownershipSnapshot: {
            descendants: [],
            captureComplete: true,
            root: retainedRoot,
          },
          termGraceMs: 5,
          forceExitMs: 5,
          pollMs: 1,
        },
        {
          platform: "win32",
          isRootRunning: async () => false,
          processTreeKiller: {
            capture: () => ({
              descendants: [],
              captureComplete: true,
              ...(lateRoot !== undefined ? { root: lateRoot } : {}),
            }),
            inspect: () => ({ verified: true, survivors: [] }),
            signal: () => undefined,
          },
          ...deterministicClock(),
        },
      );

    // The root PID is free or still the recorded process: the late scan is usable.
    await expect(run(undefined)).resolves.toMatchObject({ lateOwnershipVerified: true });
    await expect(run(retainedRoot)).resolves.toMatchObject({ lateOwnershipVerified: true });
    // A reused root PID means the late scan describes an unrelated tree.
    await expect(
      run({ pid: 91, command: "unrelated.exe", startedAt: "new-start" }),
    ).resolves.not.toMatchObject({ lateOwnershipVerified: true });
  });

  it("keeps the last captured identities when exit inspection is unverified", async () => {
    const worker: CapturedProcess = { pid: 922, command: "provider-worker" };
    const tree: CapturedProcessTree = { descendants: [worker], captureComplete: true };
    let resolveRootExit: (() => void) | undefined;
    const rootExited = new Promise<void>((resolve) => {
      resolveRootExit = resolve;
    });

    const failure = await teardownProviderProcessTree(
      { rootPid: 921, rootExited, termGraceMs: 5, forceExitMs: 5, pollMs: 1 },
      {
        isRootRunning: async () => true,
        processTreeKiller: {
          capture: () => tree,
          inspect: () => ({ verified: false, survivors: [] }),
          signal: () => resolveRootExit?.(),
        },
        ...deterministicClock(),
      },
    ).catch((error: unknown) => error);

    // Proof stays failed, but the retry must still check the captured worker.
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(failure).toMatchObject({ remainingDescendants: [worker] });
  });

  it("revalidates process-group ownership before SIGKILL", async () => {
    const worker: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    const unrelated: CapturedProcess = { pid: 93, command: "unrelated", startedAt: "new-start" };
    let groupCaptures = 0;
    // The stored group id still matched at the first signal, not at escalation.
    let rootOccupied = true;
    const groupSignals: TerminalKillSignal[] = [];
    await expect(
      teardownProviderProcessTree(
        {
          rootPid: 91,
          rootExited: Promise.resolve(),
          ownershipGroupPid: 91,
          ownershipSnapshot: { descendants: [worker], captureComplete: true },
          termGraceMs: 5,
          forceExitMs: 5,
          pollMs: 1,
        },
        {
          platform: "linux",
          processTreeKiller: {
            capture: () => ({ descendants: [], captureComplete: true }),
            // A tool outside the group keeps the tree unproven, forcing escalation.
            inspect: () => ({
              verified: true,
              survivors: [{ pid: 94, command: "escaped-tool" }],
            }),
            signal: () => undefined,
          },
          captureProcessGroup: async () => {
            groupCaptures += 1;
            return {
              // Verified at the first signal, replaced at revalidation.
              descendants: groupCaptures <= 2 ? [worker] : [unrelated],
              captureComplete: true,
            };
          },
          isProcessGroupRunning: () => true,
          signalProcessGroup: (_groupPid, signal) => {
            groupSignals.push(signal);
            rootOccupied = true;
            return null;
          },
          ...deterministicClock(),
        },
      ),
    ).rejects.toBeInstanceOf(ProviderProcessExitUnprovenError);
    // The group no longer matches its retained identity, so SIGKILL is skipped.
    expect(groupSignals).toEqual(["SIGTERM"]);
  });

  it("does not signal a process group when root liveness is unknown", async () => {
    const worker: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    const groupSignals: TerminalKillSignal[] = [];
    const failure = await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipGroupPid: 91,
        ownershipSnapshot: { descendants: [worker], captureComplete: true },
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 1,
      },
      {
        platform: "linux",
        // A failed query is not evidence that the PID is free.
        processTreeKiller: {
          capture: () => ({ descendants: [], captureComplete: true }),
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        captureProcessGroup: async () => ({
          descendants: [{ pid: 555, command: "unrelated", startedAt: "new-start" }],
          captureComplete: true,
        }),
        isProcessGroupRunning: () => true,
        signalProcessGroup: (_groupPid, signal) => {
          groupSignals.push(signal);
          return null;
        },
        ...deterministicClock(),
      },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(groupSignals).toEqual([]);
  });

  it("checks retained descendants when the root is still alive", async () => {
    const worker: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    const signaled: Array<CapturedProcessTree> = [];
    const failure = await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: new Promise(() => undefined),
        ownershipSnapshot: { descendants: [worker], captureComplete: true },
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 1,
      },
      {
        platform: "linux",
        isRootRunning: async () => true,
        processTreeKiller: {
          // The live parent scan cannot see the worker that escaped the tree.
          capture: () => ({ descendants: [], captureComplete: true }),
          inspect: (tree) => ({ verified: true, survivors: tree.descendants }),
          signal: ({ tree }) => {
            signaled.push(tree);
          },
        },
        ...deterministicClock(),
      },
    ).catch((error: unknown) => error);
    // The retained identity is revalidated and signalled even for a live root.
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(signaled[0]?.descendants).toEqual([worker]);
  });

  it("retains group members before the first signal for SIGKILL", async () => {
    const worker: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    let rootExitedResolve!: () => void;
    const rootExited = new Promise<void>((resolve) => {
      rootExitedResolve = resolve;
    });
    const groupSignals: TerminalKillSignal[] = [];
    await expect(
      teardownProviderProcessTree(
        {
          rootPid: 91,
          rootExited,
          ownershipGroupPid: 91,
          termGraceMs: 5,
          forceExitMs: 5,
          pollMs: 1,
        },
        {
          platform: "linux",
          processTreeKiller: {
            capture: () => ({ descendants: [], captureComplete: true }),
            inspect: () => ({ verified: true, survivors: [] }),
            signal: () => undefined,
          },
          captureProcessGroup: async () => ({ descendants: [worker], captureComplete: true }),
          isProcessGroupRunning: () => true,
          signalProcessGroup: (_groupPid, signal) => {
            groupSignals.push(signal);
            if (signal === "SIGTERM") rootExitedResolve();
            return null;
          },
          ...deterministicClock(),
        },
      ),
    ).rejects.toBeInstanceOf(ProviderProcessExitUnprovenError);
    // The member captured before TERM authorizes the escalation.
    expect(groupSignals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("does not signal a group whose ownership changed before SIGTERM", async () => {
    const worker: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    const unrelated: CapturedProcess = { pid: 93, command: "unrelated", startedAt: "new-start" };
    let captures = 0;
    const groupSignals: TerminalKillSignal[] = [];
    const failure = await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipGroupPid: 91,
        ownershipSnapshot: { descendants: [worker], captureComplete: true },
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 1,
      },
      {
        platform: "linux",
        processTreeKiller: {
          capture: () => ({ descendants: [], captureComplete: true }),
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        captureProcessGroup: async () => {
          captures += 1;
          return {
            // Matches at the ownership check, replaced by the pre-TERM scan.
            descendants: captures === 1 ? [worker] : [unrelated],
            captureComplete: true,
          };
        },
        isProcessGroupRunning: () => true,
        signalProcessGroup: (_groupPid, signal) => {
          groupSignals.push(signal);
          return null;
        },
        ...deterministicClock(),
      },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(groupSignals).toEqual([]);
  });

  it("carries verified group members into the retry error", async () => {
    const worker: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    let captures = 0;
    let rootExitedResolve!: () => void;
    const rootExited = new Promise<void>((resolve) => {
      rootExitedResolve = resolve;
    });
    const failure = await teardownProviderProcessTree(
      { rootPid: 91, rootExited, ownershipGroupPid: 91, termGraceMs: 5, forceExitMs: 5, pollMs: 1 },
      {
        platform: "linux",
        isRootRunning: async () => true,
        processTreeKiller: {
          capture: () => ({ descendants: [], captureComplete: true }),
          inspect: () => ({ verified: false, survivors: [] }),
          signal: () => undefined,
        },
        captureProcessGroup: async () => {
          captures += 1;
          return captures === 1
            ? { descendants: [worker], captureComplete: true }
            : { descendants: [], captureComplete: false };
        },
        isProcessGroupRunning: () => true,
        signalProcessGroup: (_groupPid, signal) => {
          if (signal === "SIGTERM") rootExitedResolve();
          return null;
        },
        ...deterministicClock(),
      },
    ).catch((error: unknown) => error);
    // The escalation scan failed, but the member verified before TERM is kept.
    expect(failure).toMatchObject({ remainingDescendants: [worker] });
  });

  it("treats a zombie-only process group as gone", async () => {
    const result = await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipGroupPid: 91,
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 1,
      },
      {
        platform: "linux",
        processTreeKiller: {
          capture: () => ({ descendants: [], captureComplete: true }),
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        // The kernel still answers for zombies; the state scan has no live member.
        isProcessGroupRunning: () => true,
        captureProcessGroup: async () => ({ descendants: [], captureComplete: true }),
        signalProcessGroup: () => null,
        ...deterministicClock(),
      },
    );
    expect(result).toMatchObject({ ownershipGroupUsed: true });
  });

  it("does not signal a group member it never owned", async () => {
    const lateWorker: CapturedProcess = {
      pid: 95,
      command: "tool-worker",
      startedAt: "worker-start",
    };
    const groupSignals: TerminalKillSignal[] = [];
    const failure = await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipGroupPid: 91,
        ownershipSnapshot: { descendants: [], captureComplete: true },
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 1,
      },
      {
        platform: "linux",
        isRootRunning: async () => false,
        processTreeKiller: {
          capture: () => ({ descendants: [], captureComplete: true }),
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        captureProcessGroup: async () => ({
          descendants: [lateWorker],
          captureComplete: true,
        }),
        isProcessGroupRunning: () => true,
        signalProcessGroup: (_groupPid, signal) => {
          groupSignals.push(signal);
          return null;
        },
        ...deterministicClock(),
      },
    ).catch((error: unknown) => error);
    // No retained identity matches, so the leaderless group is not ours to kill.
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(groupSignals).toEqual([]);
  });

  it("does not prove exit while the owned process group still runs", async () => {
    const failure = await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipGroupPid: 91,
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 1,
      },
      {
        platform: "linux",
        processTreeKiller: {
          capture: () => ({ descendants: [], captureComplete: true }),
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        captureProcessGroup: async () => ({
          descendants: [{ pid: 93, command: "worker", startedAt: "worker-start" }],
          captureComplete: true,
        }),
        isProcessGroupRunning: () => true,
        signalProcessGroup: () => null,
        ...deterministicClock(),
      },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
  });

  it("verifies retained identities when the late capture fails but keeps the stop unproven", async () => {
    const retained: CapturedProcess = { pid: 92, command: "worker", startedAt: "worker-start" };
    const signaled: Array<CapturedProcessTree> = [];
    const failure = await teardownProviderProcessTree(
      {
        rootPid: 91,
        rootExited: Promise.resolve(),
        ownershipSnapshot: { descendants: [retained], captureComplete: true },
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 1,
      },
      {
        platform: "linux",
        captureProcessTree: async () => ({
          descendants: [],
          captureComplete: false,
          captureError: "ps failed",
        }),
        inspectProcessTree: async (tree) =>
          tree.captureComplete === false
            ? { verified: false, survivors: [...tree.descendants] }
            : { verified: true, survivors: [retained] },
        processTreeKiller: {
          capture: () => ({ descendants: [], captureComplete: true }),
          signal: ({ tree }) => {
            signaled.push(tree);
          },
        },
        isRootRunning: async () => false,
        ...deterministicClock(),
      },
    ).catch((error: unknown) => error);
    // The failed late scan keeps the overall proof unproven, but the retained
    // identity is still verified and handed to cleanup.
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(signaled[0]?.descendants).toEqual([retained]);
  });

  it("escalates ignored TERM and returns only after root and descendants prove exit", async () => {
    const tree: CapturedProcessTree = {
      descendants: [{ pid: 102, command: "provider-worker" }],
      captureComplete: true,
    };
    const runningDescendants = new Map<number, CapturedProcess>([[102, tree.descendants[0]!]]);
    const signals: Array<{ signal: TerminalKillSignal; includeRootTree: boolean | undefined }> = [];
    let resolveRootExit: (() => void) | undefined;
    const rootExited = new Promise<void>((resolve) => {
      resolveRootExit = resolve;
    });
    const processTreeKiller: ProcessTreeKiller = {
      capture: () => tree,
      inspect: () => ({ verified: true, survivors: [...runningDescendants.values()] }),
      signal: ({ signal, includeRootTree }) => {
        signals.push({ signal, includeRootTree });
        if (signal === "SIGKILL") {
          runningDescendants.clear();
          resolveRootExit?.();
        }
      },
    };
    const clock = deterministicClock();

    await expect(
      teardownProviderProcessTree(
        { rootPid: 101, rootExited, termGraceMs: 10, forceExitMs: 10, pollMs: 5 },
        {
          isRootRunning: async () => true,
          processTreeKiller,
          ...clock,
        },
      ),
    ).resolves.toEqual({ escalated: true, signalErrors: [], capturedBeforeRootExit: true });
    expect(signals).toEqual([
      { signal: "SIGTERM", includeRootTree: true },
      { signal: "SIGKILL", includeRootTree: true },
    ]);
  });

  it("force-kills captured descendants without re-signalling a root that exited after TERM", async () => {
    const tree: CapturedProcessTree = {
      descendants: [{ pid: 202, command: "provider-grandchild" }],
      captureComplete: true,
    };
    let descendantsRunning = true;
    let resolveRootExit: (() => void) | undefined;
    const rootExited = new Promise<void>((resolve) => {
      resolveRootExit = resolve;
    });
    const signals: Array<{ signal: TerminalKillSignal; includeRootTree: boolean | undefined }> = [];
    const processTreeKiller: ProcessTreeKiller = {
      capture: () => tree,
      inspect: () => ({
        verified: true,
        survivors: descendantsRunning ? tree.descendants : [],
      }),
      signal: ({ signal, includeRootTree }) => {
        signals.push({ signal, includeRootTree });
        if (signal === "SIGTERM") resolveRootExit?.();
        if (signal === "SIGKILL") descendantsRunning = false;
      },
    };
    const clock = deterministicClock();

    await expect(
      teardownProviderProcessTree(
        { rootPid: 201, rootExited, termGraceMs: 10, forceExitMs: 10, pollMs: 5 },
        {
          isRootRunning: async () => true,
          processTreeKiller,
          ...clock,
        },
      ),
    ).resolves.toEqual({ escalated: true, signalErrors: [], capturedBeforeRootExit: true });
    expect(signals.at(-1)).toEqual({ signal: "SIGKILL", includeRootTree: false });
  });

  it("re-verifies Windows descendants before force and signals only current identities", async () => {
    const child: CapturedProcess = {
      pid: 802,
      command: "provider-child.exe",
      startedAt: "20260901100000.000000+000",
    };
    const grandchild: CapturedProcess = {
      pid: 803,
      command: "provider-grandchild.exe",
      startedAt: "20260901100001.000000+000",
    };
    const tree: CapturedProcessTree = {
      descendants: [child, grandchild],
      captureComplete: true,
    };
    let descendantsRunning = true;
    let resolveRootExit: (() => void) | undefined;
    const rootExited = new Promise<void>((resolve) => {
      resolveRootExit = resolve;
    });
    const signals: Array<{
      signal: TerminalKillSignal;
      includeRootTree: boolean | undefined;
      verifiedDescendants: boolean | undefined;
      descendants: ReadonlyArray<CapturedProcess>;
    }> = [];
    const processTreeKiller: ProcessTreeKiller = {
      capture: () => tree,
      signal: ({ signal, includeRootTree, verifiedDescendants, tree: signalTree }) => {
        signals.push({
          signal,
          includeRootTree,
          verifiedDescendants,
          descendants: [...signalTree.descendants],
        });
        if (signal === "SIGTERM") resolveRootExit?.();
        if (signal === "SIGKILL") descendantsRunning = false;
      },
    };
    const clock = deterministicClock();

    await expect(
      teardownProviderProcessTree(
        { rootPid: 801, rootExited, termGraceMs: 5, forceExitMs: 5, pollMs: 5 },
        {
          platform: "win32",
          isRootRunning: async () => true,
          processTreeKiller,
          captureProcessTree: async () => tree,
          inspectProcessTree: async () => ({
            verified: true,
            // The child PID was reused during the grace period; only the
            // original grandchild still matches its CIM creation identity.
            survivors: descendantsRunning ? [grandchild] : [],
          }),
          ...clock,
        },
      ),
    ).resolves.toEqual({ escalated: true, signalErrors: [], capturedBeforeRootExit: true });

    expect(signals.at(-1)).toEqual({
      signal: "SIGKILL",
      includeRootTree: false,
      verifiedDescendants: true,
      descendants: [grandchild],
    });
  });

  it("does not accept root exit as descendant proof when the snapshot failed", async () => {
    const tree: CapturedProcessTree = {
      descendants: [],
      captureComplete: false,
      captureError: "ENOENT: spawn ps",
    };
    const signals: Array<{ signal: TerminalKillSignal; includeRootTree: boolean | undefined }> = [];
    const clock = deterministicClock();

    const failure = await teardownProviderProcessTree(
      {
        rootPid: 401,
        rootExited: Promise.resolve(),
        termGraceMs: 10,
        forceExitMs: 10,
        pollMs: 5,
      },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => ({ verified: true, survivors: [] }),
          signal: ({ signal, includeRootTree }) => signals.push({ signal, includeRootTree }),
        },
        ...clock,
      },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(failure).toMatchObject({
      rootPid: 401,
      rootExited: true,
      captureComplete: false,
      remainingDescendantPids: null,
      message: expect.stringContaining("process snapshot failed: ENOENT: spawn ps"),
    });
    expect(signals).toEqual([
      { signal: "SIGTERM", includeRootTree: false },
      { signal: "SIGKILL", includeRootTree: false },
    ]);
  });

  it("still fails closed on an incomplete snapshot when the root never proves exit", async () => {
    const tree: CapturedProcessTree = { descendants: [], captureComplete: false };
    const clock = deterministicClock();

    const failure = await teardownProviderProcessTree(
      { rootPid: 501, rootExited: new Promise(() => undefined), termGraceMs: 5, forceExitMs: 5 },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        ...clock,
      },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(failure).toMatchObject({ rootPid: 501, rootExited: false, captureComplete: false });
  });

  it("fails closed when forced termination cannot prove process-tree exit", async () => {
    const tree: CapturedProcessTree = {
      descendants: [{ pid: 302, command: "stuck-provider" }],
      captureComplete: true,
    };
    const clock = deterministicClock();

    const failure = await teardownProviderProcessTree(
      { rootPid: 301, rootExited: new Promise(() => undefined), termGraceMs: 5, forceExitMs: 5 },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => ({ verified: true, survivors: tree.descendants }),
          signal: () => undefined,
        },
        ...clock,
      },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(failure).toMatchObject({
      name: "ProviderProcessExitUnprovenError",
      rootPid: 301,
      rootExited: false,
      remainingDescendantPids: [302],
    });
  });

  it("does not scan descendants before the root proves exit", async () => {
    // Descendant identity cannot end the wait until the root has exited, so
    // scanning beforehand only blocks the event loop. Failure details can use
    // the already captured descendants without another process-table read.
    const tree: CapturedProcessTree = {
      descendants: [{ pid: 602, command: "stuck-provider" }],
      captureComplete: true,
    };
    let inspectCalls = 0;
    const clock = deterministicClock();

    const failure = await teardownProviderProcessTree(
      {
        rootPid: 601,
        rootExited: new Promise(() => undefined),
        termGraceMs: 500,
        forceExitMs: 500,
      },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => {
            inspectCalls += 1;
            return { verified: true, survivors: tree.descendants };
          },
          signal: () => undefined,
        },
        ...clock,
      },
    ).catch((error: unknown) => error);

    expect(inspectCalls).toBe(0);
    expect(failure).toMatchObject({ remainingDescendantPids: [602] });
  });

  it("throttles descendant scans instead of running one per poll", async () => {
    const tree: CapturedProcessTree = {
      descendants: [{ pid: 702, command: "provider-worker" }],
      captureComplete: true,
    };
    let inspectCalls = 0;
    let sleepCalls = 0;
    let resolveRootExit: (() => void) | undefined;
    const rootExited = new Promise<void>((resolve) => {
      resolveRootExit = resolve;
    });
    let now = 0;

    await teardownProviderProcessTree(
      {
        rootPid: 701,
        rootExited,
        termGraceMs: 1_000,
        forceExitMs: 1_000,
        pollMs: 25,
        inspectIntervalMs: 250,
      },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => {
            inspectCalls += 1;
            return { verified: true, survivors: tree.descendants };
          },
          signal: ({ signal }) => {
            if (signal === "SIGTERM") resolveRootExit?.();
          },
        },
        now: () => now,
        sleep: async (milliseconds: number) => {
          sleepCalls += 1;
          now += milliseconds;
        },
      },
    ).catch(() => undefined);

    // The root exits immediately, so every poll used to trigger its own `ps`.
    expect(sleepCalls).toBeGreaterThan(60);
    expect(inspectCalls).toBeLessThanOrEqual(sleepCalls / 4);
  });

  it("rechecks descendants after the final wait before reporting failure", async () => {
    const descendant = { pid: 902, command: "provider-worker" };
    const tree: CapturedProcessTree = {
      descendants: [descendant],
      captureComplete: true,
    };
    let descendantRunning = true;
    const signals: TerminalKillSignal[] = [];
    let now = 0;

    await expect(
      teardownProviderProcessTree(
        {
          rootPid: 901,
          rootExited: Promise.resolve(),
          termGraceMs: 5,
          forceExitMs: 5,
          pollMs: 5,
        },
        {
          processTreeKiller: {
            capture: () => tree,
            inspect: () => ({
              verified: true,
              survivors: descendantRunning ? [descendant] : [],
            }),
            signal: ({ signal }) => signals.push(signal),
          },
          now: () => now,
          sleep: async (milliseconds) => {
            descendantRunning = false;
            now += milliseconds;
          },
        },
      ),
    ).resolves.toEqual({ escalated: false, signalErrors: [], capturedBeforeRootExit: false });
    expect(signals).toEqual(["SIGTERM"]);
  });

  it("preserves the last verified survivors when the final recheck is unverified", async () => {
    const descendant = { pid: 912, command: "provider-worker" };
    const tree: CapturedProcessTree = {
      descendants: [descendant],
      captureComplete: true,
    };
    let inspectCalls = 0;
    let now = 0;

    const failure = await teardownProviderProcessTree(
      {
        rootPid: 911,
        rootExited: Promise.resolve(),
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 5,
      },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => {
            inspectCalls += 1;
            return inspectCalls % 2 === 1
              ? { verified: true, survivors: [descendant] }
              : { verified: false, survivors: [] };
          },
          signal: () => undefined,
        },
        now: () => now,
        sleep: async (milliseconds) => {
          now += milliseconds;
        },
      },
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({ remainingDescendantPids: [912] });
  });
});
