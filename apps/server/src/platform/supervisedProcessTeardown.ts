// FILE: supervisedProcessTeardown.ts
// Purpose: Owns graceful, forced, and verified teardown for provider/runtime process trees.
// Layer: Server platform runtime

import { Effect } from "effect";
import { didProcessFailToSpawn } from "@synara/shared/processRuntime";

import {
  captureProcessGroup,
  captureProcessTree,
  defaultProcessTreeKiller,
  inspectProcessTree,
  isProcessRunning,
  signalProcessTree,
  type CapturedProcess,
  type CapturedProcessTree,
  type CapturedProcessTreeInspection,
  type ProcessTreeKiller,
  type TerminalKillSignal,
} from "./processTreeController.ts";
import {
  createPreparedWindowsTeardownProcessSnapshotObserver,
  createWindowsTeardownProcessSnapshotObserver,
  type TeardownProcessChildrenSnapshotObserver,
} from "./windowsProcessSnapshot.ts";

const DEFAULT_TERM_GRACE_MS = 1_500;
const DEFAULT_FORCE_EXIT_MS = 1_500;
const DEFAULT_POLL_MS = 25;
const DEFAULT_INSPECT_INTERVAL_MS = 250;
const DEFAULT_WINDOWS_INITIAL_CAPTURE_MS = 3_000;
const FINAL_PROOF_INSPECTION_MAX_MS = 250;

export interface SupervisedProcessTeardownInput {
  readonly rootPid: number;
  /** Must resolve only after the owned root process has emitted its terminal exit. */
  readonly rootExited: Promise<unknown>;
  /**
   * Descendants observed while the root was still owned. A teardown that starts
   * after root exit cannot see reparented children, so these retained identities
   * extend the proof window instead of accepting an empty late snapshot.
   */
  readonly ownershipSnapshot?: CapturedProcessTree | undefined;
  /**
   * POSIX process-group id owned by the root (it was spawned as a group leader).
   * Group membership survives reparenting, so it covers the server's lifetime.
   */
  readonly ownershipGroupPid?: number | undefined;
  readonly termGraceMs?: number;
  readonly forceExitMs?: number;
  readonly pollMs?: number;
  readonly inspectIntervalMs?: number;
}

export interface ProcessExitHandle {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  once(event: "exit", listener: () => void): unknown;
  removeListener(event: "exit", listener: () => void): unknown;
}

export interface EffectProcessExitHandle {
  readonly pid: number;
  readonly exitCode: Effect.Effect<unknown, unknown>;
}

export interface SupervisedProcessTeardownResult {
  readonly escalated: boolean;
  readonly signalErrors: ReadonlyArray<Error>;
  /** Only true when the initial descendant snapshot completed before root exit. */
  readonly capturedBeforeRootExit?: boolean;
  /** True when retained pre-exit descendants were merged into a late snapshot. */
  readonly ownershipSnapshotUsed?: boolean;
  /** True when the owned process group was proven empty (lifetime ownership). */
  readonly ownershipGroupUsed?: boolean;
  /** True when a complete late Windows scan matched the recorded root identity. */
  readonly lateOwnershipVerified?: boolean;
}

export interface SupervisedProcessTeardownDependencies {
  readonly platform: NodeJS.Platform;
  /** Borrowed from the runtime owner, which disposes it after teardown settles. */
  readonly windowsProcessSnapshotObserver: TeardownProcessChildrenSnapshotObserver;
  readonly processTreeKiller: ProcessTreeKiller;
  readonly captureProcessTree: (rootPid: number) => Promise<CapturedProcessTree>;
  readonly inspectProcessTree: (
    tree: CapturedProcessTree,
  ) => Promise<CapturedProcessTreeInspection>;
  /** Fresh native liveness observation, taken after the descendant snapshot. */
  readonly isRootRunning: (rootPid: number) => Promise<boolean>;
  /** Enumerates POSIX process-group members with identities for reuse checks. */
  readonly captureProcessGroup: (groupPid: number) => Promise<CapturedProcessTree>;
  /** Kernel check: does the owned process group still have members? */
  readonly isProcessGroupRunning: (groupPid: number) => boolean;
  readonly signalProcessGroup: (groupPid: number, signal: TerminalKillSignal) => Error | null;
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

export interface ProviderProcessTeardownPreparationOptions {
  readonly teardownProcessTree?: typeof teardownProviderProcessTree;
  readonly createWindowsTeardownObserver?: () => TeardownProcessChildrenSnapshotObserver;
}

/** Owns platform preparation before process spawn until its teardown settles. */
export function prepareProviderProcessTeardown(
  options: ProviderProcessTeardownPreparationOptions = {},
  preparationTimeoutMs?: number,
): {
  readonly teardownProcessTree: typeof teardownProviderProcessTree;
  readonly waitUntilReady?: () => Promise<boolean>;
  /** Startup ownership scan through the prepared Windows observer, when one exists. */
  readonly captureOwnedProcessTree?: (
    rootPid: number,
    timeoutMs: number,
  ) => Promise<CapturedProcessTree>;
  readonly dispose: () => void;
} {
  // Injected teardown stays isolated unless its caller also supplies an
  // observer. Production Windows runtimes retain one prepared worker; other
  // platforms have no observer to start or dispose.
  const windowsObserver =
    process.platform === "win32" &&
    (options.teardownProcessTree === undefined ||
      options.createWindowsTeardownObserver !== undefined)
      ? options.createWindowsTeardownObserver
        ? options.createWindowsTeardownObserver()
        : createPreparedWindowsTeardownProcessSnapshotObserver(
            preparationTimeoutMs !== undefined ? { preparationTimeoutMs } : {},
          )
      : undefined;
  const teardown = options.teardownProcessTree ?? teardownProviderProcessTree;
  const waitUntilReady = windowsObserver?.waitUntilReady?.bind(windowsObserver);
  let disposed = false;
  return {
    ...(waitUntilReady ? { waitUntilReady } : {}),
    teardownProcessTree: windowsObserver
      ? (input) => teardown(input, { windowsProcessSnapshotObserver: windowsObserver })
      : teardown,
    ...(windowsObserver
      ? {
          captureOwnedProcessTree: (rootPid: number, timeoutMs: number) =>
            captureProcessTree(rootPid, {
              platform: "win32",
              captureWindowsChildren: () => windowsObserver.captureWithin(timeoutMs),
            }),
        }
      : {}),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      windowsObserver?.dispose();
    },
  };
}

export class ProviderProcessExitUnprovenError extends Error {
  readonly rootPid: number;
  readonly rootExited: boolean;
  readonly remainingDescendantPids: ReadonlyArray<number> | null;
  /** Last verified survivors, so a retry can check the same identities. */
  readonly remainingDescendants: ReadonlyArray<CapturedProcess> | null;
  readonly captureComplete: boolean;
  readonly captureError?: string | undefined;

  constructor(input: {
    readonly rootPid: number;
    readonly rootExited: boolean;
    readonly remainingDescendants: ReadonlyArray<CapturedProcess> | null;
    readonly captureComplete: boolean;
    readonly captureError?: string | undefined;
  }) {
    const remainingDescendantPids =
      input.remainingDescendants?.map((descendant) => descendant.pid) ?? null;
    const descendantDetail =
      remainingDescendantPids === null
        ? "descendant state could not be verified"
        : remainingDescendantPids.length > 0
          ? `descendants still running: ${remainingDescendantPids.join(", ")}`
          : "no captured descendants remain";
    const captureDetail =
      input.captureError === undefined ? "" : `; process snapshot failed: ${input.captureError}`;
    super(
      `Provider process tree ${input.rootPid} did not prove exit ` +
        `(rootExited=${String(input.rootExited)}, captureComplete=${String(input.captureComplete)}; ${descendantDetail}${captureDetail}).`,
    );
    this.name = "ProviderProcessExitUnprovenError";
    this.rootPid = input.rootPid;
    this.rootExited = input.rootExited;
    this.remainingDescendantPids = remainingDescendantPids;
    this.remainingDescendants = input.remainingDescendants;
    this.captureComplete = input.captureComplete;
    this.captureError = input.captureError;
  }
}

function positiveDuration(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * POSIX providers own a process group, so membership survives reparenting.
 * Windows keeps the attached launch its taskkill /T tree control depends on.
 */
export function ownsProviderProcessGroup(): boolean {
  return globalThis.process.platform !== "win32";
}

/** Kernel process-group liveness: ESRCH is the only evidence of an empty group. */
function isProcessGroupRunning(groupPid: number): boolean {
  try {
    globalThis.process.kill(-groupPid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function signalProcessGroup(groupPid: number, signal: TerminalKillSignal): Error | null {
  try {
    globalThis.process.kill(-groupPid, signal);
    return null;
  } catch (error) {
    const errno = error as NodeJS.ErrnoException;
    if (errno?.code === "ESRCH") return null;
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** Same process identity: pid, command, and the captured start time when known. */
function sameOwnedIdentity(expected: CapturedProcess, current: CapturedProcess): boolean {
  if (expected.pid !== current.pid || expected.command !== current.command) return false;
  return expected.startedAt === undefined || current.startedAt === expected.startedAt;
}

/** Union owned identities by pid; the newer observation wins for the same pid. */
function mergeOwnedIdentities(
  existing: ReadonlyArray<CapturedProcess>,
  extra: ReadonlyArray<CapturedProcess>,
): ReadonlyArray<CapturedProcess> {
  if (extra.length === 0) return existing;
  const merged = new Map(existing.map((process) => [process.pid, process]));
  for (const process of extra) merged.set(process.pid, process);
  return [...merged.values()];
}

function waitForOwnedProcessExit(process: ProcessExitHandle): Promise<void> {
  if (process.exitCode !== null || process.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const onExit = () => resolve();
    process.once("exit", onExit);
    if (process.exitCode !== null || process.signalCode !== null) {
      process.removeListener("exit", onExit);
      resolve();
    }
  });
}

export async function teardownChildProcessTree(
  process: ProcessExitHandle,
  teardownProcessTree: typeof teardownProviderProcessTree = teardownProviderProcessTree,
): Promise<SupervisedProcessTeardownResult> {
  if (process.pid === undefined) {
    // A witnessed Node spawn error proves there was no process tree to retire.
    // Missing cwd/executable must not become a second, permanent cleanup failure.
    // Unknown PID-less handles still fail closed below.
    if (didProcessFailToSpawn(process)) return { escalated: false, signalErrors: [] };
    throw new Error("Cannot prove process exit because the spawned process has no PID.");
  }
  return teardownProcessTree({
    rootPid: process.pid,
    rootExited: waitForOwnedProcessExit(process),
  });
}

export function teardownEffectProcessTree(
  process: EffectProcessExitHandle,
  teardownProcessTree: typeof teardownProviderProcessTree = teardownProviderProcessTree,
  ownershipSnapshot?: CapturedProcessTree,
  ownershipGroupPid?: number,
): Promise<SupervisedProcessTeardownResult> {
  return teardownProcessTree({
    rootPid: Number(process.pid),
    rootExited: Effect.runPromise(Effect.exit(process.exitCode)),
    ...(ownershipSnapshot !== undefined ? { ownershipSnapshot } : {}),
    ...(ownershipGroupPid !== undefined ? { ownershipGroupPid } : {}),
  });
}

/**
 * Force-stops an Effect child that owns its POSIX process group. Captured
 * descendants are killed first so a waiting shell can reap them before the
 * root/group is forced, then the captured identities are verified as gone.
 */
export async function forceTeardownEffectProcessTree(
  process: EffectProcessExitHandle,
  forceExitMs = DEFAULT_FORCE_EXIT_MS,
): Promise<void> {
  const rootPid = Number(process.pid);
  const rootExitedPromise = Effect.runPromise(Effect.exit(process.exitCode));
  if (globalThis.process.platform === "win32") {
    await teardownProviderProcessTree({
      rootPid,
      rootExited: rootExitedPromise,
      termGraceMs: 1,
      forceExitMs,
    });
    return;
  }

  const tree = await captureProcessTree(rootPid);
  const signalErrors: Error[] = [];
  signalProcessTree({
    rootPid,
    signal: "SIGKILL",
    tree,
    includeRootTree: false,
    onError: (error) => signalErrors.push(error),
  });

  let rootExited = false;
  void rootExitedPromise.then(() => {
    rootExited = true;
  });

  // A shell blocked in `wait` can now reap its killed child and exit itself.
  const reapDeadline = Date.now() + Math.min(100, forceExitMs);
  while (!rootExited && Date.now() < reapDeadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, DEFAULT_POLL_MS));
  }

  if (!rootExited) {
    try {
      globalThis.process.kill(-rootPid, "SIGKILL");
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") {
        signalErrors.push(cause instanceof Error ? cause : new Error(String(cause)));
      }
      try {
        globalThis.process.kill(rootPid, "SIGKILL");
      } catch (fallbackCause) {
        if ((fallbackCause as NodeJS.ErrnoException).code !== "ESRCH") {
          signalErrors.push(
            fallbackCause instanceof Error ? fallbackCause : new Error(String(fallbackCause)),
          );
        }
      }
    }
  }

  const deadline = Date.now() + forceExitMs;
  let remainingDescendants: ReadonlyArray<CapturedProcess> | null =
    tree.captureComplete === false ? null : tree.descendants;
  do {
    await Promise.resolve();
    const inspection = await inspectProcessTree(tree);
    remainingDescendants = inspection.verified ? inspection.survivors : null;
    if (rootExited && remainingDescendants?.length === 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, DEFAULT_POLL_MS));
  } while (Date.now() < deadline);

  throw new ProviderProcessExitUnprovenError({
    rootPid,
    rootExited,
    remainingDescendants,
    captureComplete: tree.captureComplete !== false,
    captureError: tree.captureError,
  });
}

/**
 * Owns the complete process-tree stop sequence. Success means the exact root
 * emitted exit and every identity-matched descendant captured before TERM is gone.
 */
export async function teardownProviderProcessTree(
  input: SupervisedProcessTeardownInput,
  dependencies: Partial<SupervisedProcessTeardownDependencies> = {},
): Promise<SupervisedProcessTeardownResult> {
  if (!Number.isInteger(input.rootPid) || input.rootPid <= 0) {
    throw new TypeError(
      `Provider process root PID must be a positive integer, got ${input.rootPid}.`,
    );
  }

  const platform = dependencies.platform ?? process.platform;
  const processTreeKiller = dependencies.processTreeKiller ?? defaultProcessTreeKiller;
  const windowsObserver =
    platform === "win32" &&
    dependencies.captureProcessTree === undefined &&
    dependencies.inspectProcessTree === undefined &&
    dependencies.processTreeKiller === undefined
      ? (dependencies.windowsProcessSnapshotObserver ??
        createWindowsTeardownProcessSnapshotObserver())
      : null;
  const captureTree =
    dependencies.captureProcessTree ??
    (dependencies.processTreeKiller
      ? async (rootPid: number) => processTreeKiller.capture(rootPid)
      : async (rootPid: number) =>
          captureProcessTree(rootPid, {
            platform,
            ...(windowsObserver
              ? {
                  captureWindowsChildren: () =>
                    windowsObserver.captureWithin(DEFAULT_WINDOWS_INITIAL_CAPTURE_MS),
                }
              : {}),
          }));
  const inspectTree = async (
    tree: CapturedProcessTree,
    timeoutMs: number,
  ): Promise<CapturedProcessTreeInspection> => {
    if (dependencies.inspectProcessTree) return dependencies.inspectProcessTree(tree);
    if (dependencies.processTreeKiller) {
      return (
        processTreeKiller.inspect?.(tree) ?? {
          verified: false,
          survivors: [...tree.descendants],
        }
      );
    }
    return inspectProcessTree(tree, {
      platform,
      ...(windowsObserver
        ? { captureWindowsChildren: () => windowsObserver.captureWithin(timeoutMs) }
        : {}),
    });
  };
  const now = dependencies.now ?? Date.now;
  const sleep =
    dependencies.sleep ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  // Only a POSIX group owned by the root can be addressed with kill(-pgid).
  // Guard the id: -1 would signal every process this user can reach.
  const groupPid =
    platform !== "win32" &&
    input.ownershipGroupPid !== undefined &&
    Number.isInteger(input.ownershipGroupPid) &&
    input.ownershipGroupPid > 1 &&
    input.ownershipGroupPid !== globalThis.process.pid
      ? input.ownershipGroupPid
      : undefined;
  const isGroupRunning = dependencies.isProcessGroupRunning ?? isProcessGroupRunning;
  const signalGroup = dependencies.signalProcessGroup ?? signalProcessGroup;
  const captureGroup =
    dependencies.captureProcessGroup ??
    ((groupPid: number) => captureProcessGroup(groupPid, { platform }));
  // kill(-pgid, 0) also succeeds for a zombie-only group, which cannot run or
  // write provider state. A verified state scan distinguishes that from a live
  // group; a failed scan is never treated as exit.
  const groupGone = async (): Promise<boolean> => {
    if (groupPid === undefined) return true;
    if (!isGroupRunning(groupPid)) return true;
    const members = await captureGroup(groupPid).catch(
      (): CapturedProcessTree => ({ descendants: [], captureComplete: false }),
    );
    return members.captureComplete !== false && members.descendants.length === 0;
  };

  let rootExited = false;
  void input.rootExited.then(
    () => {
      rootExited = true;
    },
    () => {
      // A rejected watcher is not evidence that the owned process exited.
    },
  );

  try {
    let tree = await captureTree(input.rootPid);
    // PPID traversal after root exit can miss reparented descendants. Cleanup
    // can still retire the observed tree, but callers must not treat that as
    // proof that an interrupted provider command had no surviving side effects.
    // The exit promise alone is insufficient: native exit can precede its callback.
    const rootRunningAfterCapture =
      !rootExited &&
      (await (
        dependencies.isRootRunning?.(input.rootPid) ??
        isProcessRunning(input.rootPid, {
          platform,
          ...(windowsObserver
            ? {
                captureWindowsChildren: () =>
                  windowsObserver.captureWithin(FINAL_PROOF_INSPECTION_MAX_MS),
              }
            : {}),
        })
      ).catch(() => false));
    const capturedBeforeRootExit = rootRunningAfterCapture && !rootExited;
    const lateCaptureComplete = tree.captureComplete !== false;
    // A late scan is attributable to our root only when it is complete and the
    // root PID is either free or still the identity recorded at launch.
    const retainedRoot = input.ownershipSnapshot?.root;
    const lateRoot = tree.root;
    const rootIdentityReused =
      lateRoot !== undefined &&
      (retainedRoot === undefined || !sameOwnedIdentity(retainedRoot, lateRoot));
    const lateRootAttributable = lateCaptureComplete && !rootIdentityReused;
    let ownershipSnapshotUsed = false;
    let lateCaptureUnverified = false;
    let ownershipScanIncomplete = false;
    let lateOwnershipVerified = false;
    let retainedDescendants: ReadonlyArray<CapturedProcess> = [];
    if (input.ownershipSnapshot !== undefined && capturedBeforeRootExit) {
      // The root is alive, but a worker owned during startup may have left the
      // parent tree and the group. Revalidate the retained identities too.
      retainedDescendants = input.ownershipSnapshot.descendants;
      if (retainedDescendants.length > 0) {
        const merged = new Map(tree.descendants.map((process) => [process.pid, process]));
        for (const process of retainedDescendants) {
          if (!merged.has(process.pid)) merged.set(process.pid, process);
        }
        tree = { ...tree, descendants: [...merged.values()] };
      }
    } else if (!capturedBeforeRootExit && rootExited && input.ownershipSnapshot !== undefined) {
      const ownership = input.ownershipSnapshot;
      retainedDescendants = ownership.descendants;
      // Once root ownership is lost the live scan may describe an unrelated
      // process that reused the PID. Keep identities retained while the root was
      // owned, plus the late scan's own when its root is provably not reused. A
      // failed late scan still lets retained identities be verified and stopped;
      // it only keeps the overall proof unproven.
      lateCaptureUnverified = !lateCaptureComplete;
      ownershipScanIncomplete = ownership.captureComplete === false;
      const captureError = ownership.captureError ?? tree.captureError;
      const merged = new Map(ownership.descendants.map((process) => [process.pid, process]));
      if (lateRootAttributable) {
        for (const process of tree.descendants) merged.set(process.pid, process);
      }
      tree = {
        descendants: [...merged.values()],
        // The identities above are known and inspectable even when the startup
        // scan that produced them was incomplete. Completeness is tracked
        // separately so one failed scan cannot block a fresh group proof.
        captureComplete: true,
        ...(captureError !== undefined ? { captureError } : {}),
      };
      ownershipSnapshotUsed = true;
      // Windows keeps ParentProcessId after the parent exits, so a complete
      // late scan is recoverable evidence - but only when its root is the
      // recorded one (or absent), never a reused PID.
      lateOwnershipVerified = lateRootAttributable;
    } else if (!capturedBeforeRootExit && rootExited && tree.descendants.length > 0) {
      // No retained ownership: the scan may have run before the root exited, so
      // its descendants can still be ours. Verify their identities and keep
      // them for cleanup; an unverified scan leaves nothing to signal.
      const verified = await inspectTree(tree, FINAL_PROOF_INSPECTION_MAX_MS);
      tree = verified.verified
        ? { ...tree, descendants: verified.survivors }
        : { ...tree, descendants: [], captureComplete: false };
    }
    if (retainedDescendants.length > 0) {
      // A retained PID can be reused before the server exits. Keep only the
      // identities that still match their captured start time before TERM;
      // without an inspection, never signal them.
      const verified = await inspectTree(tree, FINAL_PROOF_INSPECTION_MAX_MS);
      const retainedPids = new Set(retainedDescendants.map((process) => process.pid));
      tree = verified.verified
        ? { ...tree, descendants: verified.survivors }
        : {
            ...tree,
            descendants: tree.descendants.filter((process) => !retainedPids.has(process.pid)),
            captureComplete: false,
          };
    }
    // A numeric group id can be reused after the original group empties. Only
    // signal it when ownership is verifiable: the root was captured alive, the
    // late scan proves the root PID is free (so the group id was not reused), or
    // a current member matches an identity retained while the root was owned.
    const groupMembersMatchRetained = async (): Promise<boolean> => {
      if (retainedDescendants.length === 0) return false;
      const members = await captureGroup(groupPid!).catch(
        (): CapturedProcessTree => ({ descendants: [], captureComplete: false }),
      );
      return (
        members.captureComplete !== false &&
        members.descendants.some((member) =>
          retainedDescendants.some((known) => sameOwnedIdentity(known, member)),
        )
      );
    };
    const verifyGroupOwnership = async (): Promise<boolean> => {
      if (groupPid === undefined) return false;
      if (!rootExited) return true;
      // A missing leader PID does not prove that a live group with that number
      // is still ours: an unrelated process can reuse the id, create a group,
      // and exit while its members remain. Require a matching retained member.
      return groupMembersMatchRetained();
    };
    let canSignalGroup = await verifyGroupOwnership();
    const signalErrors: Error[] = [];

    const signal = (
      killSignal: TerminalKillSignal,
      includeRootTree: boolean,
      signalTree: CapturedProcessTree = tree,
      verifiedDescendants = false,
    ): void => {
      processTreeKiller.signal({
        rootPid: input.rootPid,
        signal: killSignal,
        tree: signalTree,
        verifiedDescendants,
        includeRootTree,
        onError: (error) => signalErrors.push(error),
      });
      // Group membership survives reparenting: signalling the group reaches
      // workers the late tree scan can no longer see.
      if (groupPid !== undefined && canSignalGroup) {
        const error = signalGroup(groupPid, killSignal);
        if (error) signalErrors.push(error);
      }
    };

    const inspectDescendants = async (
      timeoutMs: number,
    ): Promise<ReadonlyArray<CapturedProcess> | null> => {
      if (tree.captureComplete === false) return null;
      const inspection = await inspectTree(tree, timeoutMs);
      return inspection.verified ? inspection.survivors : null;
    };

    const waitForExitProof = async (timeoutMs: number) => {
      const deadline = now() + timeoutMs;
      const inspectIntervalMs = positiveDuration(
        input.inspectIntervalMs,
        DEFAULT_INSPECT_INTERVAL_MS,
      );
      let remainingDescendants: ReadonlyArray<CapturedProcess> | null =
        tree.captureComplete === false ? null : tree.descendants;
      // Last identities an inspection actually confirmed. Proof status is
      // separate: a failed final scan must not forget a captured worker.
      let lastVerifiedDescendants: ReadonlyArray<CapturedProcess> | null =
        tree.captureComplete === false ? null : tree.descendants;
      let lastInspectedAt: number | null = null;
      do {
        await Promise.resolve();
        let remainingMs = deadline - now();
        if (remainingMs <= 0) break;
        const sinceLastInspect = lastInspectedAt === null ? null : now() - lastInspectedAt;
        if (rootExited && (sinceLastInspect === null || sinceLastInspect >= inspectIntervalMs)) {
          lastInspectedAt = now();
          remainingDescendants = await inspectDescendants(remainingMs);
          if (remainingDescendants !== null) lastVerifiedDescendants = remainingDescendants;
          if (
            remainingDescendants !== null &&
            remainingDescendants.length === 0 &&
            (await groupGone())
          ) {
            return { proven: true as const, remainingDescendants };
          }
        }
        remainingMs = deadline - now();
        if (remainingMs <= 0) break;
        await sleep(Math.min(positiveDuration(input.pollMs, DEFAULT_POLL_MS), remainingMs));
      } while (now() <= deadline);

      if (rootExited) {
        const finalInspection = await inspectDescendants(
          Math.min(
            positiveDuration(input.inspectIntervalMs, DEFAULT_INSPECT_INTERVAL_MS),
            FINAL_PROOF_INSPECTION_MAX_MS,
          ),
        );
        if (finalInspection !== null) {
          remainingDescendants = finalInspection;
          lastVerifiedDescendants = finalInspection;
        }
        if (finalInspection !== null && finalInspection.length === 0 && (await groupGone())) {
          return { proven: true as const, remainingDescendants: finalInspection };
        }
      }
      return {
        proven: false as const,
        remainingDescendants: lastVerifiedDescendants ?? remainingDescendants,
      };
    };

    // A successful wait with a failed late scan is still not overall proof:
    // cleanup ran against the retained identities, but unseen ones may remain.
    // An incomplete startup scan is covered only by an emptied owned group.
    const provenResult = (
      escalated: boolean,
      remaining: ReadonlyArray<CapturedProcess> | null,
    ): SupervisedProcessTeardownResult => {
      if (lateCaptureUnverified || (ownershipScanIncomplete && groupPid === undefined)) {
        throw new ProviderProcessExitUnprovenError({
          rootPid: input.rootPid,
          rootExited,
          remainingDescendants: remaining,
          captureComplete: tree.captureComplete !== false,
          captureError: tree.captureError,
        });
      }
      return {
        escalated,
        signalErrors,
        capturedBeforeRootExit,
        ...(ownershipSnapshotUsed ? { ownershipSnapshotUsed: true } : {}),
        ...(groupPid !== undefined ? { ownershipGroupUsed: true } : {}),
        ...(lateOwnershipVerified ? { lateOwnershipVerified: true } : {}),
      };
    };

    // One fresh snapshot both validates group ownership and supplies the
    // members retained for the later SIGKILL. Never reuse an older
    // authorization: the id can be reused while the snapshot is taken.
    if (groupPid !== undefined) {
      const members = await captureGroup(groupPid).catch(
        (): CapturedProcessTree => ({ descendants: [], captureComplete: false }),
      );
      if (members.captureComplete === false) {
        canSignalGroup = false;
      } else if (!rootExited) {
        canSignalGroup = true;
        retainedDescendants = mergeOwnedIdentities(retainedDescendants, members.descendants);
      } else {
        const matched = members.descendants.filter((member) =>
          retainedDescendants.some((known) => sameOwnedIdentity(known, member)),
        );
        canSignalGroup = matched.length > 0;
        if (canSignalGroup) {
          retainedDescendants = mergeOwnedIdentities(retainedDescendants, members.descendants);
        }
      }
    }
    signal("SIGTERM", !rootExited);
    const graceful = await waitForExitProof(
      positiveDuration(input.termGraceMs, DEFAULT_TERM_GRACE_MS),
    );
    if (graceful.proven) {
      return provenResult(false, graceful.remainingDescendants);
    }

    // The group may have emptied and been reused during the grace period:
    // revalidate immediately before escalating instead of reusing the first
    // signal's authorization.
    if (groupPid !== undefined) canSignalGroup = await verifyGroupOwnership();

    let forceTree = tree;
    let forceDescendantsVerified = false;
    if (platform === "win32" && rootExited && tree.captureComplete !== false) {
      // When the Windows root is already gone, taskkill /T can no longer own
      // traversal. Re-snapshot through CIM immediately before escalation and
      // pass only descendants whose PID, command, and creation identity match.
      const forceInspection = await inspectTree(
        tree,
        positiveDuration(input.forceExitMs, DEFAULT_FORCE_EXIT_MS),
      );
      if (forceInspection.verified) {
        forceTree = {
          descendants: forceInspection.survivors,
          captureComplete: true,
        };
        forceDescendantsVerified = true;
      } else {
        // The root PID may already have been reused and descendant identities
        // are unknown. Do not target stale numeric PIDs; the proof step below
        // will fail closed with ProviderProcessExitUnprovenError.
        forceTree = { descendants: [], captureComplete: false };
      }
    }

    // Once the root has exited, never signal its numeric PID again: it may have
    // been reused. Force only descendants verified immediately before escalation.
    signal("SIGKILL", !rootExited, forceTree, forceDescendantsVerified);
    const forced = await waitForExitProof(
      positiveDuration(input.forceExitMs, DEFAULT_FORCE_EXIT_MS),
    );
    if (forced.proven) {
      return provenResult(true, forced.remainingDescendants);
    }

    // The retry must check everything this attempt verified as ours, even
    // when the final inspection could not confirm the tree's survivors.
    const remainingForRetry =
      forced.remainingDescendants === null && retainedDescendants.length === 0
        ? null
        : mergeOwnedIdentities(retainedDescendants, forced.remainingDescendants ?? []);
    throw new ProviderProcessExitUnprovenError({
      rootPid: input.rootPid,
      rootExited,
      remainingDescendants: remainingForRetry,
      captureComplete: tree.captureComplete !== false,
      captureError: tree.captureError,
    });
  } finally {
    if (windowsObserver !== dependencies.windowsProcessSnapshotObserver) windowsObserver?.dispose();
  }
}
