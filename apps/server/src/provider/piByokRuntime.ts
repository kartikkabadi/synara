import type { AnyModel } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PI_BYOK_ENDPOINTS, type PiByokProvider } from "@synara/contracts";
import { createHash, createHmac } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveRealPathWithinRoot } from "../workspace/realPathContainment.ts";
import { RUN_CODE_TOOL_NAME } from "../agentGateway/codeModeTool.ts";
import {
  discoverPiByokModels,
  builtInUserAgent,
  openCodeModels,
  supportsGeminiTools,
} from "./piByokDiscovery.ts";
import type { PiPackageImporter } from "./piSdkImports.ts";

type PiSdk = typeof import("@earendil-works/pi-coding-agent");
type Upstream = PiByokProvider;

export interface PiByokAccount {
  readonly provider: Upstream;
  readonly sessionId?: string;
  readonly baseUrl?: string | undefined;
  readonly instanceId: string;
  readonly readKey: () => Promise<string>;
}

const routes: Record<string, string> = {
  "openai-responses": "/responses",
  "openai-completions": "/chat/completions",
  "anthropic-messages": "/v1/messages",
  "mistral-conversations": "/v1/chat/completions",
};

export function builtInModels(runtime: ModelRuntime, provider: Upstream) {
  return runtime.getModels(provider).filter((model) => {
    if (model.provider !== provider || !Object.hasOwn(routes, model.api)) return false;
    if (provider === "custom") return true;
    if (provider === "opencode" || provider === "opencode-go")
      return model.api === "openai-completions" && model.baseUrl === PI_BYOK_ENDPOINTS[provider];
    const endpoint = PI_BYOK_ENDPOINTS[provider].replace(/\/+$/, "");
    const base =
      model.api === "anthropic-messages" || model.api === "mistral-conversations"
        ? endpoint.replace(/\/v1$/, "")
        : endpoint;
    return model.baseUrl === base;
  });
}

// A built-in account must never consult the installed CLI, auth.json or models.json.
export async function createBuiltInRuntime(
  sdk: PiSdk,
  importPackage: PiPackageImporter,
  account: PiByokAccount,
  signal?: AbortSignal,
) {
  const { InMemoryCredentialStore, lazyStream } =
    await importPackage<typeof import("@earendil-works/pi-ai")>("@earendil-works/pi-ai");
  const runtime = await sdk.ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  if (account.provider === "custom") {
    if (!account.baseUrl) throw new Error("Missing custom provider URL.");
    const result = await discoverPiByokModels(account.baseUrl, await account.readKey(), signal);
    if (
      result.status !== "ok" ||
      new URL(result.baseUrl).origin !== new URL(account.baseUrl).origin
    )
      throw new Error("Could not detect a supported custom provider.");
    runtime.registerProvider("custom", {
      name: "Custom",
      apiKey: "synara-bound-account",
      api: result.api,
      baseUrl: result.baseUrl,
      models: result.models.map((id) => ({
        id,
        name: id,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8192,
        maxTokens: 2048,
      })),
    });
  } else if (account.provider === "opencode" || account.provider === "opencode-go") {
    const provider = account.provider;
    const baseUrl = PI_BYOK_ENDPOINTS[provider];
    const available = await openCodeModels(provider, signal);
    const models = [];
    for (const model of runtime.getModels(provider)) {
      if (available.has(model.id) && model.api === "openai-completions")
        models.push({ ...model, baseUrl });
    }
    if (!models.length) throw new Error("No compatible models on the selected OpenCode plan.");
    runtime.registerProvider(provider, { baseUrl, models });
  } else if (account.provider === "google") {
    const baseUrl = PI_BYOK_ENDPOINTS.google.replace(/\/+$/, "");
    const models = [];
    for (const model of runtime.getModels("google")) {
      if (!supportsGeminiTools(model.id)) continue;
      models.push({
        ...model,
        baseUrl,
        api: "openai-completions" as const,
        compat: {
          supportsStore: false,
          supportsDeveloperRole: false,
          maxTokensField: "max_tokens" as const,
        },
      });
    }
    runtime.registerProvider("google", { baseUrl, api: "openai-completions", models });
  }
  if (account.provider === "google" || account.provider === "custom")
    preserveGeminiToolCalls(runtime, lazyStream);
  return runtime;
}

// Gemini requires a signature on the original function call. Pi’s OpenAI adapter
// drops extra_content, so retain each signature on the corresponding SDK tool
// block and restore it only for the same provider and model on the next request.
function preserveGeminiToolCalls(
  runtime: ModelRuntime,
  lazyStream: typeof import("@earendil-works/pi-ai").lazyStream,
) {
  const stream = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => {
    if (model.api !== "openai-completions" || !supportsGeminiTools(model.id))
      return stream(model, context, options);
    const previous = new Map<string, string>();
    for (const message of context.messages) {
      if (
        message.role !== "assistant" ||
        message.provider !== model.provider ||
        message.model !== model.id
      )
        continue;
      for (const part of message.content)
        if (part.type === "toolCall" && part.thoughtSignature)
          previous.set(part.id, part.thoughtSignature);
    }
    const signatures = new Map<string, string>();
    const ids = new Map<number, string>();
    const source = stream(model, context, {
      ...options,
      async onProviderStreamEvent(data, target) {
        await options?.onProviderStreamEvent?.(data, target);
        const chunk = data as {
          choices?: {
            delta?: {
              tool_calls?: {
                id?: string;
                index?: number;
                extra_content?: { google?: { thought_signature?: string } };
              }[];
            };
          }[];
        };
        const calls = chunk?.choices?.[0]?.delta?.tool_calls;
        if (!Array.isArray(calls)) return;
        for (const call of calls) {
          const index = call.index ?? 0;
          if (typeof call.id === "string") ids.set(index, call.id);
          const id = ids.get(index);
          const signature = call.extra_content?.google?.thought_signature;
          if (id && typeof signature === "string" && signature) signatures.set(id, signature);
        }
      },
      async onPayload(payload, target) {
        const body = (await options?.onPayload?.(payload, target)) ?? payload;
        const requests = body as {
          messages?: { role: string; tool_calls?: { id: string; extra_content?: unknown }[] }[];
        };
        for (const message of requests.messages ?? []) {
          if (message.role !== "assistant") continue;
          for (const call of message.tool_calls ?? []) {
            const signature = previous.get(call.id);
            if (signature) call.extra_content = { google: { thought_signature: signature } };
          }
        }
        return body;
      },
    });
    async function* signed() {
      for await (const event of source) {
        if (event.type === "done") {
          for (const part of event.message.content) {
            if (part.type !== "toolCall") continue;
            const signature = signatures.get(part.id);
            if (signature) part.thoughtSignature = signature;
          }
        }
        yield event;
      }
    }
    return lazyStream(model, async () => signed());
  };
}

export function bindBuiltInAccount(
  runtime: ModelRuntime,
  account: PiByokAccount,
  checkGateway: () => Promise<void>,
) {
  const currentKey = account.readKey;
  // The OpenAI client can add organization and project headers from the process.
  // Pin each request to this account, including on a retry or after a tool call.
  const allowed = builtInModels(runtime, account.provider);
  const compatible = (model: AnyModel) =>
    allowed.some(
      (m) =>
        m.provider === model.provider &&
        m.id === model.id &&
        m.api === model.api &&
        m.baseUrl === model.baseUrl,
    );
  const accountFetch = (model: AnyModel) =>
    (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const openai = model.api !== "anthropic-messages";
      const destination = new URL(model.baseUrl + routes[model.api]);
      const expectedHeader = openai ? "authorization" : "x-api-key";
      if (
        url.origin !== destination.origin ||
        url.pathname !== destination.pathname ||
        url.username ||
        url.password ||
        headers.get(expectedHeader) !== (openai ? "Bearer " : "") + (await currentKey())
      ) {
        throw new Error("Synara Built-in could not verify the provider request.");
      }
      if (account.provider === "opencode" || account.provider === "opencode-go") {
        if (!account.sessionId) throw new Error("Missing OpenCode session.");
        headers.set("user-agent", builtInUserAgent);
        headers.set("x-opencode-session", account.sessionId);
      }
      headers.delete("openai-organization");
      headers.delete("openai-project");
      headers.delete(openai ? "x-api-key" : "authorization");
      return fetch(input, { ...init, headers, redirect: "error" });
    }) as typeof fetch;
  const stream = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => {
    if (!compatible(model)) throw new Error("Select a model from this Synara Built-in account.");
    return stream(model, context, { ...options, fetch: accountFetch(model) });
  };

  runtime.hasConfiguredAuth = (provider) => provider === account.provider;
  runtime.checkAuth = async (provider) => {
    if (provider !== account.provider) return undefined;
    await currentKey();
    return { type: "api_key" };
  };
  // Pi re-enters getAuth for every paid request, including after a tool result.
  // A replaced key requires a new session. Never switch billing identities mid-turn.
  runtime.getAuth = async (target: string | AnyModel) => {
    if (typeof target === "string" ? target !== account.provider : !compatible(target)) {
      throw new Error("Select a model from this Synara Built-in account.");
    }
    await checkGateway();
    return { auth: { apiKey: await currentKey() } };
  };
}

export function builtInSessionOptions(sdk: PiSdk) {
  return {
    settingsManager: sdk.SettingsManager.inMemory({
      cacheWarming: "off",
      retry: { enabled: false, provider: { maxRetries: 0 } },
      compaction: { enabled: false },
    }),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      // SYSTEM.md and APPEND_SYSTEM.md are discovered separately from context files.
      systemPrompt: "",
      appendSystemPrompt: [],
    },
  };
}

export function requireBuiltInTools(tools: readonly { name: string }[]) {
  if (tools.length !== 1 || tools[0]?.name !== RUN_CODE_TOOL_NAME) {
    throw new Error("Synara Built-in needs the Synara tools gateway.");
  }
}

export async function builtInSessionManager(input: {
  sdk: PiSdk;
  account: PiByokAccount;
  agentDir: string;
  threadId: string;
  cwd: string;
  sessionFile?: string | undefined;
}) {
  const folder = createHash("sha256").update(input.threadId).digest("hex");
  const sessions = path.join(input.agentDir, "sessions", folder);
  // Recovery may create an entirely new SDK runtime. Keep a thread-specific proof
  // beside its transcript, never the key or a reusable account identifier.
  const { account } = input;
  const proof = (key: string) =>
    createHmac("sha256", key)
      .update(
        JSON.stringify([
          1,
          account.instanceId,
          account.provider,
          input.threadId,
          ...(account.provider === "custom" ? [account.baseUrl] : []),
        ]),
      )
      .digest("hex");
  const expected = proof(await account.readKey());
  const marker = path.join(sessions, ".account");
  const created = await mkdir(sessions, { recursive: true, mode: 0o700 });
  if (created && !input.sessionFile) {
    await writeFile(marker, expected, { flag: "wx", mode: 0o600 });
  } else if ((await readFile(marker, "utf8")) !== expected) {
    throw new Error("This chat uses a different Synara Built-in key.");
  }
  const boundAccount: PiByokAccount = {
    ...account,
    sessionId: folder,
    readKey: async () => {
      const key = await account.readKey();
      if (proof(key) !== expected) {
        throw new Error("The Synara Built-in key changed. Start a new chat.");
      }
      return key;
    },
  };
  const file = input.sessionFile && (await resolveRealPathWithinRoot(sessions, input.sessionFile));
  if (input.sessionFile && !file?.endsWith(".jsonl")) {
    throw new Error("This conversation belongs to another Synara Built-in session.");
  }
  const manager = file
    ? input.sdk.SessionManager.open(file, sessions, input.cwd)
    : input.sdk.SessionManager.create(input.cwd, sessions);
  // The SDK persists assistant errors, which can contain provider response bodies.
  const append = manager.appendMessage.bind(manager);
  manager.appendMessage = (message) => {
    if (message.role !== "assistant" || !message.errorMessage) return append(message);
    const { diagnostics: _diagnostics, ...safe } = message;
    return append({ ...safe, errorMessage: "Synara Built-in request failed." });
  };
  return { manager, account: boundAccount };
}
