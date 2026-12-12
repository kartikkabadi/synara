import { normalizePiByokBaseUrl, PI_BYOK_ENDPOINTS } from "@synara/contracts";
import { version } from "../../package.json" with { type: "json" };

export const builtInUserAgent = `Synara/${version}`;

type Api = "openai-completions" | "openai-responses" | "anthropic-messages";

// Pi's OpenAI transport cannot replay the tool-call signatures required by Gemini 3.
export function supportsGeminiTools(id: string) {
  return /^gemini-2\.5-(flash(-lite)?|pro)$/.test(id);
}

export type PiByokDiscovery =
  | { status: "ok"; baseUrl: string; api: Api; models: string[] }
  | { status: "unsupported" | "ambiguous" | "unauthorized" | "unavailable" };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Only use the owner-supplied destination. Never resolve a URL from catalog metadata.
function destination(input: string) {
  const normalized = normalizePiByokBaseUrl(input);
  if (!normalized) return;
  const url = new URL(normalized);
  const path = url.pathname.replace(/\/+$/, "");
  const suffix = path.match(
    /\/(chat\/completions|responses|messages|models|models\/[^/]+:(?:streamGenerateContent|generateContent))$/,
  )?.[1];
  const prefix = suffix ? path.slice(0, -suffix.length - 1) : path || "/v1";
  const base = url.origin + prefix;
  const gemini = prefix.endsWith("/v1beta") || suffix?.startsWith("models/");
  return { base, suffix, gemini };
}

async function readCatalog(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let remaining = 2 * 1024 * 1024;
  let text = "";
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    remaining -= part.value.byteLength;
    if (remaining < 0) {
      await reader.cancel();
      return;
    }
    text += decoder.decode(part.value, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    return;
  }
}

// One catalog GET only. A bare origin implies /v1, other API prefixes are preserved.
export async function discoverPiByokModels(
  baseUrl: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<PiByokDiscovery> {
  const target = destination(baseUrl);
  if (!target) return { status: "unsupported" };
  if (!/^[!-~]+$/.test(apiKey)) return { status: "unauthorized" };
  const { base, suffix, gemini } = target;
  const headers = new Headers({ accept: "application/json" });
  if (gemini) headers.set("x-goog-api-key", apiKey);
  else {
    if (suffix !== "messages") headers.set("authorization", "Bearer " + apiKey);
    if (!suffix || suffix === "models" || suffix === "messages") {
      headers.set("x-api-key", apiKey);
      headers.set("anthropic-version", "2023-06-01");
    }
  }

  const catalog = await fetchCatalog(base + "/models", headers, signal);
  if (catalog.status !== "ok") return catalog;
  const { body } = catalog;
  if (!record(body)) return { status: "unsupported" };
  const data = Array.isArray(body.data) ? body.data.filter(record) : [];
  const native = Array.isArray(body.models) ? body.models.filter(record) : [];
  const anthropic = data.some((row) => row.type === "model");
  const openai =
    body.object === "list" ||
    data.some((row) => row.object === "model" || typeof row.owned_by === "string");
  const google = native.some((row) => Array.isArray(row.supportedGenerationMethods));
  if (Number(anthropic) + Number(openai) + Number(google) > 1) return { status: "ambiguous" };

  const ids = new Set<string>();
  function add(id: unknown) {
    if (
      typeof id === "string" &&
      /^[\w][\w./:+-]{0,255}$/.test(id) &&
      !id.includes("..") &&
      !id.includes(apiKey) &&
      ids.size < 1000
    )
      ids.add(id);
  }
  if (google) {
    if (suffix && suffix !== "models" && !suffix.startsWith("models/"))
      return { status: "ambiguous" };
    for (const row of native) {
      if (
        typeof row.name === "string" &&
        row.name.startsWith("models/") &&
        supportsGeminiTools(row.name.slice(7)) &&
        Array.isArray(row.supportedGenerationMethods) &&
        row.supportedGenerationMethods.includes("generateContent")
      )
        add(row.name.slice(7));
    }
    // Use Gemini's documented OpenAI compatibility path for Pi's guarded fetch.
    if (!ids.size) return { status: "unsupported" };
    return { status: "ok", baseUrl: base + "/openai", api: "openai-completions", models: [...ids] };
  }
  if (!data.length) return { status: "unsupported" };
  const messages = anthropic || suffix === "messages";
  if (
    gemini ||
    (messages && openai) ||
    (anthropic && (suffix === "responses" || suffix === "chat/completions"))
  )
    return { status: "ambiguous" };
  if (!messages && !openai && (!suffix || suffix === "models")) return { status: "ambiguous" };
  if (messages && !base.endsWith("/v1")) return { status: "unsupported" };
  for (const row of data) add(row.id);
  if (!ids.size) return { status: "unsupported" };
  return {
    status: "ok",
    baseUrl: messages ? base.slice(0, -3) : base,
    api: messages
      ? "anthropic-messages"
      : suffix === "responses"
        ? "openai-responses"
        : "openai-completions",
    models: [...ids],
  };
}

async function fetchCatalog(
  url: string,
  headers: Headers,
  signal?: AbortSignal,
): Promise<
  { status: "ok"; body: unknown } | { status: "unsupported" | "unauthorized" | "unavailable" }
> {
  try {
    const timeout = AbortSignal.timeout(8000);
    const response = await fetch(url, {
      headers,
      redirect: "error",
      credentials: "omit",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return { status: "unauthorized" };
      return {
        status: response.status === 404 || response.status === 405 ? "unsupported" : "unavailable",
      };
    }
    return { status: "ok" as const, body: await readCatalog(response) };
  } catch {
    return { status: "unavailable" };
  }
}

// These plan catalogs are public. Never send a credential or substitute another plan.
export async function openCodeModels(provider: "opencode" | "opencode-go", signal?: AbortSignal) {
  const url = PI_BYOK_ENDPOINTS[provider].replace(/\/openai\/v1$/, "/v1/models");
  const catalog = await fetchCatalog(
    url,
    new Headers({ accept: "application/json", "user-agent": builtInUserAgent }),
    signal,
  );
  if (catalog.status !== "ok" || !record(catalog.body) || !Array.isArray(catalog.body.data)) {
    throw new Error("Could not load the selected OpenCode plan.");
  }
  const ids = new Set<string>();
  for (const item of catalog.body.data) {
    if (record(item) && typeof item.id === "string") ids.add(item.id);
  }
  return ids;
}
