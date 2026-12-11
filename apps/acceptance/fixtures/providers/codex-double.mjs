#!/usr/bin/env node
// Protocol-level Codex CLI double for acceptance tests. It implements the two
// real process modes Synara uses (`--version`/`exec` and JSON-RPC `app-server`)
// while keeping every repository, adapter, orchestration, persistence, and UI
// code path under test real.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const root = process.env.HOME ?? process.cwd();
const logPath = path.join(root, "codex-double-events.jsonl");
const record = (value) => {
  try {
    fs.appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...value })}\n`);
  } catch {}
};

if (args.includes("--version")) {
  console.log("codex-cli 0.134.0");
  process.exit(0);
}

if (args[0] === "exec") {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
  });
  process.stdin.on("end", () => {
    try {
      const outputIndex = args.indexOf("--output-last-message");
      const schemaIndex = args.indexOf("--output-schema");
      const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : undefined;
      const schemaPath = schemaIndex >= 0 ? args[schemaIndex + 1] : undefined;
      let schema = {};
      try {
        schema = schemaPath ? JSON.parse(fs.readFileSync(schemaPath, "utf8")) : {};
      } catch {}
      const properties = schema && typeof schema === "object" ? (schema.properties ?? {}) : {};
      const result = {};
      for (const key of Object.keys(properties)) {
        if (key === "title")
          result.title = input.includes("pull request")
            ? "feat: acceptance fixture"
            : "Acceptance fixture";
        else if (key === "body") result.body = "Deterministic acceptance body.";
        else if (key === "branch" || key === "branchName")
          result[key] = "acceptance/fixture-branch";
        else if (key === "summary") result.summary = "Acceptance fixture summary.";
        else if (key === "recap") result.recap = "Acceptance fixture recap.";
        else if (key === "prediction") result.prediction = "Continue the acceptance fixture.";
        else if (key === "intent") result.intent = "acceptance fixture";
        else if (key === "completed") result.completed = true;
        else if (key === "reason") result.reason = "Deterministic fixture outcome.";
        else result[key] = `acceptance-${key}`;
      }
      if (Object.keys(result).length === 0) result.title = "Acceptance fixture";
      if (outputPath) fs.writeFileSync(outputPath, `${JSON.stringify(result)}\n`, "utf8");
      record({ kind: "exec", keys: Object.keys(result), promptBytes: input.length });
      process.exit(0);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  });
  process.stdin.resume();
} else {
  const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
  let threadId = "acceptance-codex-thread";
  let threadCwd = process.cwd();
  let turnId;
  let requestCounter = 9900;
  const notify = (method, params) => send({ method, params: { threadId, turnId, ...params } });
  record({ kind: "process", mode: args.join(" ") || "app-server", pid: process.pid });

  const completeTurn = (text, status = "completed", error = null) => {
    if (!turnId) return;
    const itemId = `${turnId}-message`;
    notify("item/completed", {
      item: { type: "agentMessage", id: itemId, text },
    });
    notify("turn/completed", {
      turn: { id: turnId, status, items: [], error },
    });
    record({ kind: "turn-complete", turnId, status });
  };

  const emitFileChange = (cwd) => {
    const filePath = path.join(cwd || threadCwd || process.cwd(), "fixture-created.txt");
    fs.writeFileSync(filePath, "created by the codex acceptance double\n", "utf8");
    const itemId = `${turnId}-file`;
    notify("item/started", {
      item: {
        type: "fileChange",
        id: itemId,
        path: filePath,
        status: "inProgress",
      },
    });
    notify("item/fileChange/outputDelta", { itemId, delta: `created ${filePath}\n` });
    notify("item/completed", {
      item: {
        type: "fileChange",
        id: itemId,
        path: filePath,
        status: "completed",
      },
    });
  };

  const emitCommand = (onCompleted = () => {}, durationMs = 0) => {
    const itemId = `${turnId}-command`;
    notify("item/started", {
      item: {
        type: "commandExecution",
        id: itemId,
        command: "printf acceptance-command",
        cwd: threadCwd,
        status: "inProgress",
      },
    });
    notify("item/commandExecution/outputDelta", { itemId, delta: "acceptance-command\n" });
    const complete = () => {
      notify("item/completed", {
        item: {
          type: "commandExecution",
          id: itemId,
          command: "printf acceptance-command",
          cwd: threadCwd,
          status: "completed",
          exitCode: 0,
        },
      });
      onCompleted();
    };
    if (durationMs > 0) setTimeout(complete, durationMs);
    else complete();
  };

  const respondToApproval = (decision) => {
    record({ kind: "approval-response", decision });
    if (decision === "decline" || decision === "deny" || decision === "reject") {
      notify("item/agentMessage/delta", {
        itemId: `${turnId}-message`,
        delta: " Approval declined by acceptance fixture.",
      });
      completeTurn("Approval declined by acceptance fixture.", "failed", {
        message: "The command approval was declined.",
      });
      return;
    }
    emitCommand();
    notify("item/agentMessage/delta", {
      itemId: `${turnId}-message`,
      delta: " Approval accepted and command completed.",
    });
    completeTurn("Approval accepted and command completed.");
  };

  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      record({ kind: "invalid-json", bytes: line.length });
      return;
    }

    if (!request.method && request.id !== undefined) {
      respondToApproval(request.result?.decision);
      return;
    }
    if (!request.method || request.id === undefined) return;
    const reply = (result) => send({ id: request.id, result });
    if (request.method === "initialize") {
      return reply({
        serverInfo: { name: "codex-acceptance-double", version: "0.134.0" },
        capabilities: {},
      });
    }
    if (request.method === "account/read") return reply({ account: { type: "apiKey" } });
    if (request.method === "account/rateLimits/read") {
      return reply({
        rateLimits: [
          {
            id: "acceptance-primary",
            name: "Primary window",
            usedPercent: 12,
            windowMinutes: 300,
            resetsAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
        ],
      });
    }
    if (request.method === "model/list") {
      const efforts = ["low", "medium", "high", "xhigh"].map((effort) => ({
        reasoningEffort: effort,
        description: effort === "xhigh" ? "Extra High" : effort[0].toUpperCase() + effort.slice(1),
      }));
      return reply({
        data: [
          {
            id: "gpt-6-astra",
            model: "gpt-6-astra",
            displayName: "GPT-6 Astra",
            isDefault: true,
            supportedReasoningEfforts: efforts,
            defaultReasoningEffort: "medium",
            serviceTiers: [
              { id: "standard", description: "Standard" },
              { id: "priority", description: "Fast" },
            ],
          },
          {
            id: "gpt-6-astra-mini",
            model: "gpt-6-astra-mini",
            displayName: "GPT-6 Astra Mini",
            supportedReasoningEfforts: efforts.slice(0, 2),
            defaultReasoningEffort: "low",
          },
        ],
        nextCursor: null,
      });
    }
    if (request.method === "skills/list") return reply({ data: [] });
    if (request.method === "plugin/list") {
      return reply({
        marketplaces: [],
        marketplaceLoadErrors: [],
        featuredPluginIds: [],
        remoteSyncError: null,
      });
    }

    if (request.method.startsWith("thread/")) {
      if (["thread/start", "thread/resume", "thread/fork"].includes(request.method)) {
        threadCwd = request.params?.cwd ?? threadCwd;
        threadId = request.params?.threadId ?? threadId;
        record({
          kind: "thread-open",
          method: request.method,
          cwd: threadCwd,
          threadId,
          approvalPolicy: request.params?.approvalPolicy,
          sandbox: request.params?.sandbox,
        });
        return reply({ thread: { id: threadId, cwd: threadCwd, turns: [] } });
      }
      if (request.method === "thread/read") {
        return reply({ thread: { id: threadId, cwd: threadCwd, turns: [] } });
      }
      if (request.method === "thread/rollback" || request.method === "thread/revert") {
        record({ kind: "thread-rollback", method: request.method, threadId });
        return reply({ thread: { id: threadId, cwd: threadCwd, turns: [] } });
      }
    }

    if (request.method === "turn/start") {
      turnId = `acceptance-turn-${Date.now()}`;
      const itemId = `${turnId}-message`;
      const inputText = (request.params?.input ?? [])
        .map((item) => (typeof item.text === "string" ? item.text : ""))
        .join("\n");
      record({
        kind: "turn-start",
        turnId,
        threadId,
        cwd: threadCwd,
        inputText,
        model: request.params?.model,
        effort: request.params?.effort,
        serviceTier: request.params?.serviceTier,
        collaborationMode: request.params?.collaborationMode?.mode,
        approvalPolicy: request.params?.approvalPolicy,
        sandboxPolicy: request.params?.sandboxPolicy,
      });
      reply({ turn: { id: turnId } });
      setTimeout(() => {
        notify("turn/started", { turn: { id: turnId, status: "inProgress", items: [] } });
        if (inputText.includes("REASONING FIXTURE")) {
          const reasoningId = `${turnId}-reasoning`;
          notify("item/started", { item: { type: "reasoning", id: reasoningId, text: "" } });
          notify("item/reasoning/summaryTextDelta", {
            itemId: reasoningId,
            delta: "Reasoning through the deterministic acceptance path.",
          });
          notify("item/completed", {
            item: { type: "reasoning", id: reasoningId, text: "Reasoning complete" },
          });
        }
        const responseText = inputText.includes("Astra Mini")
          ? "ACCEPTANCE_ASTRA_MINI_RESPONSE"
          : inputText.includes("full Astra")
            ? "ACCEPTANCE_ASTRA_FULL_RESPONSE"
            : inputText.includes("Plan the acceptance fixture")
              ? "ACCEPTANCE_PLAN_MODE_RESPONSE"
              : inputText.includes("Debug the acceptance fixture")
                ? "ACCEPTANCE_DEBUG_MODE_RESPONSE"
                : inputText.includes("after the crash")
                  ? "ACCEPTANCE_CODEX_RECOVERY_RESPONSE"
                  : "ACCEPTANCE_CODEX_RESPONSE";
        notify("item/started", { item: { type: "agentMessage", id: itemId, text: "" } });
        notify("item/agentMessage/delta", { itemId, delta: responseText });

        if (inputText.includes("APPROVAL FIXTURE")) {
          send({
            id: requestCounter++,
            method: "item/commandExecution/requestApproval",
            params: {
              threadId,
              turnId,
              itemId: `${turnId}-approval`,
              command: "printf approval-fixture",
              cwd: threadCwd,
            },
          });
          return;
        }
        if (inputText.includes("CRASH FIXTURE")) {
          record({ kind: "turn-crash", turnId });
          process.exit(1);
        }
        if (inputText.includes("FAIL FIXTURE")) {
          completeTurn("Acceptance fixture failed deterministically.", "failed", {
            message: "Deterministic provider failure requested by the test.",
          });
          return;
        }
        if (inputText.includes("USAGE LIMIT FIXTURE")) {
          completeTurn("Provider usage limit reached.", "failed", {
            message: "usage limit reached; resets in 30 minutes",
          });
          return;
        }
        if (
          inputText.includes("HANG FIXTURE") &&
          !fs.existsSync(path.join(root, "finish-fixture-turn"))
        ) {
          record({ kind: "turn-hanging", turnId });
          return;
        }
        setTimeout(() => {
          const finishTurn = () => {
            if (inputText.includes("FILE FIXTURE")) emitFileChange(threadCwd);
            const completionText = inputText.includes("Astra Mini")
              ? "ACCEPTANCE_ASTRA_MINI_RESPONSE completed"
              : inputText.includes("full Astra")
                ? "ACCEPTANCE_ASTRA_FULL_RESPONSE completed"
                : inputText.includes("Plan the acceptance fixture")
                  ? "ACCEPTANCE_PLAN_MODE_RESPONSE completed"
                  : inputText.includes("Debug the acceptance fixture")
                    ? "ACCEPTANCE_DEBUG_MODE_RESPONSE completed"
                    : inputText.includes("after the crash")
                      ? "ACCEPTANCE_CODEX_RECOVERY_RESPONSE completed"
                      : "ACCEPTANCE_CODEX_RESPONSE completed";
            completeTurn(completionText);
          };
          if (inputText.includes("COMMAND FIXTURE")) {
            emitCommand(finishTurn, 120);
            return;
          }
          finishTurn();
        }, 40);
      }, 20);
      return;
    }

    if (request.method === "turn/steer") {
      record({ kind: "turn-steer", turnId });
      reply({ turn: { id: turnId } });
      notify("item/agentMessage/delta", {
        itemId: `${turnId}-message`,
        delta: " — steered",
      });
      return;
    }
    if (request.method === "turn/interrupt") {
      record({ kind: "turn-interrupt", turnId });
      reply({});
      completeTurn("Interrupted by acceptance fixture.", "interrupted");
      return;
    }
    if (request.method === "turn/compact") {
      record({ kind: "turn-compact", turnId });
      reply({});
      notify("item/started", { item: { type: "contextCompaction", id: `${turnId}-compact` } });
      notify("item/completed", { item: { type: "contextCompaction", id: `${turnId}-compact` } });
      return;
    }

    reply({});
  });

  process.once("SIGTERM", () => {
    record({ kind: "signal", signal: "SIGTERM" });
    process.exit(0);
  });
  process.once("SIGINT", () => {
    record({ kind: "signal", signal: "SIGINT" });
    process.exit(0);
  });
}
