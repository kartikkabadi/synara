#!/usr/bin/env node
// Provider-shaped CLI/ACP executable double. The outer command implements the
// provider's real CLI discovery surface; ACP invocations delegate to Synara's
// existing JSON-RPC stdio fixture so process lifecycle and protocol transport
// remain real.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const mockAgent = path.join(repoRoot, "apps/server/scripts/acp-mock-agent.ts");
const scenarioEnv = JSON.parse(process.env.ACCEPTANCE_ACP_SCENARIO_JSON ?? "{}");
for (const [key, value] of Object.entries(scenarioEnv)) {
  process.env[key] = String(value);
}

const kind = process.env.SYNARA_PROVIDER_DOUBLE_KIND ?? "unknown";
const args = process.argv.slice(2);
if (kind === "cursor" && args[0] === "agent") args.shift();

const versions = {
  cursor: "cursor-agent 2026.02.01-acceptance",
  devin: "devin 3000.4.0-acceptance",
  antigravity: "antigravity 1.6.0-acceptance",
  grok: "grok 1.3.0-acceptance",
  droid: "droid 0.42.0-acceptance",
  omp: "omp 0.9.0-acceptance",
};

if (args.includes("--version") || args.includes("version")) {
  console.log(versions[kind] ?? `${kind || "provider"} 1.0.0-acceptance`);
  process.exit(0);
}

if (kind === "cursor" && args[0] === "status") {
  console.log("Logged in as acceptance@example.invalid");
  process.exit(0);
}

if (kind === "cursor" && args[0] === "models") {
  console.log(
    `Available models\n\nauto - Auto\ncomposer-2 - Composer 2\ncomposer-2-fast - Composer 2 Fast (default)\ngpt-5.4 - GPT-5.4\ngpt-5.4-fast - GPT-5.4 Fast\ngpt-5.4-1m - GPT-5.4 1M\ngpt-5.3-codex-high-fast - Codex 5.3 High Fast\nclaude-opus-4-8-xhigh-fast - Opus 4.8 1M Extra High Fast\n`,
  );
  process.exit(0);
}

if (kind === "devin" && args.slice(0, 3).join(" ") === "models list --format") {
  console.log(
    JSON.stringify({
      families: [
        {
          family_uid: "devin-acceptance",
          family_label: "Devin Acceptance",
          variants: [
            { model_uid: "devin-acceptance-fast", label: "Fast", max_context_tokens: 200000 },
            { model_uid: "devin-acceptance-deep", label: "Deep", max_context_tokens: 400000 },
          ],
        },
      ],
    }),
  );
  process.exit(0);
}

if (kind === "omp" && args.join(" ") === "models --json") {
  console.log(
    JSON.stringify({
      models: [
        {
          selector: "acceptance/omp-fast",
          name: "OMP Acceptance Fast",
          provider: "acceptance",
          thinking: ["low", "medium"],
        },
        {
          selector: "acceptance/omp-deep",
          name: "OMP Acceptance Deep",
          provider: "acceptance",
          thinking: ["high", "xhigh"],
        },
      ],
    }),
  );
  process.exit(0);
}

if (kind === "antigravity" && args[0] === "models") {
  console.log(
    "Available models\n\nantigravity-acceptance-fast - Antigravity Acceptance Fast\nantigravity-acceptance-deep - Antigravity Acceptance Deep\n",
  );
  process.exit(0);
}

if (kind === "grok" && args[0] === "models") {
  console.log(
    "Default model: grok-acceptance-fast\nAvailable models:\n* grok-acceptance-fast (default)\n  grok-acceptance-deep\n",
  );
  process.exit(0);
}

const modelOptions = {
  cursor: [
    { value: "auto", name: "Auto" },
    { value: "composer-2", name: "Composer 2" },
    { value: "composer-2-fast", name: "Composer 2 Fast" },
    { value: "gpt-5.3-codex-high-fast", name: "Codex 5.3 High Fast" },
    { value: "claude-opus-4-8-xhigh-fast", name: "Opus 4.8 1M Extra High Fast" },
  ],
  devin: [
    { value: "devin-acceptance-fast", name: "Devin Acceptance Fast" },
    { value: "devin-acceptance-deep", name: "Devin Acceptance Deep" },
  ],
  antigravity: [
    { value: "antigravity-acceptance-fast", name: "Antigravity Acceptance Fast" },
    { value: "antigravity-acceptance-deep", name: "Antigravity Acceptance Deep" },
  ],
  grok: [
    { value: "grok-acceptance-fast", name: "Grok Acceptance Fast" },
    { value: "grok-acceptance-deep", name: "Grok Acceptance Deep" },
  ],
  droid: [
    { value: "auto", name: "Auto" },
    { value: "composer-2", name: "Composer 2" },
    { value: "composer-2-fast", name: "Composer 2 Fast" },
    { value: "gpt-5.3-codex", name: "Codex 5.3" },
  ],
  omp: [
    { value: "acceptance/omp-fast", name: "OMP Acceptance Fast" },
    { value: "acceptance/omp-deep", name: "OMP Acceptance Deep" },
  ],
}[kind];

const authMethods = {
  cursor: "cursor_login",
  devin: "windsurf-api-key,cached_token",
  antigravity: "gemini-api-key",
  grok: "cached_token,xai.api_key",
  droid: "device-pairing,factory-api-key",
  omp: "agent",
}[kind];

const isAcp =
  args.includes("acp") ||
  (kind === "droid" && args.includes("--output-format") && args.includes("acp")) ||
  (kind === "grok" && args.includes("stdio"));

if (!isAcp) {
  console.error(`unsupported ${kind} acceptance double invocation: ${args.join(" ")}`);
  process.exit(2);
}

try {
  fs.appendFileSync(
    `${process.env.HOME ?? "/tmp"}/acp-double-env.jsonl`,
    `${JSON.stringify({
      kind,
      reasoning: process.env.SYNARA_ACP_EMIT_REASONING_THEN_TOOL_CALL,
      interleaved: process.env.SYNARA_ACP_EMIT_UPSTREAM_ASSISTANT_MESSAGE_IDS,
      generic: process.env.SYNARA_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS,
      tools: process.env.SYNARA_ACP_EMIT_TOOL_CALLS,
      question: process.env.SYNARA_ACP_EMIT_ASK_QUESTION,
    })}\n`,
  );
} catch {}
const child = spawn(process.env.BUN ?? "bun", [mockAgent], {
  stdio: "inherit",
  env: {
    ...process.env,
    SYNARA_ACP_AUTH_METHODS: authMethods ?? "device-pairing",
    SYNARA_ACP_SUPPORT_SESSION_RESUME: "1",
    SYNARA_ACP_SUPPORT_SESSION_FORK: "1",
    SYNARA_ACP_EMIT_AVAILABLE_COMMANDS: "1",
    SYNARA_PROVIDER_DOUBLE_KIND: kind,
    SYNARA_ACP_MODEL_OPTIONS: JSON.stringify(modelOptions ?? []),
    SYNARA_ACP_PROMPT_RESPONSE_TEXT:
      process.env.SYNARA_ACP_PROMPT_RESPONSE_TEXT ?? `ACCEPTANCE_${kind.toUpperCase()}_RESPONSE`,
  },
});
child.once("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => child.kill(signal));
}
