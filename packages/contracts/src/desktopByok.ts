// Private Node IPC between the owned server and Electron main. Never register as a client RPC.
import { Schema } from "effect";
import { SECRET_VALUE_MAX_LENGTH } from "./secretRequest";

export const DESKTOP_BYOK_IPC_ENV = "SYNARA_DESKTOP_BYOK_IPC";
export const PI_BYOK_ENDPOINTS = Object.freeze({
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  google: "https://generativelanguage.googleapis.com/v1beta/openai",
  openrouter: "https://openrouter.ai/api/v1",
  xai: "https://api.x.ai/v1",
  deepseek: "https://api.deepseek.com",
  groq: "https://api.groq.com/openai/v1",
  mistral: "https://api.mistral.ai/v1",
  opencode: "https://opencode.ai/inference/openai/v1",
  "opencode-go": "https://opencode.ai/inference/go/openai/v1",
} as const);
export type PiByokProvider = keyof typeof PI_BYOK_ENDPOINTS | "custom";

export function isPiByokProvider(value: unknown): value is PiByokProvider {
  return (
    typeof value === "string" && (value === "custom" || Object.hasOwn(PI_BYOK_ENDPOINTS, value))
  );
}

const id = Schema.String.check(Schema.isUUID(4));
const apiKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SECRET_VALUE_MAX_LENGTH),
).pipe(Schema.redact);
export const DesktopByokIpcRequest = Schema.redact(
  Schema.Struct({
    type: Schema.Literal("synara:byok:request"),
    id,
    op: Schema.Literals(["read", "write", "remove"]),
    instanceId: Schema.String.check(Schema.isMaxLength(64)),
    apiKey: Schema.optional(apiKey),
    baseUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(2048)).pipe(Schema.redact)),
  }),
);
export type DesktopByokIpcRequest = typeof DesktopByokIpcRequest.Type;

export const DesktopByokIpcResponse = Schema.redact(
  Schema.Struct({
    type: Schema.Literal("synara:byok:response"),
    id,
    status: Schema.Literals(["ok", "missing", "unavailable", "error"]),
    apiKey: Schema.optional(apiKey),
    baseUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(2048)).pipe(Schema.redact)),
  }),
);
export type DesktopByokIpcResponse = typeof DesktopByokIpcResponse.Type;

export function normalizePiByokBaseUrl(value: string | undefined): string | undefined {
  if (
    !value ||
    value.length > 2048 ||
    !/^https?:\/\/[^/]/i.test(value) ||
    /[\s\\?#@]|%(?:2f|5c|2e)|\/\.\.?(?:\/|$)/i.test(value)
  )
    return undefined;
  const url = URL.parse(value);
  if (!url || url.username || url.password) return undefined;
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    return undefined;
  const normalized = url.href.replace(/\/+$/, "");
  return normalized.length <= 2048 ? normalized : undefined;
}
