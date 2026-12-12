import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

import { ServerConfig } from "../config";
import { ServerSettingsService } from "../serverSettings";
import { resolveProviderAuthenticationLaunch } from "../terminal/providerAuthentication";
import { __resetProviderUsageCacheForTests, listProviderUsage } from "./index";

// A marker catches any attempt to use the default CLI account for another profile.
it.skipIf(process.platform === "win32")(
  "refuses login and quota for additional accounts without touching the native login",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "synara-agy-account-test-"));
    const binaryPath = path.join(root, "agy");
    const config = ServerConfig.layerTest(
      root,
      { prefix: "agy-isolation-" },
      { homeDir: root },
    ).pipe(Layer.provide(NodeServices.layer));
    const accounts = ["antigravity_one", "antigravity_two"] as const;
    try {
      await writeFile(
        binaryPath,
        `#!${process.execPath}
require("node:fs").writeFileSync(__filename + ".called", "unexpected");
process.exit(1);
`,
        { mode: 0o700 },
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          const cfg = yield* ServerConfig;
          const accountConfig = {
            driver: "antigravity" as const,
            config: { binaryPath },
            environment: [{ name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", value: "false" }],
          };
          const settings = yield* service.updateSettings({
            providerInstances: {
              antigravity: { driver: "antigravity", enabled: false },
              antigravity_one: accountConfig,
              antigravity_two: accountConfig,
            },
          });
          for (const instanceId of accounts) {
            yield* Effect.promise(async () => {
              await expect(
                resolveProviderAuthenticationLaunch({
                  settings,
                  instanceId,
                  stateDir: cfg.stateDir,
                  homeDir: root,
                  baseEnv: { HOME: root, PATH: process.env.PATH },
                }),
              ).rejects.toThrow("default account");
            });
          }
          for (let poll = 0; poll < 2; poll++) {
            const snapshots = yield* listProviderUsage({
              provider: "antigravity",
              forceRefresh: true,
            });
            expect(snapshots.map((s) => [s.instanceId, s.status, s.limits]).sort()).toEqual([
              [accounts[0], "error", []],
              [accounts[1], "error", []],
            ]);
          }
          yield* Effect.promise(async () => {
            await expect(readFile(binaryPath + ".called")).rejects.toMatchObject({
              code: "ENOENT",
            });
          });
        }).pipe(
          Effect.provide(
            Layer.mergeAll(NodeServices.layer, config, ServerSettingsService.layerTest()),
          ),
          Effect.scoped,
        ),
      );
    } finally {
      __resetProviderUsageCacheForTests();
      await rm(root, { recursive: true, force: true });
    }
  },
);
