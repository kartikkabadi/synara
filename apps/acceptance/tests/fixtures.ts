import { test as base } from "@e2e-dev/electron";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { connectWorkspaceRpc } from "../support/serverRpc";

const ACCEPTANCE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(ACCEPTANCE_DIR, "../..");
const PROVIDER_FIXTURE_DIR = path.join(ACCEPTANCE_DIR, "fixtures/providers");

const ACP_PROVIDER_KINDS = ["cursor", "devin", "antigravity", "grok", "droid", "omp"] as const;
type AcpProviderKind = (typeof ACP_PROVIDER_KINDS)[number];

export interface AcceptanceProviderBinaries {
  readonly codex: string;
  readonly cursor: string;
  readonly devin: string;
  readonly antigravity: string;
  readonly grok: string;
  readonly droid: string;
  readonly omp: string;
}

export interface SynaraIsolation {
  readonly home: string;
  readonly userdata: string;
  readonly workspaceRoot: string;
  readonly providerBinDir: string;
  readonly providers: AcceptanceProviderBinaries;
  readonly writeSettings: (settings?: Record<string, unknown>) => void;
  readonly createGitWorkspace: (name: string) => string;
  readonly finishCodexTurns: () => void;
  readonly launch: (options?: {
    readonly settings?: Record<string, unknown>;
    readonly env?: Record<string, string>;
  }) => Promise<void>;
  readonly refreshProviders: () => Promise<ReadonlyArray<Record<string, unknown>>>;
  readonly serverConfig: () => Promise<Record<string, unknown>>;
  readonly rpc: <T = unknown>(tag: string, payload?: unknown, timeoutMs?: number) => Promise<T>;
}

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
}

function makeNodeWrapper(filePath: string, scriptPath: string): void {
  if (process.platform === "win32") {
    writeExecutable(filePath, `@echo off\r\nnode ${JSON.stringify(scriptPath)} %*\r\n`);
    return;
  }
  writeExecutable(filePath, `#!/bin/sh\nexec node ${JSON.stringify(scriptPath)} "$@"\n`);
}

function makeAcpProviderWrapper(filePath: string, scriptPath: string, kind: AcpProviderKind): void {
  if (process.platform === "win32") {
    writeExecutable(
      filePath,
      `@echo off\r\nset SYNARA_PROVIDER_DOUBLE_KIND=${kind}\r\nnode ${JSON.stringify(scriptPath)} %*\r\n`,
    );
    return;
  }
  writeExecutable(
    filePath,
    `#!/bin/sh\nexport SYNARA_PROVIDER_DOUBLE_KIND=${kind}\nexec node ${JSON.stringify(scriptPath)} "$@"\n`,
  );
}

function providerSettings(
  providers: AcceptanceProviderBinaries,
  opencodeBinaryPath: string | null,
  piBinaryPath: string | null,
  claudeBinaryPath: string | null,
): Record<string, unknown> {
  const disabled = { enabled: false };
  return {
    codex: {
      binaryPath: providers.codex,
      homePath: "",
    },
    claudeAgent: claudeBinaryPath ? { enabled: true, binaryPath: claudeBinaryPath } : disabled,
    cursor: { binaryPath: providers.cursor },
    devin: { binaryPath: providers.devin },
    antigravity: { binaryPath: providers.antigravity },
    grok: { binaryPath: providers.grok },
    droid: { binaryPath: providers.droid },
    omp: { binaryPath: providers.omp },
    opencode: opencodeBinaryPath ? { enabled: true, binaryPath: opencodeBinaryPath } : disabled,
    pi: piBinaryPath ? { enabled: true, binaryPath: piBinaryPath } : disabled,
  };
}

export const test = base.extend<{ synara: SynaraIsolation }>({
  synara: async ({ electron }, use) => {
    const home = mkdtempSync(path.join(tmpdir(), "synara-acceptance-"));
    const userdata = path.join(home, "userdata");
    const workspaceRoot = path.join(home, "workspace");
    const providerBinDir = path.join(home, "provider-bin");
    mkdirSync(userdata, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(providerBinDir, { recursive: true });

    const extension = process.platform === "win32" ? ".cmd" : "";
    const codex = path.join(providerBinDir, `codex${extension}`);
    makeNodeWrapper(codex, path.join(PROVIDER_FIXTURE_DIR, "codex-double.mjs"));
    const acpScript = path.join(PROVIDER_FIXTURE_DIR, "cli-acp-double.mjs");
    const acpProviders = Object.fromEntries(
      ACP_PROVIDER_KINDS.map((kind) => {
        const executable = path.join(providerBinDir, `${kind}${extension}`);
        makeAcpProviderWrapper(executable, acpScript, kind);
        return [kind, executable];
      }),
    ) as Record<AcpProviderKind, string>;
    const gh = path.join(providerBinDir, `gh${extension}`);
    makeNodeWrapper(gh, path.join(PROVIDER_FIXTURE_DIR, "gh-double.mjs"));
    const providers = { codex, ...acpProviders };

    const modelBackendPortFile = path.join(home, "openai-compatible-backend.port");
    const modelBackend: ChildProcess = spawn(
      process.execPath,
      [path.join(PROVIDER_FIXTURE_DIR, "openai-compatible-server.mjs"), modelBackendPortFile],
      { stdio: "ignore" },
    );
    const modelBackendExited = new Promise<void>((resolve) => {
      modelBackend.once("exit", () => resolve());
    });
    let modelBackendPort = "";
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (existsSync(modelBackendPortFile)) {
        modelBackendPort = readFileSync(modelBackendPortFile, "utf8").trim();
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!modelBackendPort) throw new Error("OpenAI-compatible acceptance backend did not start");
    const openCodeConfigDir = path.join(home, ".config", "opencode");
    mkdirSync(openCodeConfigDir, { recursive: true });
    writeFileSync(
      path.join(openCodeConfigDir, "opencode.json"),
      JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          provider: {
            acceptance: {
              npm: "@ai-sdk/openai-compatible",
              name: "Acceptance",
              options: {
                baseURL: `http://127.0.0.1:${modelBackendPort}/v1`,
                apiKey: "acceptance-key",
              },
              models: {
                "acceptance-fast": {
                  name: "Acceptance Fast",
                  tool_call: true,
                  attachment: true,
                  reasoning: false,
                  temperature: true,
                  cost: { input: 0, output: 0 },
                  limit: { context: 200000, output: 8192 },
                  modalities: { input: ["text"], output: ["text"] },
                },
              },
            },
          },
          model: "acceptance/acceptance-fast",
        },
        null,
        2,
      ),
      "utf8",
    );
    let opencodeBinaryPath: string | null = null;
    const localOpenCodeBinary = path.join(ACCEPTANCE_DIR, "node_modules/.bin/opencode");
    if (existsSync(localOpenCodeBinary)) {
      opencodeBinaryPath = localOpenCodeBinary;
    } else {
      try {
        opencodeBinaryPath = execFileSync("sh", ["-lc", "command -v opencode"], {
          encoding: "utf8",
        }).trim();
      } catch {}
    }
    let piBinaryPath: string | null = null;
    const piCandidates = [
      path.join(
        REPO_ROOT,
        "apps/server/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      ),
    ];
    try {
      const serverRequire = createRequire(path.join(REPO_ROOT, "apps/server/package.json"));
      piCandidates.push(
        path.join(
          path.dirname(serverRequire.resolve("@earendil-works/pi-coding-agent/package.json")),
          "dist/bundle/cli.js",
        ),
      );
    } catch {}
    piBinaryPath = piCandidates.find((candidate) => existsSync(candidate)) ?? null;

    let claudeBinaryPath: string | null = null;
    try {
      const serverRequire = createRequire(path.join(REPO_ROOT, "apps/server/package.json"));
      const sdkEntry = serverRequire.resolve("@anthropic-ai/claude-agent-sdk");
      const bunRoot = path.resolve(path.dirname(sdkEntry), "../../../..");
      const claudeCandidates = readdirSync(bunRoot)
        .filter(
          (entry) =>
            entry.startsWith("@anthropic-ai+claude-agent-sdk-linux-x64@") &&
            !entry.includes("musl"),
        )
        .map((entry) =>
          path.join(bunRoot, entry, "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude"),
        );
      claudeBinaryPath = claudeCandidates.find((candidate) => existsSync(candidate)) ?? null;
    } catch {}

    console.log(
      "ACCEPTANCE_REAL_PROVIDER_BINARIES",
      JSON.stringify({ claudeBinaryPath, piBinaryPath, opencodeBinaryPath }),
    );

    const piAgentDir = path.join(home, ".pi", "agent");
    mkdirSync(piAgentDir, { recursive: true });
    writeFileSync(
      path.join(piAgentDir, "models.json"),
      JSON.stringify(
        {
          providers: {
            acceptance: {
              api: "openai-completions",
              baseUrl: `http://127.0.0.1:${modelBackendPort}/v1`,
              apiKey: "acceptance-key",
              models: [{ id: "acceptance-fast", name: "Acceptance Fast" }],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const writeSettings = (settings: Record<string, unknown> = {}) => {
      writeFileSync(
        path.join(userdata, "settings.json"),
        JSON.stringify(
          {
            onboardingCompletedAt: new Date().toISOString(),
            enableProviderUpdateChecks: false,
            ...settings,
            providers: providerSettings(
              providers,
              opencodeBinaryPath,
              piBinaryPath,
              claudeBinaryPath,
            ),
          },
          null,
          2,
        ),
        "utf8",
      );
    };

    const createGitWorkspace = (name: string) => {
      const workspace = path.join(workspaceRoot, name);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(path.join(workspace, "README.md"), `# ${name}\n`, "utf8");
      execFileSync("git", ["init", "-q"], { cwd: workspace });
      execFileSync("git", ["add", "README.md"], { cwd: workspace });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Synara Acceptance",
          "-c",
          "user.email=acceptance@example.invalid",
          "commit",
          "-qm",
          "initial",
        ],
        { cwd: workspace },
      );
      return workspace;
    };

    const finishCodexTurns = () => {
      writeFileSync(path.join(home, "finish-fixture-turn"), "1", "utf8");
    };

    const rpcRequest = async <T = unknown>(
      tag: string,
      payload: unknown = {},
      timeoutMs = 30_000,
    ): Promise<T> => {
      const bridgeWsUrl = await electron.activeWindow().evaluate(
        () =>
          (
            window as unknown as {
              readonly desktopBridge?: { readonly getWsUrl?: () => string | null };
            }
          ).desktopBridge?.getWsUrl?.() ?? null,
      );
      if (!bridgeWsUrl) throw new Error("desktop bridge did not expose a workspace WebSocket URL");
      let connection: Awaited<ReturnType<typeof connectWorkspaceRpc>> | undefined;
      let connectError: unknown;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        try {
          connection = await connectWorkspaceRpc(bridgeWsUrl);
          break;
        } catch (error) {
          connectError = error;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      if (!connection) throw connectError;
      try {
        return await connection.request<T>(tag, payload, timeoutMs);
      } finally {
        connection.close();
      }
    };

    const launch = async (
      options: {
        readonly settings?: Record<string, unknown>;
        readonly env?: Record<string, string>;
      } = {},
    ) => {
      writeSettings(options.settings);
      const requestedEnv = { ...options.env };
      const acpScenarioEnv: Record<string, string> = {
        SYNARA_ACP_REQUEST_LOG_PATH: path.join(home, "acp-requests.ndjson"),
        SYNARA_ACP_EXIT_LOG_PATH: path.join(home, "acp-exit.log"),
      };
      for (const [key, value] of Object.entries(requestedEnv)) {
        if (key.startsWith("SYNARA_ACP_") || key.startsWith("SYNARA_FAKE_")) {
          acpScenarioEnv[key] = value;
          delete requestedEnv[key];
        }
      }
      await electron.launch({
        env: {
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, ".config"),
          SYNARA_HOME: home,
          SYNARA_DESKTOP_FLAVOR: "development",
          SYNARA_SOURCE_DESKTOP_BUILD_MARKER: "synara-source-desktop-build-v2",
          SYNARA_NO_BROWSER: "1",
          SYNARA_ACCOUNT_ISSUER: "",
          SYNARA_ACCEPTANCE_TEST: "1",
          ACCEPTANCE_ACP_SCENARIO_JSON: JSON.stringify(acpScenarioEnv),
          SYNARA_DESKTOP_SMOKE_USER_DATA: path.join(home, "electron-user-data"),
          ANTHROPIC_API_KEY: "acceptance-anthropic-key",
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelBackendPort}`,
          GEMINI_API_KEY: "acceptance-gemini-key",
          XAI_API_KEY: "acceptance-xai-key",
          FACTORY_API_KEY: "acceptance-factory-key",
          DEVIN_API_KEY: "acceptance-devin-key",
          WINDSURF_API_KEY: "acceptance-windsurf-key",
          PATH: `${providerBinDir}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
          ...requestedEnv,
        },
      });
    };

    try {
      await use({
        home,
        userdata,
        workspaceRoot,
        providerBinDir,
        providers,
        writeSettings,
        createGitWorkspace,
        finishCodexTurns,
        launch,
        refreshProviders: async () => {
          const result = await rpcRequest<{
            readonly providers: ReadonlyArray<Record<string, unknown>>;
          }>("server.refreshProviders", {}, 180_000);
          return result.providers;
        },
        serverConfig: () => rpcRequest<Record<string, unknown>>("server.getConfig"),
        rpc: rpcRequest,
      });
    } finally {
      const electronPid = await electron.evaluate(() => process.pid).catch(() => undefined);
      if (electronPid !== undefined) {
        try {
          process.kill(electronPid, "SIGTERM");
        } catch {}
        // Synara's signal handler bypasses the running-chats quit confirmation,
        // but provider/server teardown can still take several seconds under a
        // three-worker matrix. Wait for the main process before deleting the
        // home; removing it first lets Chromium recreate cache directories.
        for (let attempt = 0; attempt < 300; attempt += 1) {
          try {
            process.kill(electronPid, 0);
          } catch {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      modelBackend.kill();
      await Promise.race([
        modelBackendExited,
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ]);
      if (process.env.SYNARA_ACCEPTANCE_KEEP_HOME !== "1") {
        rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } else {
        console.log(`SYNARA_ACCEPTANCE_HOME=${home}`);
      }
    }
  },
});

export { expect } from "e2e";
