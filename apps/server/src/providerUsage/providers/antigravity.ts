// FILE: providerUsage/providers/antigravity.ts
// Purpose: Convert the official Antigravity quota report into a live usage snapshot.
// The CLI owns Google sign-in, credential storage, and refresh.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ServerProviderUsageLimit } from "@synara/contracts";

import {
  ANTIGRAVITY_ACCOUNT_ERROR,
  isUnsupportedAntigravityAccount,
} from "../../provider/providerProcessEnv";
import { runAntigravityHelperProcess } from "../../provider/antigravityCli";
import { compareSemverVersions, parseGenericCliVersion } from "../../provider/providerMaintenance";
import {
  asRecord,
  asString,
  buildSnapshot,
  errorSnapshot,
  isoFromString,
  needsAuthSnapshot,
} from "../parse";
import type { ProviderUsageFetcher } from "../types";

const PROVIDER = "antigravity";
const SOURCE = "antigravity-cli";
const USAGE_COMMAND_VERSION = "1.5.22";
const VERSION_PROBE_TIMEOUT_MS = 3_000;
const SIGN_IN_PROMPT = "Authentication required. Please visit the URL to log in";
const USAGE_SIGN_IN_PROMPT = "Please sign in to view account usage";
const WINDOW_MINUTES = { "5h": 300, weekly: 10_080 } as const;

// Preserve the primary Gemini window labels selected by the existing usage rings.
function readLimit(value: unknown, groupName: string): ServerProviderUsageLimit | undefined {
  const bucket = asRecord(value);
  const fraction = bucket?.remaining_fraction;
  if (
    bucket?.disabled === true ||
    typeof fraction !== "number" ||
    !Number.isFinite(fraction) ||
    fraction < 0 ||
    fraction > 1
  ) {
    return undefined;
  }
  const rawWindow = bucket?.window;
  const window = rawWindow === "5h" ? "5h" : rawWindow === "weekly" ? "Weekly" : undefined;
  const id = bucket?.id;
  const primary = id === "gemini-5h" || id === "gemini-weekly";
  const label = window ? (primary ? window : `${groupName} ${window}`) : asString(bucket?.name);
  if (!label) return undefined;
  const resetsAt = isoFromString(bucket?.reset_time);
  return {
    window: label,
    usedPercent: (1 - fraction) * 100,
    ...(resetsAt ? { resetsAt } : {}),
    // The usage panel normalizes standard durations to bare labels, so retain the names of other pools.
    ...(primary && (rawWindow === "5h" || rawWindow === "weekly")
      ? { windowDurationMins: WINDOW_MINUTES[rawWindow] }
      : {}),
  };
}

function readLimits(stdout: string): ServerProviderUsageLimit[] | undefined {
  const report = asRecord(JSON.parse(stdout));
  const command = asRecord(report?.command);
  const groups = asRecord(command?.data)?.groups;
  if (
    report?.status !== "SUCCESS" ||
    (report.num_turns !== undefined && report.num_turns !== 0) ||
    command?.name !== "usage" ||
    !Array.isArray(groups)
  ) {
    return undefined;
  }
  const limits: ServerProviderUsageLimit[] = [];
  for (const value of groups) {
    const group = asRecord(value);
    const groupName = asString(group?.name);
    if (!groupName || !Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets) {
      const limit = readLimit(bucket, groupName);
      if (limit) limits.push(limit);
    }
  }
  return limits.length ? limits : undefined;
}

export const antigravityUsageFetcher: ProviderUsageFetcher = {
  provider: PROVIDER,
  // The native login can change without the profile launch context changing.
  retainSnapshot: false,
  async fetch(ctx) {
    if (ctx.isolateCredentials || isUnsupportedAntigravityAccount(undefined, ctx.instanceId)) {
      return errorSnapshot(PROVIDER, ctx.nowMs, SOURCE, ANTIGRAVITY_ACCOUNT_ERROR);
    }
    const unavailable = () =>
      errorSnapshot(
        PROVIDER,
        ctx.nowMs,
        SOURCE,
        "Could not read limits from Antigravity. Check that the Antigravity CLI is installed and up to date.",
      );
    // A Google API key or Cloud project can coexist with a different CLI sign-in.
    if (
      Object.entries(ctx.env).some(
        ([key, value]) =>
          value?.trim() &&
          [
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "GOOGLE_CLOUD_API_KEY",
            "GOOGLE_CLOUD_PROJECT",
            "GOOGLE_CLOUD_LOCATION",
            "GOOGLE_GENAI_USE_VERTEXAI",
          ].includes(key.toUpperCase()),
      )
    ) {
      return errorSnapshot(
        PROVIDER,
        ctx.nowMs,
        SOURCE,
        "Antigravity account limits are unavailable for API and Cloud credentials.",
      );
    }
    const binaryPath = ctx.antigravityBinaryPath?.trim() || "agy";
    const baseEnvironment = { HOME: ctx.homeDir, ...ctx.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
    let cwd: string | undefined;
    try {
      // A neutral cwd keeps the quota query outside projects and their local settings.
      cwd = await mkdtemp(join(tmpdir(), "synara-agy-usage-"));
      const probe = await runAntigravityHelperProcess(binaryPath, ["--version"], {
        cwd,
        baseEnvironment,
        timeoutMs: VERSION_PROBE_TIMEOUT_MS,
      });
      const version = parseGenericCliVersion(probe.stdout + "\n" + probe.stderr);
      if (
        probe.code !== 0 ||
        version === null ||
        compareSemverVersions(version, USAGE_COMMAND_VERSION) < 0
      ) {
        return unavailable();
      }

      const result = await runAntigravityHelperProcess(binaryPath, ["usage", "--json"], {
        cwd,
        baseEnvironment,
        timeoutMs: 12_000,
        stopOnStderr: SIGN_IN_PROMPT,
      });
      if (result.stderr.includes(SIGN_IN_PROMPT) || result.stderr.includes(USAGE_SIGN_IN_PROMPT))
        return needsAuthSnapshot(PROVIDER, ctx.nowMs, SOURCE);
      if (result.code === 0) {
        const limits = readLimits(result.stdout);
        if (limits)
          return buildSnapshot({
            provider: PROVIDER,
            nowMs: ctx.nowMs,
            source: SOURCE,
            status: "ok",
            limits,
          });
      }
    } catch {
      // Native output can contain login URLs and account metadata. Keep it out of snapshots.
    } finally {
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    }
    return unavailable();
  },
};
