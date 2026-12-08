// FILE: opencodeRuntime.ts
// Purpose: Starts OpenCode-compatible local servers and adapts their SDK/CLI data.
// Layer: Provider runtime utility
// Exports: OpenCodeRuntime, OpenCodeRuntimeLive, model/auth parsers, SDK helpers

import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";

import type {
  ChatAttachment,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  RuntimeMode,
} from "@synara/contracts";
import type {
  ConsoleState,
  Agent,
  FilePartInput,
  OpencodeClient,
  PermissionRuleset,
  ProviderListResponse,
  QuestionAnswer,
  QuestionRequest,
} from "@opencode-ai/sdk/v2";
import {
  Cause,
  Clock,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate as P,
  Ref,
  Result,
  ServiceMap,
  Scope,
  Stream,
} from "effect";
import * as Semaphore from "effect/Semaphore";
import { ChildProcessSpawner } from "effect/unstable/process";
import {
  makeEffectProcessCommand,
  spawnProviderProcess,
} from "../platform/effectProcessRuntime.ts";
import {
  captureProcessTree,
  type CapturedProcess,
  type CapturedProcessTree,
} from "../platform/processTreeController.ts";

import { NetService, type NetServiceShape } from "@synara/shared/Net";
import { expandHomePath } from "@synara/shared/synaraHome";
import { buildOpenCodeServerProcessEnv as buildOpenCodeServerLaunchEnv } from "./providerBinaryResolution.ts";
import { buildProviderProcessEnv } from "./providerProcessEnv.ts";
import { readOpenCodeAuthFileUtf8 } from "./openCodeAuthPaths.ts";
import {
  ProviderProcessExitUnprovenError,
  teardownEffectProcessTree,
  teardownProviderProcessTree,
  prepareProviderProcessTeardown,
  ownsProviderProcessGroup,
  type ProviderProcessTeardownPreparationOptions,
  type SupervisedProcessTeardownResult,
} from "./supervisedProcessTeardown.ts";
import { isWindowsShellCommandMissingResult } from "../shell-command-detection.ts";
import { parseOpenCodeReasoningOptions } from "./openCodeReasoningOptions.ts";
import { detectOpenCodeProtocol } from "./openCodeProtocol.ts";
import { isOpenCodeV2Client, withOpenCodeV2Client } from "./openCodeV2Client.ts";

const DEFAULT_OPENCODE_SERVER_TIMEOUT_MS = 20_000;
const DEFAULT_HOSTNAME = "127.0.0.1";
export const OPENCODE_LOCAL_SERVER_IDLE_TTL_MS = 5 * 60_000;
const OPENCODE_STARTUP_OUTPUT_MAX_CHARS = 4_000;
const REDACTED_STARTUP_SECRET = "[redacted]";
const STARTUP_OUTPUT_AUTHORIZATION_PATTERN =
  /(["']?)(authorization)\1(\s*[:=]\s*)(["']?)(bearer\s+)?[^"'\s,;}]+\4/gi;
const STARTUP_OUTPUT_SECRET_ASSIGNMENT_PATTERN =
  /(["']?)([A-Za-z0-9_-]*(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|bearer[_-]?token|token|secret|password)[A-Za-z0-9_-]*)\1(\s*[:=]\s*)(["']?)[^"'\s,;}]+\4/gi;

export interface OpenCodeCompatibleCliSpec {
  readonly defaultBinaryPath: string;
  readonly displayName: string;
  readonly serverReadyPrefix: string;
  readonly configContentEnvVar: string;
  readonly dataDirectoryName: string;
  readonly serverAuthUsername: string;
}

export const OPENCODE_CLI_SPEC: OpenCodeCompatibleCliSpec = {
  defaultBinaryPath: "opencode",
  displayName: "OpenCode",
  // Accept both the newer CLI handler's marker and the legacy prefixed marker.
  serverReadyPrefix: "server listening",
  configContentEnvVar: "OPENCODE_CONFIG_CONTENT",
  dataDirectoryName: "opencode",
  serverAuthUsername: "opencode",
};

export const KILO_CLI_SPEC: OpenCodeCompatibleCliSpec = {
  defaultBinaryPath: "kilo",
  displayName: "Kilo",
  serverReadyPrefix: "kilo server listening",
  configContentEnvVar: "KILO_CONFIG_CONTENT",
  dataDirectoryName: "kilo",
  serverAuthUsername: "kilo",
};

export interface OpenCodeServerProcess {
  readonly url: string;
  readonly exitCode: Effect.Effect<number, never>;
  /** Password assigned to a managed OpenCode server, when HTTP auth is enabled. */
  readonly serverPassword?: string;
}

export interface OpenCodeServerConnection {
  readonly url: string;
  readonly exitCode: Effect.Effect<number, never> | null;
  readonly external: boolean;
  /** Password assigned to a managed OpenCode server, when HTTP auth is enabled. */
  readonly serverPassword?: string;
}

interface PooledOpenCodeServer {
  readonly key: string;
  /** State-directory identity, shared by every server that could mutate the same provider state. */
  readonly stateIdentity: string;
  readonly server: OpenCodeServerProcess;
  readonly scope: Scope.Closeable;
  readonly closeOnRelease: boolean;
  refCount: number;
  idleCloseFiber: Fiber.Fiber<void, never> | null;
  exitWatchFiber: Fiber.Fiber<void, never> | null;
  /** Set when the entry was closed; a detached entry still reports a failed proof to leases. */
  closeExit?: Exit.Exit<void>;
  /** Latest attaching session's tool-settlement check, read at teardown time. */
  readonly settlement: { current?: (() => boolean) | undefined };
}

const OPENCODE_RUNTIME_ERROR_TAG = "OpenCodeRuntimeError";
export class OpenCodeRuntimeError extends Data.TaggedError(OPENCODE_RUNTIME_ERROR_TAG)<{
  readonly operation: string;
  readonly cause?: unknown;
  readonly detail: string;
}> {
  static readonly is = (u: unknown): u is OpenCodeRuntimeError =>
    P.isTagged(u, OPENCODE_RUNTIME_ERROR_TAG);
}

export function openCodeRuntimeErrorDetail(cause: unknown): string {
  if (OpenCodeRuntimeError.is(cause)) return cause.detail;
  if (cause instanceof Error) {
    const message = typeof cause.message === "string" ? cause.message.trim() : "";
    if (message) return message;
    const tag = (cause as { _tag?: unknown })._tag;
    const name = typeof tag === "string" && tag ? tag : cause.name;
    if (name === "TimeoutError" || name === "TimeoutException") {
      return "the provider did not respond before the request timed out";
    }
    if (!("response" in cause || "error" in cause || "data" in cause || "body" in cause)) {
      return name && name !== "Error"
        ? name
        : "the provider request failed without an error message";
    }
  }
  if (cause && typeof cause === "object") {
    const anyCause = cause as Record<string, unknown>;
    const status = (anyCause.response as { status?: number } | undefined)?.status;
    const body = anyCause.error ?? anyCause.data ?? anyCause.body;
    try {
      return `status=${status ?? "?"} body=${JSON.stringify(body ?? cause)}`;
    } catch {
      // ignore stringify failure
    }
  }
  return String(cause);
}

function missingCliHint(cliSpec: OpenCodeCompatibleCliSpec, detail: string): string {
  return /ENOENT|EACCES/i.test(detail)
    ? ` The ${cliSpec.displayName} CLI was not found or was not executable on PATH or in the standard install locations; install it (https://opencode.ai) or set an explicit binary path in provider settings.`
    : "";
}

export const runOpenCodeSdk = <A>(
  operation: string,
  fn: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, OpenCodeRuntimeError> =>
  Effect.tryPromise({
    try: fn,
    catch: (cause) =>
      new OpenCodeRuntimeError({ operation, detail: openCodeRuntimeErrorDetail(cause), cause }),
  }).pipe(Effect.withSpan(`opencode.${operation}`));

export interface OpenCodeCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

export interface OpenCodeInventory {
  readonly providerList: ProviderListResponse & { readonly modelCatalogUnsettled?: true };
  readonly agents: ReadonlyArray<Agent>;
  readonly consoleState: ConsoleState | null;
}

export interface ParsedOpenCodeModelSlug {
  readonly providerID: string;
  readonly modelID: string;
}

export interface OpenCodeCliModelDescriptor {
  readonly slug: string;
  readonly providerID: string;
  readonly modelID: string;
  readonly name: string;
  readonly variants: ReadonlyArray<string>;
  readonly supportedReasoningEfforts: ReadonlyArray<{
    readonly value: string;
    readonly label?: string;
    readonly description?: string;
  }>;
  readonly defaultReasoningEffort?: string;
  readonly contextWindowOptions?: ReadonlyArray<{
    readonly value: string;
    readonly label: string;
    readonly isDefault?: true;
  }>;
  readonly defaultContextWindow?: string;
}

export interface OpenCodePathInfo {
  readonly home: string;
  readonly state: string;
  readonly config: string;
  readonly worktree: string;
  readonly directory: string;
}

export interface OpenCodeRuntimeShape {
  readonly startOpenCodeServerProcess: (input: {
    readonly binaryPath: string;
    readonly cliSpec?: OpenCodeCompatibleCliSpec;
    readonly cwd?: string;
    readonly port?: number;
    readonly hostname?: string;
    readonly timeoutMs?: number;
    readonly experimentalWebSockets?: boolean;
    readonly environment?: Readonly<Record<string, string>>;
    readonly instanceId?: string;
    readonly homeDir?: string;
    readonly isolationRootDir?: string;
    /** Provider-level settlement of tool calls and child sessions at proof time. */
    readonly isToolSettlementComplete?: () => boolean;
    /** Identity already resolved by the acquiring caller, reused verbatim. */
    readonly resolvedStateIdentity?: string;
  }) => Effect.Effect<OpenCodeServerProcess, OpenCodeRuntimeError, Scope.Scope>;
  readonly connectToOpenCodeServer: (input: {
    readonly binaryPath: string;
    readonly cliSpec?: OpenCodeCompatibleCliSpec;
    readonly cwd?: string;
    readonly serverUrl?: string | null;
    readonly port?: number;
    readonly hostname?: string;
    readonly timeoutMs?: number;
    readonly experimentalWebSockets?: boolean;
    readonly environment?: Readonly<Record<string, string>>;
    readonly instanceId?: string;
    readonly homeDir?: string;
    readonly isolationRootDir?: string;
    /**
     * Makes a managed server private to one owner and closes it immediately
     * when that owner's scope ends. Required before installing per-thread MCP
     * credentials into process-scoped configuration.
     */
    readonly poolIsolationKey?: string;
    /** Provider-level settlement of tool calls and child sessions at proof time. */
    readonly isToolSettlementComplete?: () => boolean;
  }) => Effect.Effect<OpenCodeServerConnection, OpenCodeRuntimeError, Scope.Scope>;
  /**
   * Retries a retained unproven server teardown for this provider state.
   * Resolves only when every pending proof has been proven.
   */
  readonly retryServerTeardown?: (input: {
    readonly cliSpec?: OpenCodeCompatibleCliSpec;
    readonly environment?: Readonly<Record<string, string>>;
    readonly instanceId?: string;
    readonly homeDir?: string;
    readonly isolationRootDir?: string;
  }) => Effect.Effect<void, OpenCodeRuntimeError>;
  readonly runOpenCodeCommand: (input: {
    readonly binaryPath: string;
    readonly cliSpec?: OpenCodeCompatibleCliSpec;
    readonly args: ReadonlyArray<string>;
    readonly cwd?: string;
    readonly environment?: Readonly<Record<string, string>>;
    readonly instanceId?: string;
    readonly homeDir?: string;
    readonly isolationRootDir?: string;
  }) => Effect.Effect<OpenCodeCommandResult, OpenCodeRuntimeError>;
  readonly createOpenCodeSdkClient: (input: {
    readonly baseUrl: string;
    readonly directory: string;
    readonly external?: boolean;
    readonly cliSpec?: OpenCodeCompatibleCliSpec;
    readonly serverPassword?: string;
  }) => OpencodeClient;
  readonly loadOpenCodeInventory: (
    client: OpencodeClient,
  ) => Effect.Effect<OpenCodeInventory, OpenCodeRuntimeError>;
  readonly listOpenCodeCliModels: (input: {
    readonly binaryPath: string;
    readonly cliSpec?: OpenCodeCompatibleCliSpec;
    readonly cwd?: string;
    readonly environment?: Readonly<Record<string, string>>;
    readonly instanceId?: string;
    readonly homeDir?: string;
    readonly isolationRootDir?: string;
  }) => Effect.Effect<ReadonlyArray<OpenCodeCliModelDescriptor>, OpenCodeRuntimeError>;
  readonly loadOpenCodeCredentialProviderIDs: (
    client: OpencodeClient,
    providerList: ProviderListResponse,
    cliSpec?: OpenCodeCompatibleCliSpec,
  ) => Effect.Effect<ReadonlyArray<string>, never>;
}

function parseServerUrlFromOutput(output: string, readyPrefix: string): string | null {
  for (const line of output.split("\n")) {
    const isReadyLine =
      line.startsWith(readyPrefix) ||
      (readyPrefix === OPENCODE_CLI_SPEC.serverReadyPrefix &&
        line.startsWith("opencode server listening"));
    if (!isReadyLine) {
      continue;
    }
    const match = line.match(/on\s+(https?:\/\/[^\s]+)/);
    return match?.[1] ?? null;
  }
  return null;
}

function formatCommandPart(value: string): string {
  return /^[A-Za-z0-9_./:=@+-]+$/.test(value) ? value : JSON.stringify(value);
}

// Startup output is user-visible on failures, so keep diagnostics while masking likely secrets.
function redactStartupOutput(value: string): string {
  return value
    .replace(
      STARTUP_OUTPUT_AUTHORIZATION_PATTERN,
      (_match, keyQuote, key, separator, valueQuote, scheme = "") =>
        `${keyQuote}${key}${keyQuote}${separator}${valueQuote}${scheme}${REDACTED_STARTUP_SECRET}${valueQuote}`,
    )
    .replace(
      STARTUP_OUTPUT_SECRET_ASSIGNMENT_PATTERN,
      (_match, keyQuote, key, separator, valueQuote) =>
        `${keyQuote}${key}${keyQuote}${separator}${valueQuote}${REDACTED_STARTUP_SECRET}${valueQuote}`,
    );
}

function truncateStartupOutput(value: string): string | null {
  const trimmed = redactStartupOutput(value).trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length <= OPENCODE_STARTUP_OUTPUT_MAX_CHARS) {
    return trimmed;
  }
  const remainingChars = trimmed.length - OPENCODE_STARTUP_OUTPUT_MAX_CHARS;
  return `${trimmed.slice(0, OPENCODE_STARTUP_OUTPUT_MAX_CHARS)}\n\n[truncated ${remainingChars} chars]`;
}

function formatOpenCodeServerStartupDetail(input: {
  readonly displayName: string;
  readonly summary: string;
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly readyPrefix: string;
  readonly stdout: string;
  readonly stderr: string;
}): string {
  const stdout = truncateStartupOutput(input.stdout);
  const stderr = truncateStartupOutput(input.stderr);
  const command = [input.binaryPath, ...input.args].map(formatCommandPart).join(" ");

  return [
    input.summary,
    `command: ${command}`,
    `${input.displayName} ready prefix: ${JSON.stringify(input.readyPrefix)}`,
    stdout ? `stdout:\n${stdout}` : "stdout: <empty>",
    stderr ? `stderr:\n${stderr}` : "stderr: <empty>",
  ].join("\n\n");
}

function pooledOpenCodeServerKey(input: {
  readonly binaryPath: string;
  readonly cwd?: string;
  readonly port?: number;
  readonly hostname?: string;
  readonly experimentalWebSockets?: boolean;
  readonly poolIsolationKey?: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly instanceId?: string;
  readonly homeDir?: string;
  readonly isolationRootDir?: string;
}): string {
  return JSON.stringify({
    binaryPath: input.binaryPath,
    cwd: input.cwd ?? null,
    hostname: input.hostname ?? DEFAULT_HOSTNAME,
    port: input.port ?? null,
    experimentalWebSockets: input.experimentalWebSockets === true,
    poolIsolationKey: input.poolIsolationKey ?? null,
    instanceId: input.instanceId ?? null,
    homeDir: input.homeDir ?? null,
    isolationRootDir: input.isolationRootDir ?? null,
    environment: environmentFingerprint(input.environment),
  });
}

function openCodeProcessEnvDriver(cliSpec: OpenCodeCompatibleCliSpec): "opencode" | "kilo" {
  return cliSpec.configContentEnvVar === KILO_CLI_SPEC.configContentEnvVar ? "kilo" : "opencode";
}

/**
 * Resolves the real spelling of the nearest existing ancestor so aliases of the
 * same path (a symlinked data root, `/var` vs `/private/var`) share one identity.
 * Metadata only: nothing is created and a missing tail is kept verbatim.
 */
const canonicalizeStatePath = (path: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    let current = resolvePath(path);
    const missingTail: string[] = [];
    for (;;) {
      const resolved = yield* Effect.tryPromise({
        try: () => realpath(current),
        catch: (cause) => cause,
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (resolved !== null) return resolvePath(resolved, ...missingTail);
      const parent = dirname(current);
      if (parent === current) return resolvePath(path);
      missingTail.unshift(basename(current));
      current = parent;
    }
  });

/**
 * Identity of the provider state a server can mutate: the state the CLI actually
 * opens. The data root is `XDG_DATA_HOME` or the home fallback, with the CLI's
 * `dataDirectoryName` appended, so OpenCode and Kilo never share an identity.
 * OpenCode keeps its state in `opencode.db` and `OPENCODE_DB` overrides that
 * file, so the database path wins when set. `OPENCODE_DATA_DIR` is deliberately
 * ignored: the CLI does not use it for its data path. cwd and the binary never
 * participate. Metadata-only resolution, so no directory is created.
 */
export function pooledServerStateIdentity(input: {
  readonly cliSpec?: OpenCodeCompatibleCliSpec;
  readonly environment?: Readonly<Record<string, string>>;
  readonly instanceId?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly isolationRootDir?: string | undefined;
}): Effect.Effect<string> {
  return Effect.gen(function* () {
    const cliSpec = input.cliSpec ?? OPENCODE_CLI_SPEC;
    const env = buildProviderProcessEnv({
      driver: openCodeProcessEnvDriver(cliSpec),
      ...(input.environment !== undefined ? { environment: input.environment } : {}),
      ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
      ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
      ...(input.isolationRootDir !== undefined ? { isolationRootDir: input.isolationRootDir } : {}),
      skipHomePreparation: true,
    });
    // The CLI falls back to ~/.local/share, so an explicit XDG_DATA_HOME equal to
    // that path must produce the same identity as no override at all.
    const home = (env.HOME ?? env.USERPROFILE ?? "").trim();
    const dataRoot = env.XDG_DATA_HOME?.trim() || (home ? resolvePath(home, ".local/share") : "");
    const dataPath = dataRoot
      ? resolvePath(dataRoot, cliSpec.dataDirectoryName)
      : cliSpec.dataDirectoryName;
    if (cliSpec.dataDirectoryName !== "opencode") return yield* canonicalizeStatePath(dataPath);
    // OpenCode's mutable state is the database; OPENCODE_DB relocates it alone and
    // the CLI resolves a relative name under its data directory, not Synara's cwd.
    const databaseOverride = env.OPENCODE_DB?.trim();
    return yield* canonicalizeStatePath(resolvePath(dataPath, databaseOverride || "opencode.db"));
  });
}

/** Union verified owned identities into the retained tree; a pid's latest identity wins. */
function mergeOwnedDescendants(
  tree: CapturedProcessTree,
  descendants: ReadonlyArray<CapturedProcess>,
): CapturedProcessTree {
  if (descendants.length === 0) return tree;
  const merged = new Map(tree.descendants.map((process) => [process.pid, process]));
  for (const process of descendants) merged.set(process.pid, process);
  return { ...tree, descendants: [...merged.values()] };
}

/**
 * Keeps the survivors an unproven teardown verified, so the next retry checks
 * them too instead of clearing the quarantine from an older snapshot.
 */
function retainUnprovenDescendants(
  ownershipSnapshotRef: Ref.Ref<CapturedProcessTree | null>,
  cause: unknown,
): Effect.Effect<void> {
  const unproven =
    cause instanceof ProviderProcessExitUnprovenError
      ? cause
      : cause instanceof OpenCodeRuntimeError &&
          cause.cause instanceof ProviderProcessExitUnprovenError
        ? cause.cause
        : null;
  const remaining = unproven === null ? null : unproven.remainingDescendants;
  if (unproven === null || remaining === null || remaining.length === 0) return Effect.void;
  return Ref.update(ownershipSnapshotRef, (current) =>
    current === null
      ? { descendants: [...remaining], captureComplete: unproven.captureComplete }
      : mergeOwnedDescendants(current, remaining),
  );
}

/**
 * Accepts a post-exit teardown only when the evidence covers the server's
 * lifetime. A POSIX process group is lifetime-scoped; Windows has no
 * enumerable equivalent (a Job object is required), so it stays blocked.
 */
function acceptsPostExitProof(
  result: SupervisedProcessTeardownResult,
  groupOwned: boolean,
  toolsSettled: boolean,
): boolean {
  // A tool worker can live outside the server group: the stop is only proven
  // when the provider settled every tool call and child session too, even for
  // a capture taken while the root was alive.
  if (!toolsSettled) return false;
  if (result.capturedBeforeRootExit !== false) return true;
  if (groupOwned) return result.ownershipGroupUsed === true;
  // Windows has no group; a complete late scan that matched the recorded root
  // identity is the recoverable path (a Job object would be stronger).
  return result.lateOwnershipVerified === true;
}

/** The child owns its POSIX process group; Windows has no enumerable group. */
function ownershipGroupPid(child: ChildProcessSpawner.ChildProcessHandle): number | undefined {
  return ownsProviderProcessGroup() ? Number(child.pid) : undefined;
}

/**
 * Retries a detached server's teardown. Without retained ownership evidence the
 * proof is only valid while the root is alive, where a complete capture still
 * sees the real tree. With a group, membership survives reparenting and covers
 * the lifetime; retained snapshots are checked as well. Survivors of every
 * attempt are kept in the snapshot.
 */
function retryProviderTeardownProof(
  child: ChildProcessSpawner.ChildProcessHandle,
  teardownProcessTree: typeof teardownProviderProcessTree,
  ownershipSnapshotRef: Ref.Ref<CapturedProcessTree | null>,
  isToolSettlementComplete: (() => boolean) | undefined,
): Effect.Effect<boolean, OpenCodeRuntimeError> {
  return Effect.gen(function* () {
    const ownershipSnapshot = yield* Ref.get(ownershipSnapshotRef);
    const groupPid = ownershipGroupPid(child);
    const running = yield* child.isRunning.pipe(Effect.orElseSucceed(() => false));
    if (!running && ownershipSnapshot === null && groupPid === undefined) return false;
    const result = yield* Effect.tryPromise({
      try: () =>
        teardownEffectProcessTree(
          child,
          teardownProcessTree,
          ownershipSnapshot ?? undefined,
          groupPid,
        ),
      catch: (cause) =>
        new OpenCodeRuntimeError({
          operation: "stopOpenCodeServerProcess",
          detail: `Failed to prove OpenCode server process-tree exit: ${openCodeRuntimeErrorDetail(cause)}`,
          cause,
        }),
    }).pipe(Effect.tapError((error) => retainUnprovenDescendants(ownershipSnapshotRef, error)));
    return acceptsPostExitProof(
      result,
      groupPid !== undefined,
      isToolSettlementComplete?.() ?? true,
    );
  });
}

/** Best-effort pre-exit ownership capture; a failed scan leaves no evidence. */
const captureOwnershipSnapshot = (rootPid: number): Effect.Effect<CapturedProcessTree | null> =>
  Effect.tryPromise({
    try: () => captureProcessTree(rootPid),
    catch: (cause) => cause,
  }).pipe(Effect.catchCause(() => Effect.succeed(null)));

function environmentFingerprint(
  environment: Readonly<Record<string, string>> | undefined,
): Record<string, string> | null {
  if (environment === undefined) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(environment)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => [name, hashCacheComponent(value)]),
  );
}

function hashCacheComponent(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function parseOpenCodeModelSlug(
  slug: string | null | undefined,
): ParsedOpenCodeModelSlug | null {
  if (typeof slug !== "string") {
    return null;
  }

  const trimmed = slug.trim();
  const separator = trimmed.indexOf("/");
  if (separator <= 0 || separator === trimmed.length - 1) {
    return null;
  }

  return {
    providerID: trimmed.slice(0, separator),
    modelID: trimmed.slice(separator + 1),
  };
}

function trimToNull(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function fallbackOpenCodeModelName(slug: string, parsedSlug: ParsedOpenCodeModelSlug): string {
  return trimToNull(parsedSlug.modelID) ?? slug;
}

function numberToContextWindowValue(value: number): string | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value >= 1_000_000 && value % 1_000_000 === 0) return `${value / 1_000_000}m`;
  if (value >= 1_000 && value % 1_000 === 0) return `${value / 1_000}k`;
  return String(value);
}

function contextWindowLabel(value: string): string {
  return value.toUpperCase();
}

function parseOpenCodeContextWindowOptions(object: Record<string, unknown>):
  | {
      readonly contextWindowOptions: ReadonlyArray<{
        readonly value: string;
        readonly label: string;
        readonly isDefault?: true;
      }>;
      readonly defaultContextWindow: string;
    }
  | undefined {
  const limit =
    object.limit && typeof object.limit === "object"
      ? (object.limit as Record<string, unknown>)
      : null;
  const context =
    typeof limit?.context === "number"
      ? numberToContextWindowValue(limit.context)
      : trimToNull(limit?.context);
  if (!context) return undefined;
  return {
    contextWindowOptions: [{ value: context, label: contextWindowLabel(context), isDefault: true }],
    defaultContextWindow: context,
  };
}

function readOpenCodeVariantEffort(
  variantKey: string,
  variantObject: Record<string, unknown>,
): string | null {
  const directEffort =
    trimToNull(variantObject.reasoningEffort) ??
    trimToNull(variantObject.reasoning_effort) ??
    trimToNull(variantObject.effort);
  if (directEffort) {
    return directEffort;
  }

  const thinkingConfig =
    variantObject.thinkingConfig &&
    typeof variantObject.thinkingConfig === "object" &&
    !Array.isArray(variantObject.thinkingConfig)
      ? (variantObject.thinkingConfig as Record<string, unknown>)
      : variantObject.thinking_config &&
          typeof variantObject.thinking_config === "object" &&
          !Array.isArray(variantObject.thinking_config)
        ? (variantObject.thinking_config as Record<string, unknown>)
        : null;
  const thinkingLevel =
    trimToNull(thinkingConfig?.thinkingLevel) ?? trimToNull(thinkingConfig?.thinking_level);
  if (thinkingLevel) {
    return thinkingLevel;
  }

  const reasoning =
    variantObject.reasoning &&
    typeof variantObject.reasoning === "object" &&
    !Array.isArray(variantObject.reasoning)
      ? (variantObject.reasoning as Record<string, unknown>)
      : null;
  const reasoningConfig =
    variantObject.reasoningConfig &&
    typeof variantObject.reasoningConfig === "object" &&
    !Array.isArray(variantObject.reasoningConfig)
      ? (variantObject.reasoningConfig as Record<string, unknown>)
      : variantObject.reasoning_config &&
          typeof variantObject.reasoning_config === "object" &&
          !Array.isArray(variantObject.reasoning_config)
        ? (variantObject.reasoning_config as Record<string, unknown>)
        : null;
  const nestedReasoningEffort =
    trimToNull(reasoning?.effort) ??
    trimToNull(reasoningConfig?.maxReasoningEffort) ??
    trimToNull(reasoningConfig?.max_reasoning_effort);
  if (nestedReasoningEffort) {
    return nestedReasoningEffort;
  }

  if (
    "thinking" in variantObject ||
    "thinkingConfig" in variantObject ||
    "thinking_config" in variantObject ||
    "reasoning" in variantObject ||
    "reasoningConfig" in variantObject ||
    "reasoning_config" in variantObject ||
    Object.keys(variantObject).length === 0
  ) {
    return trimToNull(variantKey);
  }
  return null;
}

export function parseOpenCodeCredentialProviderIDs(content: string): ReadonlyArray<string> {
  const parsed = JSON.parse(content) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }

  return Object.entries(parsed as Record<string, unknown>)
    .flatMap(([providerID, value]) =>
      value && typeof value === "object" && !Array.isArray(value) ? [providerID.trim()] : [],
    )
    .filter((providerID) => providerID.length > 0)
    .toSorted((left, right) => left.localeCompare(right));
}

function readJsonObjectBlock(
  source: string,
  startIndex: number,
): { readonly json: string; readonly nextIndex: number } | null {
  if (source[startIndex] !== "{") {
    return null;
  }

  let depth = 0;
  let inString = false;
  let escaping = false;

  for (let index = startIndex; index < source.length; index += 1) {
    const char = source[index];
    if (!char) {
      break;
    }

    if (inString) {
      if (escaping) {
        escaping = false;
        continue;
      }
      if (char === "\\") {
        escaping = true;
        continue;
      }
      if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return {
          json: source.slice(startIndex, index + 1),
          nextIndex: index + 1,
        };
      }
    }
  }

  return null;
}

function parseOpenCodeCliModelJson(
  value: unknown,
  slug: string,
  parsedSlug: ParsedOpenCodeModelSlug,
): OpenCodeCliModelDescriptor {
  const object = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const providerID = trimToNull(object.providerID) ?? parsedSlug.providerID;
  const modelID = trimToNull(object.id) ?? parsedSlug.modelID;
  const name = trimToNull(object.name) ?? fallbackOpenCodeModelName(slug, parsedSlug);
  const hasNormalizedVariants =
    object.variants !== null &&
    typeof object.variants === "object" &&
    !Array.isArray(object.variants);
  const variantsObject = hasNormalizedVariants ? (object.variants as Record<string, unknown>) : {};
  const variants = Object.keys(variantsObject)
    .map((variant) => variant.trim())
    .filter((variant) => variant.length > 0)
    .toSorted((left, right) => left.localeCompare(right));
  const rawReasoningOptions =
    object.reasoning_options !== undefined
      ? object.reasoning_options
      : object.reasoningOptions !== undefined
        ? object.reasoningOptions
        : object.options && typeof object.options === "object" && !Array.isArray(object.options)
          ? (object.options as Record<string, unknown>).reasoning_options !== undefined
            ? (object.options as Record<string, unknown>).reasoning_options
            : (object.options as Record<string, unknown>).reasoningOptions
          : undefined;
  const variantReasoningEfforts = Object.entries(variantsObject).flatMap(
    ([variantKey, variant]) => {
      const variantObject =
        variant && typeof variant === "object" && !Array.isArray(variant)
          ? (variant as Record<string, unknown>)
          : null;
      if (!variantObject) {
        return [];
      }

      const reasoningValue = readOpenCodeVariantEffort(variantKey, variantObject);
      if (!reasoningValue) {
        return [];
      }

      const label = trimToNull(variantObject.label) ?? undefined;
      const description = trimToNull(variantObject.description) ?? undefined;
      return [
        {
          value: reasoningValue,
          ...(label ? { label } : {}),
          ...(description ? { description } : {}),
        },
      ];
    },
  );
  const supportedReasoningEfforts = hasNormalizedVariants
    ? Array.from(new Map(variantReasoningEfforts.map((effort) => [effort.value, effort])).values())
    : parseOpenCodeReasoningOptions(rawReasoningOptions);
  const defaultReasoningEffort =
    trimToNull(object.defaultReasoningEffort) ??
    trimToNull(object.default_reasoning_effort) ??
    (object.options && typeof object.options === "object" && !Array.isArray(object.options)
      ? (trimToNull((object.options as Record<string, unknown>).reasoningEffort) ??
        trimToNull((object.options as Record<string, unknown>).reasoning_effort) ??
        trimToNull((object.options as Record<string, unknown>).effort))
      : null) ??
    undefined;
  const contextWindowOptions = parseOpenCodeContextWindowOptions(object);

  return {
    slug,
    providerID,
    modelID,
    name,
    variants,
    supportedReasoningEfforts,
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    ...(contextWindowOptions ?? {}),
  };
}

export function parseOpenCodeCliModelsOutput(
  output: string,
): ReadonlyArray<OpenCodeCliModelDescriptor> {
  const models = new Map<string, OpenCodeCliModelDescriptor>();
  let index = 0;

  while (index < output.length) {
    while (index < output.length && /\s/u.test(output[index]!)) {
      index += 1;
    }
    if (index >= output.length) {
      break;
    }

    const lineEnd = output.indexOf("\n", index);
    const nextLineIndex = lineEnd === -1 ? output.length : lineEnd + 1;
    const candidate = output.slice(index, lineEnd === -1 ? output.length : lineEnd).trim();
    index = nextLineIndex;

    const parsedSlug = parseOpenCodeModelSlug(candidate);
    if (!parsedSlug) {
      continue;
    }

    let descriptor: OpenCodeCliModelDescriptor = {
      slug: candidate,
      providerID: parsedSlug.providerID,
      modelID: parsedSlug.modelID,
      name: fallbackOpenCodeModelName(candidate, parsedSlug),
      variants: [],
      supportedReasoningEfforts: [],
    };

    while (index < output.length && /\s/u.test(output[index]!)) {
      index += 1;
    }

    if (output[index] === "{") {
      const block = readJsonObjectBlock(output, index);
      if (block) {
        try {
          descriptor = parseOpenCodeCliModelJson(JSON.parse(block.json), candidate, parsedSlug);
        } catch {
          // Keep the slug-derived fallback descriptor when the JSON block cannot be parsed.
        }
        index = block.nextIndex;
      }
    }

    models.set(descriptor.slug, descriptor);
  }

  return [...models.values()].toSorted(
    (left, right) => left.name.localeCompare(right.name) || left.slug.localeCompare(right.slug),
  );
}

function toListModelsCommandError(input: {
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}): OpenCodeRuntimeError {
  return new OpenCodeRuntimeError({
    operation: "listOpenCodeCliModels",
    detail: [
      `Failed to execute '${input.binaryPath} ${input.args.join(" ")}' (exit code ${String(input.code)}).`,
      input.stdout.trim().length > 0 ? `stdout:\n${input.stdout.trim()}` : null,
      input.stderr.trim().length > 0 ? `stderr:\n${input.stderr.trim()}` : null,
    ]
      .filter(Boolean)
      .join("\n\n"),
    cause: {
      code: input.code,
      stdout: input.stdout,
      stderr: input.stderr,
    },
  });
}

export function supportsVerboseModelsCommandFailure(stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`.toLowerCase();
  return (
    combined.includes("unknown argument: verbose") ||
    combined.includes("unknown option: verbose") ||
    combined.includes("unknown flag: --verbose") ||
    combined.includes("unknown option: --verbose") ||
    combined.includes("unrecognized flag: --verbose") ||
    combined.includes("unrecognized option: --verbose")
  );
}

export function openCodeQuestionId(
  index: number,
  question: QuestionRequest["questions"][number],
): string {
  const header = question.header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-");
  return header.length > 0 ? `question-${index}-${header}` : `question-${index}`;
}

// OpenCode file parts reject many document MIME types; keep native parts to images.
export function toOpenCodeFileParts(input: {
  readonly attachments: ReadonlyArray<ChatAttachment> | undefined;
  readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
}): Array<FilePartInput> {
  const parts: Array<FilePartInput> = [];

  for (const attachment of input.attachments ?? []) {
    if (attachment.type !== "image") {
      continue;
    }

    const attachmentPath = input.resolveAttachmentPath(attachment);
    if (!attachmentPath) {
      continue;
    }

    parts.push({
      type: "file",
      mime: attachment.mimeType,
      filename: attachment.name,
      url: pathToFileURL(attachmentPath).href,
    });
  }

  return parts;
}

export function buildOpenCodePermissionRules(
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode = "default",
): PermissionRuleset {
  if (interactionMode === "plan") {
    // OpenCode evaluates the last matching rule. Start closed, then allow only
    // read-only planning tools. This also blocks custom/MCP tools and future
    // mutating tools that a short denylist would accidentally leave enabled.
    return [
      { permission: "*", pattern: "*", action: "deny" },
      { permission: "read", pattern: "*", action: "allow" },
      { permission: "glob", pattern: "*", action: "allow" },
      { permission: "grep", pattern: "*", action: "allow" },
      { permission: "list", pattern: "*", action: "allow" },
      { permission: "lsp", pattern: "*", action: "allow" },
      { permission: "webfetch", pattern: "*", action: "allow" },
      { permission: "websearch", pattern: "*", action: "allow" },
      { permission: "codesearch", pattern: "*", action: "allow" },
      { permission: "todoread", pattern: "*", action: "allow" },
      { permission: "todowrite", pattern: "*", action: "allow" },
      { permission: "question", pattern: "*", action: "allow" },
    ];
  }

  const runtimeRules: PermissionRuleset =
    runtimeMode === "full-access"
      ? [{ permission: "*", pattern: "*", action: "allow" }]
      : [
          { permission: "*", pattern: "*", action: "ask" },
          { permission: "bash", pattern: "*", action: "ask" },
          { permission: "edit", pattern: "*", action: "ask" },
          { permission: "webfetch", pattern: "*", action: "ask" },
          { permission: "websearch", pattern: "*", action: "ask" },
          { permission: "codesearch", pattern: "*", action: "ask" },
          { permission: "external_directory", pattern: "*", action: "ask" },
          { permission: "doom_loop", pattern: "*", action: "ask" },
          { permission: "question", pattern: "*", action: "allow" },
        ];

  return runtimeRules;
}

export function buildOpenCodeServerProcessEnv(input: {
  readonly cliSpec?: OpenCodeCompatibleCliSpec;
  readonly experimentalWebSockets?: boolean;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly environment?: Readonly<Record<string, string>>;
  readonly instanceId?: string;
  readonly homeDir?: string;
  readonly isolationRootDir?: string;
}): NodeJS.ProcessEnv {
  const cliSpec = input.cliSpec ?? OPENCODE_CLI_SPEC;
  const accountIsolatedEnv = buildProviderProcessEnv({
    driver: openCodeProcessEnvDriver(cliSpec),
    ...(input.baseEnv !== undefined ? { env: input.baseEnv } : {}),
    ...(input.environment !== undefined ? { environment: input.environment } : {}),
    ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
    ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
    ...(input.isolationRootDir !== undefined ? { isolationRootDir: input.isolationRootDir } : {}),
  });
  return buildOpenCodeServerLaunchEnv({
    baseEnv: accountIsolatedEnv,
    ...(input.experimentalWebSockets !== undefined
      ? { experimentalWebSockets: input.experimentalWebSockets }
      : {}),
  });
}

export function toOpenCodePermissionReply(
  decision: ProviderApprovalDecision,
): "once" | "always" | "reject" {
  switch (decision) {
    case "accept":
      return "once";
    case "acceptForSession":
      return "always";
    case "decline":
    case "cancel":
    default:
      return "reject";
  }
}

export function toOpenCodeQuestionAnswers(
  request: QuestionRequest,
  answers: Record<string, unknown>,
): Array<QuestionAnswer> {
  return request.questions.map((question, index) => {
    const raw =
      answers[openCodeQuestionId(index, question)] ??
      answers[question.header] ??
      answers[question.question];
    if (Array.isArray(raw)) {
      return raw.filter((value): value is string => typeof value === "string");
    }
    if (typeof raw === "string") {
      return raw.trim().length > 0 ? [raw] : [];
    }
    return [];
  });
}

function ensureRuntimeError(
  operation: OpenCodeRuntimeError["operation"],
  detail: string,
  cause: unknown,
): OpenCodeRuntimeError {
  return OpenCodeRuntimeError.is(cause)
    ? cause
    : new OpenCodeRuntimeError({ operation, detail, cause });
}

const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  Stream.runFold(
    stream,
    () => "",
    (acc, chunk) => acc + new TextDecoder().decode(chunk),
  );

export interface OpenCodeRuntimeLiveOptions extends ProviderProcessTeardownPreparationOptions {
  readonly netService?: NetServiceShape;
  readonly fetchImpl?: (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

const makeOpenCodeRuntime = (options?: OpenCodeRuntimeLiveOptions) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const netService = yield* NetService;
    const pooledServerScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    const pooledServerMutex = yield* Semaphore.make(1);
    const pooledServers = new Map<string, PooledOpenCodeServer>();
    // State identities whose server tree was detached without process-exit proof.
    // A later start must not spawn a second server over the same provider state
    // until a retried teardown proves the old tree stopped.
    const unretiredServerIdentities = new Set<string>();
    // Every outstanding unproven teardown per identity, deduped by process id and
    // dropped once proven. The identity clears only when all of them prove. The
    // fiber is retained so a canceled waiter cannot start a duplicate teardown.
    const pendingTeardownProofs = new Map<
      string,
      Map<
        number,
        {
          readonly prove: Effect.Effect<boolean, OpenCodeRuntimeError>;
          fiber?: Fiber.Fiber<boolean, never> | undefined;
          /** Last reported failure, so shutdown can propagate it instead of a generic error. */
          failure?: unknown;
        }
      >
    >();
    const teardownProcessTree = options?.teardownProcessTree ?? teardownProviderProcessTree;
    // The identity a connect resolved at launch, kept for explicit retries:
    // re-resolving after a symlink retarget could name a different state.
    const launchStateIdentities = new WeakMap<object, string>();

    // One gate per provider state identity serializes launches with teardowns of
    // the same state. Keys are data roots, not per-thread isolation keys, so the
    // map stays small.
    const stateIdentityGates = new Map<
      string,
      { readonly mutex: Semaphore.Semaphore; pendingTeardowns: number }
    >();

    const stateIdentityGate = Effect.fn("stateIdentityGate")(function* (stateIdentity: string) {
      const existing = stateIdentityGates.get(stateIdentity);
      if (existing !== undefined) return existing;
      const created = { mutex: yield* Semaphore.make(1), pendingTeardowns: 0 };
      stateIdentityGates.set(stateIdentity, created);
      return created;
    });

    // Runs a server-scope teardown under the identity gate. A launch cannot check
    // the quarantine while this teardown is queued or running, and the unretired
    // mark is published before the gate is released.
    const runGatedTeardown = <E>(
      stateIdentity: string,
      teardown: Effect.Effect<void, E>,
    ): Effect.Effect<Exit.Exit<void, E>> =>
      Effect.gen(function* () {
        const gate = yield* stateIdentityGate(stateIdentity);
        gate.pendingTeardowns += 1;
        return yield* gate.mutex
          .withPermit(
            Effect.gen(function* () {
              const exit = yield* Effect.exit(teardown);
              if (Exit.isFailure(exit)) unretiredServerIdentities.add(stateIdentity);
              return exit;
            }),
          )
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                gate.pendingTeardowns -= 1;
              }),
            ),
          );
      });

    // Holds the identity gate across the quarantine check and the launch itself,
    // so a teardown of the same state cannot slip between them. Lock order is
    // always pooled-server mutex first, then this gate.
    const launchWithStateGate = <A, E, R>(
      stateIdentity: string,
      displayName: string,
      launch: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | OpenCodeRuntimeError, R> =>
      Effect.gen(function* () {
        const gate = yield* stateIdentityGate(stateIdentity);
        return yield* gate.mutex.withPermit(
          Effect.gen(function* () {
            if (gate.pendingTeardowns > 0) {
              return yield* new OpenCodeRuntimeError({
                operation: "stopOpenCodeServerProcess",
                detail: `Refusing to start a replacement ${displayName} server: a teardown of the same provider state is still running.`,
              });
            }
            yield* ensureProviderStateRetired(stateIdentity, displayName);
            return yield* launch;
          }),
        );
      });

    // A start may only proceed when every retained unproven teardown of this
    // provider state has been proven. It lives at the shared launch boundary so
    // direct starts (for example text generation) cannot bypass it.
    const ensureProviderStateRetired = Effect.fn("ensureProviderStateRetired")(function* (
      stateIdentity: string,
      displayName: string,
    ) {
      if (!unretiredServerIdentities.has(stateIdentity)) return;
      const proofs = pendingTeardownProofs.get(stateIdentity);
      if (proofs !== undefined) {
        for (const [pid, proof] of [...proofs]) {
          // Run each proof in a runtime-owned fiber: canceling the launch that
          // waits for it must not discard a teardown that already succeeded or
          // start a second teardown for the same child.
          proof.fiber ??= yield* proof.prove.pipe(
            Effect.catchCause(() => Effect.succeed(false)),
            Effect.tap((proved) =>
              proved
                ? Effect.sync(() => {
                    const current = pendingTeardownProofs.get(stateIdentity);
                    if (current?.get(pid) !== proof) return;
                    current.delete(pid);
                    // The proof fiber can finish after every waiter was
                    // canceled: clear the quarantine with the last proof.
                    if (current.size === 0) {
                      pendingTeardownProofs.delete(stateIdentity);
                      unretiredServerIdentities.delete(stateIdentity);
                    }
                  })
                : Effect.void,
            ),
            Effect.forkIn(pooledServerScope),
          );
          const proved = yield* Fiber.join(proof.fiber);
          // A settled retry that failed keeps the identity quarantined but is
          // dropped so the next launch retries instead of reusing a dead result.
          if (!proved && proof.fiber !== undefined) proof.fiber = undefined;
        }
      }
      if (proofs === undefined || proofs.size > 0) {
        return yield* new OpenCodeRuntimeError({
          operation: "stopOpenCodeServerProcess",
          detail: `Refusing to start a replacement ${displayName} server: the previous server process tree for this provider state was not proven stopped.`,
        });
      }
      unretiredServerIdentities.delete(stateIdentity);
      pendingTeardownProofs.delete(stateIdentity);
    });

    const runOpenCodeCommand: OpenCodeRuntimeShape["runOpenCodeCommand"] = (input) =>
      Effect.gen(function* () {
        const childEnv = yield* Effect.try({
          try: () =>
            buildOpenCodeServerProcessEnv({
              ...(input.cliSpec !== undefined ? { cliSpec: input.cliSpec } : {}),
              ...(input.environment !== undefined ? { environment: input.environment } : {}),
              ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
              ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
              ...(input.isolationRootDir !== undefined
                ? { isolationRootDir: input.isolationRootDir }
                : {}),
            }),
          catch: (cause) =>
            new OpenCodeRuntimeError({
              operation: "runOpenCodeCommand",
              detail: `Failed to prepare private account home: ${openCodeRuntimeErrorDetail(cause)}`,
              cause,
            }),
        });
        const child = yield* spawner.spawn(
          makeEffectProcessCommand(expandHomePath(input.binaryPath), input.args, {
            ...(input.cwd ? { cwd: expandHomePath(input.cwd) } : {}),
            env: childEnv,
          }),
        );
        const [stdout, stderr, code] = yield* Effect.all(
          [
            collectStreamAsString(child.stdout),
            collectStreamAsString(child.stderr),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        const exitCode = Number(code);
        if (isWindowsShellCommandMissingResult({ code: exitCode, stderr })) {
          return yield* new OpenCodeRuntimeError({
            operation: "runOpenCodeCommand",
            detail: `spawn ${input.binaryPath} ENOENT`,
          });
        }
        return {
          stdout,
          stderr,
          code: exitCode,
        } satisfies OpenCodeCommandResult;
      }).pipe(
        Effect.scoped,
        Effect.mapError((cause) => {
          const detail = openCodeRuntimeErrorDetail(cause);
          return ensureRuntimeError(
            "runOpenCodeCommand",
            `Failed to execute '${input.binaryPath} ${input.args.join(" ")}': ${detail}${missingCliHint(input.cliSpec ?? OPENCODE_CLI_SPEC, detail)}`,
            cause,
          );
        }),
      );

    const startOpenCodeServerProcess: OpenCodeRuntimeShape["startOpenCodeServerProcess"] = (
      input,
    ) =>
      Effect.gen(function* () {
        const runtimeScope = yield* Scope.Scope;
        const cliSpec = input.cliSpec ?? OPENCODE_CLI_SPEC;
        const serverStateIdentity =
          input.resolvedStateIdentity ?? (yield* pooledServerStateIdentity(input));
        // Pre-exit descendants retained for a teardown that may start after exit.
        const ownershipSnapshotRef = yield* Ref.make<CapturedProcessTree | null>(null);

        const hostname = input.hostname ?? DEFAULT_HOSTNAME;
        const port =
          input.port ??
          (yield* netService.findAvailablePort(0).pipe(
            Effect.mapError(
              (cause) =>
                new OpenCodeRuntimeError({
                  operation: "startOpenCodeServerProcess",
                  detail: `Failed to find available port: ${openCodeRuntimeErrorDetail(cause)}`,
                  cause,
                }),
            ),
          ));
        const timeoutMs = input.timeoutMs ?? DEFAULT_OPENCODE_SERVER_TIMEOUT_MS;
        const args = ["serve", "--hostname", hostname, "--port", String(port)];
        // Protect managed servers that support the environment-based auth contract.
        // Keep the credential with the process so every SDK client can authenticate.
        const configuredServerPassword = process.env.OPENCODE_SERVER_PASSWORD;
        const serverPassword =
          configuredServerPassword && configuredServerPassword.length > 0
            ? configuredServerPassword
            : randomBytes(32).toString("base64url");
        const childEnv = yield* Effect.try({
          try: () =>
            buildOpenCodeServerProcessEnv({
              cliSpec,
              ...(input.environment !== undefined ? { environment: input.environment } : {}),
              ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
              ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
              ...(input.isolationRootDir !== undefined
                ? { isolationRootDir: input.isolationRootDir }
                : {}),
              ...(input.experimentalWebSockets !== undefined
                ? { experimentalWebSockets: input.experimentalWebSockets }
                : {}),
            }),
          catch: (cause) =>
            new OpenCodeRuntimeError({
              operation: "startOpenCodeServerProcess",
              detail: `Failed to prepare private account home: ${openCodeRuntimeErrorDetail(cause)}`,
              cause,
            }),
        });
        childEnv.OPENCODE_SERVER_USERNAME = cliSpec.serverAuthUsername;
        childEnv.OPENCODE_SERVER_PASSWORD = serverPassword;
        // V2 gives this name precedence over the legacy variable, including an
        // inherited value from another OpenCode instance.
        childEnv.OPENCODE_PASSWORD = serverPassword;
        const preparationStartedAt = yield* Clock.currentTimeMillis;
        // One budget covers observer preparation, ownership scans, and the
        // readiness wait; scans may not extend the startup deadline.
        const startupDeadline = preparationStartedAt + timeoutMs;
        const remainingStartupBudget = Clock.currentTimeMillis.pipe(
          Effect.map((now) => Math.max(0, startupDeadline - now)),
        );
        const preparedTeardown = yield* Effect.acquireRelease(
          Effect.sync(() => prepareProviderProcessTeardown(options, timeoutMs)),
          (prepared) => Effect.sync(() => prepared.dispose()),
        ).pipe(Effect.provideService(Scope.Scope, runtimeScope));
        const captureOwnedProcessTree = (rootPid: number) =>
          Effect.gen(function* () {
            const remainingMs = yield* remainingStartupBudget;
            if (remainingMs <= 0) return null;
            const capture = preparedTeardown.captureOwnedProcessTree;
            const scanned =
              capture !== undefined
                ? Effect.tryPromise({
                    try: () => capture(rootPid, remainingMs),
                    catch: (cause) => cause,
                  }).pipe(Effect.catch(() => Effect.succeed(null)))
                : captureOwnershipSnapshot(rootPid);
            return yield* scanned.pipe(
              Effect.timeoutOption(remainingMs),
              Effect.map(Option.getOrElse(() => null)),
            );
          });
        const waitUntilReady = preparedTeardown.waitUntilReady;
        let remainingStartupTimeoutMs = timeoutMs;
        if (waitUntilReady) {
          // Finish a real initial process-table query before there is a provider
          // to own. This consumes startup time, never a teardown proof window.
          const ready = yield* Effect.tryPromise({
            try: () => waitUntilReady(),
            catch: (cause) =>
              new OpenCodeRuntimeError({
                operation: "startOpenCodeServerProcess",
                detail: `Failed to prepare the Windows process observer before spawning ${cliSpec.displayName}: ${openCodeRuntimeErrorDetail(cause)}`,
                cause,
              }),
          }).pipe(Effect.timeoutOption(timeoutMs));
          remainingStartupTimeoutMs = yield* remainingStartupBudget;
          if (Option.isNone(ready) || !ready.value || remainingStartupTimeoutMs <= 0) {
            return yield* new OpenCodeRuntimeError({
              operation: "startOpenCodeServerProcess",
              detail: `The Windows process observer did not become ready within the ${timeoutMs}ms startup budget; ${cliSpec.displayName} was not spawned.`,
            });
          }
        }
        const child = yield* launchWithStateGate(
          serverStateIdentity,
          cliSpec.displayName,
          spawnProviderProcess(
            {
              // Own the returned native handle before cancellation can resume.
              // Settings lookup and all provider readiness remain interruptible.
              spawn: (command) =>
                Effect.acquireRelease(spawner.spawn(command), (child) =>
                  Effect.gen(function* () {
                    const ownershipSnapshot = yield* Ref.get(ownershipSnapshotRef);
                    const groupPid = ownershipGroupPid(child);
                    const teardown = Effect.gen(function* () {
                      const result = yield* Effect.tryPromise({
                        try: async () => {
                          try {
                            return await teardownEffectProcessTree(
                              child,
                              preparedTeardown.teardownProcessTree,
                              ownershipSnapshot ?? undefined,
                              groupPid,
                            );
                          } finally {
                            preparedTeardown.dispose();
                          }
                        },
                        catch: (cause) =>
                          new OpenCodeRuntimeError({
                            operation: "stopOpenCodeServerProcess",
                            detail: `Failed to prove ${cliSpec.displayName} server process-tree exit: ${openCodeRuntimeErrorDetail(cause)}`,
                            cause,
                          }),
                      });
                      // A snapshot taken after the root exited cannot prove that
                      // its reparented descendants are gone, even when the kill
                      // succeeded. Only lifetime-scoped evidence (the owned
                      // process group) can.
                      if (
                        !acceptsPostExitProof(
                          result,
                          groupPid !== undefined,
                          input.isToolSettlementComplete?.() ?? true,
                        )
                      ) {
                        return yield* new OpenCodeRuntimeError({
                          operation: "stopOpenCodeServerProcess",
                          detail: `Failed to prove ${cliSpec.displayName} server process-tree exit: the process snapshot was taken after the root exited.`,
                        });
                      }
                    });
                    // Every launch path runs this finalizer, so the gate must be
                    // taken here rather than around a pooled scope only.
                    const closeExit = yield* runGatedTeardown(serverStateIdentity, teardown);
                    if (Exit.isFailure(closeExit)) {
                      // Keep the survivors this attempt verified: the retry
                      // must check the same identities, not an older snapshot.
                      yield* retainUnprovenDescendants(
                        ownershipSnapshotRef,
                        Cause.squash(closeExit.cause),
                      );
                      // Keep the child handle and a proof that can still be
                      // retried; the identity stays blocked until it succeeds.
                      const proofs = pendingTeardownProofs.get(serverStateIdentity) ?? new Map();
                      proofs.set(Number(child.pid), {
                        prove: retryProviderTeardownProof(
                          child,
                          teardownProcessTree,
                          ownershipSnapshotRef,
                          input.isToolSettlementComplete,
                        ),
                        failure: Cause.squash(closeExit.cause),
                      });
                      pendingTeardownProofs.set(serverStateIdentity, proofs);
                      // A finalizer cannot fail with a typed error; keep the
                      // cause as a defect so the close still reports it.
                      return yield* Effect.die(Cause.squash(closeExit.cause));
                    }
                  }),
                ),
            },
            expandHomePath(input.binaryPath),
            args,
            {
              env: childEnv,
              ...(input.cwd ? { cwd: expandHomePath(input.cwd) } : {}),
              // POSIX: own a process group so group membership survives root exit
              // and can prove the whole server tree stopped. Windows keeps the
              // attached launch its taskkill /T tree control depends on.
              detached: ownsProviderProcessGroup(),
              killSignal: "SIGKILL",
              forceKillAfter: "1500 millis",
            },
          ).pipe(
            Effect.provideService(Scope.Scope, runtimeScope),
            Effect.mapError((cause) => {
              const detail = openCodeRuntimeErrorDetail(cause);
              return new OpenCodeRuntimeError({
                operation: "startOpenCodeServerProcess",
                detail: `Failed to spawn OpenCode server process: ${detail}${missingCliHint(cliSpec, detail)}`,
                cause,
              });
            }),
          ),
        );

        // Monitoring starts before the ownership scan so a slow process-table
        // query cannot delay stdout draining or exit observation.
        const stdoutRef = yield* Ref.make("");
        const stderrRef = yield* Ref.make("");
        const readyDeferred = yield* Deferred.make<string, OpenCodeRuntimeError>();

        const setReadyFromStdoutChunk = (chunk: string) =>
          Ref.updateAndGet(stdoutRef, (stdout) => `${stdout}${chunk}`).pipe(
            Effect.flatMap((nextStdout) => {
              const parsed = parseServerUrlFromOutput(nextStdout, cliSpec.serverReadyPrefix);
              return parsed
                ? Deferred.succeed(readyDeferred, parsed).pipe(Effect.ignore)
                : Effect.void;
            }),
          );

        const stdoutFiber = yield* child.stdout.pipe(
          Stream.decodeText(),
          Stream.runForEach(setReadyFromStdoutChunk),
          Effect.ignore,
          Effect.forkIn(runtimeScope),
        );
        const stderrFiber = yield* child.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) => Ref.update(stderrRef, (stderr) => `${stderr}${chunk}`)),
          Effect.ignore,
          Effect.forkIn(runtimeScope),
        );

        const exitFiber = yield* child.exitCode.pipe(
          Effect.flatMap((code) =>
            Effect.gen(function* () {
              const stdout = yield* Ref.get(stdoutRef);
              const stderr = yield* Ref.get(stderrRef);
              const redactedStdout = redactStartupOutput(stdout);
              const redactedStderr = redactStartupOutput(stderr);
              const exitCode = Number(code);
              yield* Deferred.fail(
                readyDeferred,
                new OpenCodeRuntimeError({
                  operation: "startOpenCodeServerProcess",
                  detail: formatOpenCodeServerStartupDetail({
                    displayName: cliSpec.displayName,
                    summary: `${cliSpec.displayName} server exited before startup completed (code: ${String(exitCode)}).`,
                    binaryPath: input.binaryPath,
                    args,
                    readyPrefix: cliSpec.serverReadyPrefix,
                    stdout: redactedStdout,
                    stderr: redactedStderr,
                  }),
                  cause: {
                    exitCode,
                    stdout: redactedStdout,
                    stderr: redactedStderr,
                    binaryPath: input.binaryPath,
                    args,
                    readyPrefix: cliSpec.serverReadyPrefix,
                  },
                }),
              ).pipe(Effect.ignore);
            }),
          ),
          Effect.ignore,
          Effect.forkIn(runtimeScope),
        );

        // Ownership from launch: a server that exits before readiness never
        // reaches the readiness snapshot below. The scan is bounded by what is
        // left of the startup budget and runs after monitoring started.
        const launchSnapshot = yield* captureOwnedProcessTree(Number(child.pid));
        yield* Ref.set(ownershipSnapshotRef, launchSnapshot);
        remainingStartupTimeoutMs = yield* remainingStartupBudget;

        const readyExit = yield* Effect.exit(
          Deferred.await(readyDeferred).pipe(Effect.timeoutOption(remainingStartupTimeoutMs)),
        );

        yield* Fiber.interrupt(stdoutFiber).pipe(Effect.ignore);
        yield* Fiber.interrupt(stderrFiber).pipe(Effect.ignore);

        if (Exit.isFailure(readyExit)) {
          yield* Fiber.interrupt(exitFiber).pipe(Effect.ignore);
          const squashed = Cause.squash(readyExit.cause);
          return yield* ensureRuntimeError(
            "startOpenCodeServerProcess",
            [
              `Failed while waiting for ${cliSpec.displayName} server startup:`,
              openCodeRuntimeErrorDetail(squashed),
            ].join(" "),
            squashed,
          );
        }

        const readyOption = readyExit.value;
        if (Option.isNone(readyOption)) {
          yield* Fiber.interrupt(exitFiber).pipe(Effect.ignore);
          const stdout = yield* Ref.get(stdoutRef);
          const stderr = yield* Ref.get(stderrRef);
          const redactedStdout = redactStartupOutput(stdout);
          const redactedStderr = redactStartupOutput(stderr);
          return yield* new OpenCodeRuntimeError({
            operation: "startOpenCodeServerProcess",
            detail: formatOpenCodeServerStartupDetail({
              displayName: cliSpec.displayName,
              summary: `Timed out waiting for ${cliSpec.displayName} server start after ${timeoutMs}ms.`,
              binaryPath: input.binaryPath,
              args,
              readyPrefix: cliSpec.serverReadyPrefix,
              stdout: redactedStdout,
              stderr: redactedStderr,
            }),
            cause: {
              timeoutMs,
              stdout: redactedStdout,
              stderr: redactedStderr,
              binaryPath: input.binaryPath,
              args,
              readyPrefix: cliSpec.serverReadyPrefix,
            },
          });
        }

        // V2 readiness is /api/info. V1 serves HTML for unknown routes, so its
        // fallback must prove the provider API rather than accepting that shell.
        const probeUrl = `${readyOption.value.replace(/\/$/, "")}/provider`;
        const fetchImpl = options?.fetchImpl ?? fetch;
        const probeHeaders = {
          Authorization: `Basic ${Buffer.from(`${cliSpec.serverAuthUsername}:${serverPassword}`, "utf8").toString("base64")}`,
        };
        let probeStatus: number | null = null;
        let surfaceConfirmed = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (attempt > 0) yield* Effect.sleep(250);
          const protocolExit = yield* Effect.exit(
            Effect.tryPromise({
              try: (signal) =>
                detectOpenCodeProtocol({
                  baseUrl: readyOption.value,
                  headers: probeHeaders,
                  signal,
                  fetch: fetchImpl,
                }),
              catch: (cause) =>
                new OpenCodeRuntimeError({
                  operation: "startOpenCodeServerProcess",
                  detail: openCodeRuntimeErrorDetail(cause),
                  cause,
                }),
            }),
          );
          if (Exit.isFailure(protocolExit)) {
            if (attempt === 2) return yield* Effect.failCause(protocolExit.cause);
            continue;
          }
          if (protocolExit.value === "v2") {
            surfaceConfirmed = true;
            break;
          }
          const response = yield* Effect.promise(() =>
            fetchImpl(probeUrl, {
              headers: probeHeaders,
              signal: AbortSignal.timeout(5_000),
            }).then(
              (result) => result,
              () => null,
            ),
          );
          if (response?.ok && response.headers.get("content-type")?.includes("application/json")) {
            const body: unknown = yield* Effect.promise(() => response.json().catch(() => null));
            if (body && typeof body === "object" && "all" in body && Array.isArray(body.all)) {
              surfaceConfirmed = true;
              break;
            }
          }
          if (response !== null && (response.status === 404 || response.status === 405)) {
            return yield* new OpenCodeRuntimeError({
              operation: "startOpenCodeServerProcess",
              detail: `${cliSpec.displayName} server does not serve a supported V1 or V2 API (GET /provider → HTTP ${response.status}). Check the CLI binary path in provider settings.`,
            });
          }
          probeStatus = response === null ? null : response.status;
        }
        if (!surfaceConfirmed) {
          return yield* new OpenCodeRuntimeError({
            operation: "startOpenCodeServerProcess",
            detail: `${cliSpec.displayName} server did not pass the API readiness probe after 3 attempts (GET /provider → ${probeStatus === null ? "unreachable" : `HTTP ${probeStatus}`}).${probeStatus === 401 || probeStatus === 403 ? " The server rejected the credentials it was started with; report this as a bug." : ""}`,
          });
        }

        // Retain the owned tree while the root is still alive: a teardown that
        // starts after exit cannot see reparented descendants. This scan is taken
        // after readiness, so it covers the whole startup interval, and it is
        // flagged as such. It is still bounded by the startup budget.
        const readinessSnapshot = yield* captureOwnedProcessTree(Number(child.pid));
        // A scan taken after the root exited can be complete but empty (children
        // reparented): that is not ownership evidence, and this connection must
        // not be returned for a dead server.
        const rootAliveAfterReadinessScan = yield* child.isRunning.pipe(
          Effect.orElseSucceed(() => false),
        );
        if (!rootAliveAfterReadinessScan) {
          return yield* new OpenCodeRuntimeError({
            operation: "startOpenCodeServerProcess",
            detail: `${cliSpec.displayName} server exited during the post-readiness process scan.`,
          });
        }
        // Keep the readiness scan only when it completed; an incomplete scan
        // must not discard the launch snapshot. Merge instead of replacing so a
        // helper that already left the parent tree stays retained.
        yield* Ref.update(ownershipSnapshotRef, (current) => {
          if (readinessSnapshot === null || readinessSnapshot.captureComplete === false) {
            return current;
          }
          const launchDescendants = current?.descendants ?? [];
          return {
            ...readinessSnapshot,
            descendants: mergeOwnedDescendants(
              { descendants: launchDescendants, captureComplete: true },
              readinessSnapshot.descendants,
            ).descendants,
          };
        });

        return {
          url: readyOption.value,
          serverPassword,
          exitCode: child.exitCode.pipe(
            Effect.map(Number),
            Effect.orElseSucceed(() => 0),
          ),
        } satisfies OpenCodeServerProcess;
      });

    const cancelPooledServerIdleClose = Effect.fn("cancelPooledServerIdleClose")(function* (
      pooledServer: PooledOpenCodeServer,
    ) {
      const idleCloseFiber = pooledServer.idleCloseFiber;
      pooledServer.idleCloseFiber = null;
      if (idleCloseFiber !== null) {
        yield* Fiber.interrupt(idleCloseFiber).pipe(Effect.ignore);
      }
    });

    const detachPooledServer = Effect.fn("detachPooledServer")(function* (
      pooledServer: PooledOpenCodeServer,
    ) {
      pooledServers.delete(pooledServer.key);
      pooledServer.refCount = 0;
      yield* cancelPooledServerIdleClose(pooledServer);
    });

    const closePooledServer = Effect.fn("closePooledServer")(function* (
      pooledServer: PooledOpenCodeServer,
    ) {
      // Keep the pool entry authoritative while scope finalization proves the server tree exited.
      // Acquirers serialize on pooledServerMutex and cannot observe a replacement before proof.
      yield* cancelPooledServerIdleClose(pooledServer);

      const exitWatchFiber = pooledServer.exitWatchFiber;
      pooledServer.exitWatchFiber = null;
      if (exitWatchFiber !== null) {
        yield* Fiber.interrupt(exitWatchFiber).pipe(Effect.ignore);
      }

      // Detach whatever proof says: a tree that could not be proven gone must not
      // stay registered, or the next acquire would reuse a half-closed scope.
      // The state identity stays unretired, so no replacement server may start
      // over provider state the old tree might still hold.
      // The process finalizer inside this close takes the state gate, so the
      // teardown is serialized with same-state launches on every path.
      const closeExit = yield* Effect.exit(Scope.close(pooledServer.scope, Exit.void));
      pooledServer.closeExit = closeExit;
      yield* detachPooledServer(pooledServer);
      if (Exit.isFailure(closeExit)) {
        yield* Effect.logError("OpenCode server pool entry closed without process-exit proof", {
          poolKey: pooledServer.key,
          cause: Cause.pretty(closeExit.cause),
        });
        return yield* Effect.failCause(closeExit.cause);
      }
    });

    const schedulePooledServerIdleClose = Effect.fn("schedulePooledServerIdleClose")(function* (
      pooledServer: PooledOpenCodeServer,
    ) {
      yield* cancelPooledServerIdleClose(pooledServer);
      const idleCloseFiber = yield* Effect.sleep(OPENCODE_LOCAL_SERVER_IDLE_TTL_MS).pipe(
        Effect.andThen(
          pooledServerMutex.withPermit(
            Effect.gen(function* () {
              if (
                pooledServers.get(pooledServer.key) !== pooledServer ||
                pooledServer.refCount > 0
              ) {
                return;
              }
              pooledServer.idleCloseFiber = null;
              // closePooledServer reports an unproven teardown itself.
              yield* closePooledServer(pooledServer).pipe(Effect.ignore);
            }),
          ),
        ),
        Effect.forkIn(pooledServerScope),
      );
      pooledServer.idleCloseFiber = idleCloseFiber;
    });

    const watchPooledServerExit = Effect.fn("watchPooledServerExit")(function* (
      pooledServer: PooledOpenCodeServer,
    ) {
      const exitWatchFiber = yield* pooledServer.server.exitCode.pipe(
        Effect.flatMap(() =>
          pooledServerMutex.withPermit(
            Effect.gen(function* () {
              if (pooledServers.get(pooledServer.key) !== pooledServer) {
                return;
              }
              pooledServer.exitWatchFiber = null;
              // Same invariant as closePooledServer: a process that exited but whose
              // tree cannot be proven gone must not stay registered. The helper
              // reports the unproven teardown instead of dropping it silently.
              yield* closePooledServer(pooledServer).pipe(Effect.ignore);
            }),
          ),
        ),
        Effect.ignore,
        Effect.forkIn(pooledServerScope),
      );
      pooledServer.exitWatchFiber = exitWatchFiber;
    });

    const acquirePooledServer = (input: {
      readonly binaryPath: string;
      readonly cliSpec?: OpenCodeCompatibleCliSpec;
      readonly cwd?: string;
      readonly port?: number;
      readonly hostname?: string;
      readonly timeoutMs?: number;
      readonly experimentalWebSockets?: boolean;
      readonly poolIsolationKey?: string;
      readonly environment?: Readonly<Record<string, string>>;
      readonly instanceId?: string;
      readonly homeDir?: string;
      readonly isolationRootDir?: string;
      /** Provider-level settlement of tool calls and child sessions at proof time. */
      readonly isToolSettlementComplete?: () => boolean;
      /** Receives the actual identity of the acquired (or attempted) server. */
      readonly stateIdentitySink?: { current?: string };
    }) =>
      pooledServerMutex.withPermit(
        Effect.gen(function* () {
          // Collapse ordinary aliases, but let the OS resolve parent traversal: resolving `..`
          // lexically can cross a symlink differently or hide a missing directory. Keep the same
          // spelling in both the pool key and spawn options, without adding filesystem work here.
          const { stateIdentitySink, ...launchInput } = input;
          const settlement: { current?: (() => boolean) | undefined } = {
            current: input.isToolSettlementComplete,
          };
          const hasParentTraversal = input.cwd?.split(/[\\/]/).includes("..");
          // node:path never expands `~` the way a shell would — a literal tilde
          // ENOENTs at spawn and would pool under the wrong key.
          const pooledInput = {
            ...launchInput,
            binaryPath: expandHomePath(input.binaryPath),
            ...(input.cwd
              ? {
                  cwd: hasParentTraversal
                    ? expandHomePath(input.cwd)
                    : resolvePath(expandHomePath(input.cwd)),
                }
              : {}),
            // Late-bound: a later lease on this pooled server can register its
            // own settlement check without restarting the process.
            isToolSettlementComplete: () => settlement.current?.() ?? true,
          };
          const key = pooledOpenCodeServerKey(pooledInput);
          const existing = pooledServers.get(key);
          if (existing) {
            // Reuse is bound to the pooled server's real identity, not a path
            // that may have been retargeted since it launched.
            if (stateIdentitySink !== undefined) stateIdentitySink.current = existing.stateIdentity;
            if (input.isToolSettlementComplete !== undefined) {
              existing.settlement.current = input.isToolSettlementComplete;
            }
            yield* cancelPooledServerIdleClose(existing);
            existing.refCount += 1;
            return existing;
          }
          const stateIdentity = yield* pooledServerStateIdentity(pooledInput);
          if (stateIdentitySink !== undefined) stateIdentitySink.current = stateIdentity;
          // Start lazily on first real use, then keep warm only while recent sessions need it.
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const serverScope = yield* Scope.make();
              const startedExit = yield* Effect.exit(
                restore(
                  startOpenCodeServerProcess({
                    ...pooledInput,
                    resolvedStateIdentity: stateIdentity,
                  }).pipe(Effect.provideService(Scope.Scope, serverScope)),
                ),
              );

              if (Exit.isFailure(startedExit)) {
                // The failed start still owns its server scope. A close that cannot
                // prove the process tree stopped must never look like a proven one:
                // keep its cause, block this provider state, and let the caller
                // classify the attempt as uncertain.
                const closeExit = yield* Effect.exit(Scope.close(serverScope, Exit.void));
                if (Exit.isFailure(closeExit)) {
                  return yield* Effect.failCause(Cause.combine(startedExit.cause, closeExit.cause));
                }
                return yield* Effect.failCause(startedExit.cause);
              }

              const pooledServer: PooledOpenCodeServer = {
                key,
                stateIdentity,
                settlement,
                server: startedExit.value,
                scope: serverScope,
                closeOnRelease: pooledInput.poolIsolationKey !== undefined,
                refCount: 1,
                idleCloseFiber: null,
                exitWatchFiber: null,
              };
              pooledServers.set(key, pooledServer);
              yield* watchPooledServerExit(pooledServer);
              return pooledServer;
            }),
          );
        }),
      );

    const releasePooledServer = (pooledServer: PooledOpenCodeServer) =>
      pooledServerMutex.withPermit(
        Effect.gen(function* () {
          if (pooledServers.get(pooledServer.key) !== pooledServer) {
            // The exit watcher may have retired this entry while a lease was
            // still held. Never lose its failed exit proof: the lease release
            // must report the same unproven teardown.
            const closeExit = pooledServer.closeExit;
            if (closeExit !== undefined && Exit.isFailure(closeExit)) {
              return yield* Effect.failCause(closeExit.cause);
            }
            return;
          }
          pooledServer.refCount = Math.max(0, pooledServer.refCount - 1);
          if (pooledServer.refCount === 0) {
            if (pooledServer.closeOnRelease) {
              yield* closePooledServer(pooledServer);
            } else {
              yield* schedulePooledServerIdleClose(pooledServer);
            }
          }
        }),
      );

    yield* Effect.addFinalizer(() =>
      pooledServerMutex.withPermit(
        Effect.gen(function* () {
          const failures: Array<Cause.Cause<never>> = [];
          for (const pooledServer of Array.from(pooledServers.values())) {
            // Shutdown must keep retiring the remaining entries even when one
            // cannot prove its tree stopped, but it must not report success.
            const closeExit = yield* Effect.exit(closePooledServer(pooledServer));
            if (Exit.isFailure(closeExit)) failures.push(closeExit.cause);
          }
          // Detached entries left their proof here; shutdown cannot report a
          // clean end while one of those provider trees is still unproven.
          if (unretiredServerIdentities.size > 0) {
            let propagated = false;
            for (const proofs of pendingTeardownProofs.values()) {
              for (const proof of proofs.values()) {
                failures.push(
                  Cause.die(
                    proof.failure ??
                      new OpenCodeRuntimeError({
                        operation: "stopOpenCodeServerProcess",
                        detail:
                          "Runtime shutdown left a provider state without process-exit proof.",
                      }),
                  ),
                );
                propagated = true;
              }
            }
            if (!propagated) {
              failures.push(
                Cause.die(
                  new OpenCodeRuntimeError({
                    operation: "stopOpenCodeServerProcess",
                    detail: `Runtime shutdown left ${unretiredServerIdentities.size} provider state(s) without process-exit proof.`,
                  }),
                ),
              );
            }
          }
          if (failures.length > 0) {
            return yield* Effect.failCause(
              failures.reduce((combined, cause) => Cause.combine(combined, cause)),
            );
          }
        }),
      ),
    );

    // Lazily load `@opencode-ai/sdk/v2` when an OpenCode server connection is requested
    // so servers without active OpenCode sessions skip ~29 ms of startup import cost.
    type CreateOpencodeClientFn = typeof import("@opencode-ai/sdk/v2").createOpencodeClient;
    let loadedCreateOpencodeClient: CreateOpencodeClientFn | null = null;
    let loadCreateOpencodeClientPromise: Promise<CreateOpencodeClientFn> | null = null;
    const ensureOpenCodeSdkLoaded = Effect.tryPromise({
      try: async () => {
        if (loadedCreateOpencodeClient) {
          return loadedCreateOpencodeClient;
        }
        loadCreateOpencodeClientPromise ??= import("@opencode-ai/sdk/v2").then((sdk) => {
          loadedCreateOpencodeClient = sdk.createOpencodeClient;
          return sdk.createOpencodeClient;
        });
        return await loadCreateOpencodeClientPromise;
      },
      catch: (cause) =>
        new OpenCodeRuntimeError({
          operation: "loadOpenCodeSdk",
          detail: cause instanceof Error ? cause.message : "Failed to load @opencode-ai/sdk/v2.",
          cause,
        }),
    });

    const connectToOpenCodeServer: OpenCodeRuntimeShape["connectToOpenCodeServer"] = (input) => {
      const serverUrl = input.serverUrl?.trim();
      if (serverUrl) {
        return ensureOpenCodeSdkLoaded.pipe(
          Effect.as({
            url: serverUrl,
            exitCode: null,
            external: true,
          }),
        );
      }

      return Effect.gen(function* () {
        const callerScope = yield* Scope.Scope;
        // Bind the retry identity to the server actually acquired: the pool may
        // reuse an older server even when a symlink now resolves elsewhere.
        const stateIdentitySink: { current?: string } = {};
        const [, pooledServer] = yield* Effect.all(
          [
            ensureOpenCodeSdkLoaded,
            acquirePooledServer({
              binaryPath: input.binaryPath,
              ...(input.cliSpec !== undefined ? { cliSpec: input.cliSpec } : {}),
              ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
              ...(input.port !== undefined ? { port: input.port } : {}),
              ...(input.hostname !== undefined ? { hostname: input.hostname } : {}),
              ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
              ...(input.experimentalWebSockets !== undefined
                ? { experimentalWebSockets: input.experimentalWebSockets }
                : {}),
              ...(input.poolIsolationKey !== undefined
                ? { poolIsolationKey: input.poolIsolationKey }
                : {}),
              ...(input.environment !== undefined ? { environment: input.environment } : {}),
              ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
              ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
              ...(input.isolationRootDir !== undefined
                ? { isolationRootDir: input.isolationRootDir }
                : {}),
              ...(input.isToolSettlementComplete !== undefined
                ? { isToolSettlementComplete: input.isToolSettlementComplete }
                : {}),
              stateIdentitySink,
            }),
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.onExit(() =>
            Effect.sync(() => {
              if (stateIdentitySink.current !== undefined) {
                launchStateIdentities.set(input, stateIdentitySink.current);
              }
            }),
          ),
        );
        yield* Scope.addFinalizer(callerScope, releasePooledServer(pooledServer));
        return {
          url: pooledServer.server.url,
          exitCode: pooledServer.server.exitCode,
          external: false,
          ...(pooledServer.server.serverPassword
            ? { serverPassword: pooledServer.server.serverPassword }
            : {}),
        };
      });
    };

    const createOpenCodeSdkClient: OpenCodeRuntimeShape["createOpenCodeSdkClient"] = (input) => {
      if (!loadedCreateOpencodeClient) {
        throw new Error(
          "OpenCode SDK client was requested before connectToOpenCodeServer loaded @opencode-ai/sdk/v2.",
        );
      }
      const headers = input.serverPassword
        ? {
            Authorization: `Basic ${Buffer.from(`${(input.cliSpec ?? OPENCODE_CLI_SPEC).serverAuthUsername}:${input.serverPassword}`, "utf8").toString("base64")}`,
          }
        : undefined;
      const client = loadedCreateOpencodeClient({
        baseUrl: input.baseUrl,
        directory: input.directory,
        ...(input.serverPassword
          ? {
              headers: {
                Authorization: `Basic ${Buffer.from(`${(input.cliSpec ?? OPENCODE_CLI_SPEC).serverAuthUsername}:${input.serverPassword}`, "utf8").toString("base64")}`,
              },
            }
          : {}),
        throwOnError: true,
      });
      return withOpenCodeV2Client(client, {
        baseUrl: input.baseUrl,
        directory: input.directory,
        ...(input.external === undefined ? {} : { external: input.external }),
        headers,
      });
    };

    const loadProviders = (client: OpencodeClient) =>
      runOpenCodeSdk("provider.list", (signal) => client.provider.list(undefined, { signal })).pipe(
        Effect.filterMapOrFail(
          (list) =>
            list.data
              ? Result.succeed(list.data)
              : Result.fail(
                  new OpenCodeRuntimeError({
                    operation: "provider.list",
                    detail: "OpenCode provider list was empty.",
                  }),
                ),
          (result) => result,
        ),
      );

    const loadAgents = (client: OpencodeClient) =>
      runOpenCodeSdk("app.agents", (signal) => client.app.agents(undefined, { signal })).pipe(
        Effect.map((result) => result.data ?? []),
      );

    const loadOptionalAgents = (client: OpencodeClient) =>
      loadAgents(client).pipe(
        Effect.timeoutOption("2 seconds"),
        Effect.map(Option.getOrElse((): ReadonlyArray<Agent> => [])),
        Effect.catch((cause) =>
          Effect.logDebug("OpenCode agent discovery skipped", {
            reason: openCodeRuntimeErrorDetail(cause),
          }).pipe(Effect.as([] as ReadonlyArray<Agent>)),
        ),
      );

    const loadConsoleState = (client: OpencodeClient) =>
      runOpenCodeSdk("experimental.console.get", (signal) =>
        client.experimental.console.get(undefined, { signal }),
      ).pipe(
        Effect.map((result) => result.data ?? null),
        // Console metadata is optional and should not block model discovery.
        Effect.timeoutOption("2 seconds"),
        Effect.map(Option.getOrElse(() => null)),
        Effect.catch(() => Effect.succeed(null)),
      );

    const loadOpenCodeInventory: OpenCodeRuntimeShape["loadOpenCodeInventory"] = (client) =>
      Effect.all([loadProviders(client), loadOptionalAgents(client), loadConsoleState(client)], {
        concurrency: "unbounded",
      }).pipe(
        Effect.map(([providerList, agents, consoleState]) => ({
          providerList,
          agents,
          consoleState,
        })),
      );

    const loadOpenCodePaths = (client: OpencodeClient) =>
      runOpenCodeSdk("path.get", () => client.path.get()).pipe(
        Effect.filterMapOrFail(
          (response) =>
            response.data
              ? Result.succeed(response.data as OpenCodePathInfo)
              : Result.fail(
                  new OpenCodeRuntimeError({
                    operation: "path.get",
                    detail: "OpenCode path.get returned no path payload.",
                  }),
                ),
          (result) => result,
        ),
      );

    const listOpenCodeCliModelsFromArgs = (input: {
      readonly binaryPath: string;
      readonly cliSpec?: OpenCodeCompatibleCliSpec;
      readonly cwd?: string;
      readonly args: ReadonlyArray<string>;
      readonly environment?: Readonly<Record<string, string>>;
      readonly instanceId?: string;
      readonly homeDir?: string;
      readonly isolationRootDir?: string;
    }) =>
      runOpenCodeCommand({
        binaryPath: input.binaryPath,
        ...(input.cliSpec !== undefined ? { cliSpec: input.cliSpec } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.environment !== undefined ? { environment: input.environment } : {}),
        ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
        ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
        ...(input.isolationRootDir !== undefined
          ? { isolationRootDir: input.isolationRootDir }
          : {}),
        args: input.args,
      }).pipe(
        Effect.flatMap((result) =>
          result.code === 0
            ? Effect.succeed(parseOpenCodeCliModelsOutput(result.stdout))
            : Effect.fail(
                toListModelsCommandError({
                  binaryPath: input.binaryPath,
                  args: input.args,
                  stdout: result.stdout,
                  stderr: result.stderr,
                  code: result.code,
                }),
              ),
        ),
      );

    const listOpenCodeCliModels: OpenCodeRuntimeShape["listOpenCodeCliModels"] = (input) =>
      listOpenCodeCliModelsFromArgs({
        binaryPath: input.binaryPath,
        ...(input.cliSpec !== undefined ? { cliSpec: input.cliSpec } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.environment !== undefined ? { environment: input.environment } : {}),
        ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
        ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
        ...(input.isolationRootDir !== undefined
          ? { isolationRootDir: input.isolationRootDir }
          : {}),
        args: ["models", "--verbose"],
      }).pipe(
        Effect.catch((error) => {
          if (!OpenCodeRuntimeError.is(error)) {
            return Effect.fail(error);
          }

          const cause = error.cause as
            | {
                readonly stdout?: string;
                readonly stderr?: string;
              }
            | undefined;
          if (
            !supportsVerboseModelsCommandFailure(cause?.stdout ?? "", cause?.stderr ?? "") &&
            !supportsVerboseModelsCommandFailure("", error.detail)
          ) {
            return Effect.fail(error);
          }

          // V2's background service has a shared default port across account homes.
          const supportsStandalone = /^\s*--standalone(?:\s|$)/m.test(
            `${cause?.stdout ?? ""}\n${cause?.stderr ?? ""}`,
          );
          return listOpenCodeCliModelsFromArgs({
            binaryPath: input.binaryPath,
            ...(input.cliSpec !== undefined ? { cliSpec: input.cliSpec } : {}),
            ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
            ...(input.environment !== undefined ? { environment: input.environment } : {}),
            ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
            ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
            ...(input.isolationRootDir !== undefined
              ? { isolationRootDir: input.isolationRootDir }
              : {}),
            args: supportsStandalone ? ["models", "--standalone"] : ["models"],
          });
        }),
      );

    const loadOpenCodeCredentialProviderIDs: OpenCodeRuntimeShape["loadOpenCodeCredentialProviderIDs"] =
      (client, providerList, cliSpec = OPENCODE_CLI_SPEC) => {
        // V2 derives these IDs from the catalog's enabled models. Reuse that
        // snapshot so selection cannot mix two different startup waves.
        if (isOpenCodeV2Client(client)) return Effect.succeed(providerList.connected);
        return Effect.gen(function* () {
          const pathInfo = yield* loadOpenCodePaths(client);
          const content = yield* Effect.tryPromise({
            try: () =>
              readOpenCodeAuthFileUtf8({
                homeDir: pathInfo.home,
                env: process.env,
                platform: process.platform,
                dataDirectoryName: cliSpec.dataDirectoryName,
              }),
            catch: (cause) =>
              new OpenCodeRuntimeError({
                operation: "readOpenCodeCredentialProviderIDs",
                detail: openCodeRuntimeErrorDetail(cause),
                cause,
              }),
          });
          return parseOpenCodeCredentialProviderIDs(content);
        }).pipe(
          // Credential metadata is optional; remote V2 discovery never reads a
          // local auth file on behalf of another machine or provider account.
          Effect.catch(() => Effect.succeed([])),
        );
      };

    const retryServerTeardown: NonNullable<OpenCodeRuntimeShape["retryServerTeardown"]> = (input) =>
      Effect.gen(function* () {
        // Prefer the identity this input resolved to at launch: a retargeted
        // symlink would otherwise produce a different key and skip the old tree.
        const stateIdentity =
          launchStateIdentities.get(input) ?? (yield* pooledServerStateIdentity(input));
        const gate = yield* stateIdentityGate(stateIdentity);
        yield* gate.mutex.withPermit(
          ensureProviderStateRetired(
            stateIdentity,
            (input.cliSpec ?? OPENCODE_CLI_SPEC).displayName,
          ),
        );
      });

    return {
      startOpenCodeServerProcess,
      connectToOpenCodeServer,
      retryServerTeardown,
      runOpenCodeCommand,
      createOpenCodeSdkClient,
      loadOpenCodeInventory,
      listOpenCodeCliModels,
      loadOpenCodeCredentialProviderIDs,
    } satisfies OpenCodeRuntimeShape;
  });

export class OpenCodeRuntime extends ServiceMap.Service<OpenCodeRuntime, OpenCodeRuntimeShape>()(
  "synara/provider/opencodeRuntime",
) {}

export const makeOpenCodeRuntimeLive = (options?: OpenCodeRuntimeLiveOptions) =>
  Layer.effect(OpenCodeRuntime, makeOpenCodeRuntime(options)).pipe(
    Layer.provide(
      options?.netService ? Layer.succeed(NetService, options.netService) : NetService.layer,
    ),
  );

export const OpenCodeRuntimeLive = makeOpenCodeRuntimeLive();
