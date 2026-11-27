import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SYNARA_BETA_BUNDLE_ID,
  SYNARA_PRODUCTION_BUNDLE_ID,
  SYNARA_REMOTE_BUNDLE_ID,
} from "@synara/shared/desktopIdentity";
import { HOST_SECRETS_SYNC_ENABLED } from "@synara/shared/betaFeatures";
import {
  accountLiveActivityEnabled,
  accountProfileSyncUnavailableReason,
  hostSecretsSyncEnabled,
  hostSecretsSyncUnavailableReason,
  remoteConnectionsUnavailableReason,
  requireAccountProfileSync,
  requireHostSecretsSync,
} from "./remoteFeaturePolicy";

afterEach(() => vi.unstubAllEnvs());

describe("Stable remote activation", () => {
  it("requires an explicit opt-in even with a configured account origin", () => {
    vi.stubEnv("SYNARA_DESKTOP_BUNDLE_ID", SYNARA_PRODUCTION_BUNDLE_ID);
    vi.stubEnv("SYNARA_REMOTE_CONNECTIONS", undefined);
    vi.stubEnv("SYNARA_ACCOUNT_URL", "https://account.example.test");
    expect(remoteConnectionsUnavailableReason()).toBe(
      "Remote connections are unavailable in Stable.",
    );
    expect(accountLiveActivityEnabled()).toBe(false);
  });

  it.each([
    undefined,
    "not-a-url",
    "http://account.example.test",
    "https://user:pass@account.example.test",
    "https://account.example.test/api/v1",
    "https://account.example.test/?org=one",
    "https://account.example.test/#account",
    "https://account.example.test?",
    "https://account.example.test#",
  ])("rejects a missing or invalid account origin: %s", (accountUrl) => {
    vi.stubEnv("SYNARA_DESKTOP_BUNDLE_ID", SYNARA_PRODUCTION_BUNDLE_ID);
    vi.stubEnv("SYNARA_REMOTE_CONNECTIONS", "1");
    vi.stubEnv("SYNARA_ACCOUNT_URL", accountUrl);
    expect(remoteConnectionsUnavailableReason()).toBe(
      "Remote connections are unavailable in Stable.",
    );
    expect(accountLiveActivityEnabled()).toBe(false);
  });

  it("allows the configured Stable host only on the supported runtime", () => {
    vi.stubEnv("SYNARA_DESKTOP_BUNDLE_ID", SYNARA_PRODUCTION_BUNDLE_ID);
    vi.stubEnv("SYNARA_REMOTE_CONNECTIONS", "1");
    vi.stubEnv("SYNARA_ACCOUNT_URL", "https://account.example.test");
    const supportedRuntime = !process.versions.bun && process.versions.node.startsWith("24.");
    expect(remoteConnectionsUnavailableReason()).toBe(
      supportedRuntime ? undefined : "Remote connections require the Node 24 server runtime.",
    );
    expect(accountLiveActivityEnabled()).toBe(supportedRuntime);
  });
});

describe("account profile activation", () => {
  it.each([SYNARA_PRODUCTION_BUNDLE_ID, SYNARA_REMOTE_BUNDLE_ID])(
    "enables account profiles without operator setup in %s but honors an explicit opt-out",
    (bundleId) => {
      vi.stubEnv("SYNARA_DESKTOP_BUNDLE_ID", bundleId);
      vi.stubEnv("SYNARA_ACCOUNT_PROFILE_SYNC", undefined);
      expect(requireAccountProfileSync).not.toThrow();
      vi.stubEnv("SYNARA_ACCOUNT_PROFILE_SYNC", "0");
      expect(requireAccountProfileSync).toThrow("profile sync is unavailable");
    },
  );
  it("requires an explicit opt-in, including on Beta", () => {
    vi.stubEnv("SYNARA_DESKTOP_BUNDLE_ID", SYNARA_BETA_BUNDLE_ID);
    vi.stubEnv("SYNARA_ACCOUNT_PROFILE_SYNC", undefined);
    expect(accountProfileSyncUnavailableReason()).toContain("SYNARA_ACCOUNT_PROFILE_SYNC=1");
    expect(requireAccountProfileSync).toThrow("profile sync is unavailable");
    vi.stubEnv("SYNARA_ACCOUNT_PROFILE_SYNC", "1");
    expect(accountProfileSyncUnavailableReason()).toBeUndefined();
    expect(requireAccountProfileSync).not.toThrow();
  });

  it("allows an explicit Stable opt-in", () => {
    vi.stubEnv("SYNARA_DESKTOP_BUNDLE_ID", SYNARA_PRODUCTION_BUNDLE_ID);
    vi.stubEnv("SYNARA_ACCOUNT_PROFILE_SYNC", "1");
    expect(requireAccountProfileSync).not.toThrow();
  });
});

describe("Host Secrets sync rollout gate", () => {
  it("keeps the staged rollout off and names one flip point", () => {
    // Staged rollout: the server and account API implement rotation and
    // Sync-Key pairing, but no shipped client drives them yet.
    expect(HOST_SECRETS_SYNC_ENABLED).toBe(false);
    expect(hostSecretsSyncEnabled()).toBe(false);
    expect(hostSecretsSyncUnavailableReason()).toBe(
      "Host secrets sync is unavailable in this build.",
    );
    expect(requireHostSecretsSync).toThrow("Host secrets sync is unavailable in this build.");
  });

  it("opens only through the shared flip point", async () => {
    vi.resetModules();
    vi.doMock("@synara/shared/betaFeatures", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@synara/shared/betaFeatures")>();
      return { ...actual, HOST_SECRETS_SYNC_ENABLED: true };
    });
    try {
      const policy = await import("./remoteFeaturePolicy");
      expect(policy.hostSecretsSyncEnabled()).toBe(true);
      expect(policy.hostSecretsSyncUnavailableReason()).toBeUndefined();
      expect(policy.requireHostSecretsSync).not.toThrow();
    } finally {
      vi.doUnmock("@synara/shared/betaFeatures");
      vi.resetModules();
    }
  });
});
