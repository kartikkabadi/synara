// Project Antigravity subagent calls only from the current ACP session.
import { resolve } from "node:path";
import { resolvePlatformHomeDirectory } from "@synara/shared/platformEnvironment";
import { ACP_SUBAGENT_TOOL_KIND } from "./AcpAdapterSupport.ts";
import type { AcpToolCallState } from "./AcpRuntimeModel.ts";

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const SUBAGENT_TOOL_NAME = /^(?:start|invoke)_subagent$/u;
const LEGACY_SUBAGENT_TITLE = /^(?:Run(?:ning)? )?(?:start|invoke)_subagent\??$/u;

/** Projects native launches onto the existing collab activity shape. */
export function asAntigravitySubagentCall(
  toolCall: AcpToolCallState,
  previous?: AcpToolCallState,
): AcpToolCallState | undefined {
  const rawInput = record(toolCall.data.rawInput);
  const nativeName = rawInput?._toolName;
  if (
    toolCall.metadata?.is_mcp_tool_call === true ||
    (typeof nativeName === "string"
      ? !SUBAGENT_TOOL_NAME.test(nativeName)
      : !previous && !LEGACY_SUBAGENT_TITLE.test(toolCall.title ?? ""))
  ) {
    return undefined;
  }
  const entries = Array.isArray(rawInput?.Subagents) ? rawInput.Subagents.slice(0, 32) : [rawInput];
  const roles: string[] = [];
  const prompts: string[] = [];
  for (const entry of entries) {
    const input = record(entry);
    const role = typeof input?.Role === "string" ? input.Role.trim().slice(0, 256) : "";
    const prompt = typeof input?.Prompt === "string" ? input.Prompt.trim().slice(0, 4_000) : "";
    if (role) roles.push(role);
    if (prompt) prompts.push(entries.length > 1 && role ? `${role}\n${prompt}` : prompt);
  }
  const prompt = prompts.length > 0 ? prompts.join("\n\n").slice(0, 8_000) : previous?.data.prompt;
  const title = roles.length > 0 ? roles.join(", ") : previous?.title;
  return {
    ...toolCall,
    kind: ACP_SUBAGENT_TOOL_KIND,
    ...(title ? { title } : {}),
    ...(toolCall.status !== "failed" && typeof prompt === "string" ? { detail: prompt } : {}),
    data: {
      ...toolCall.data,
      kind: ACP_SUBAGENT_TOOL_KIND,
      tool: "task",
      ...(typeof prompt === "string" ? { prompt } : {}),
    },
  };
}

export function resolveAntigravityProfile(cwd: string, environment: NodeJS.ProcessEnv): string {
  // Synara leaves --gemini-dir and --app-data-dir at their native defaults.
  // Agy 1.5 ignores GEMINI_HOME on this launch path.
  return resolve(cwd, resolvePlatformHomeDirectory(environment), ".gemini");
}
