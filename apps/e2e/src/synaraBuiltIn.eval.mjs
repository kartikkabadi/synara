// Offline macOS eval: bun --no-install --no-env-file apps/e2e/src/synaraBuiltIn.eval.mjs
// Run against staged sources with installed workspace dependencies. Add --restart to reopen
// the same test home with a fresh server process. No external server, credentials or login needed.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { DEFAULT_MODEL_BY_PROVIDER } from "@synara/contracts";

const modelIds = {
  openai: DEFAULT_MODEL_BY_PROVIDER.codex,
  anthropic: DEFAULT_MODEL_BY_PROVIDER.claudeAgent,
};
const customBase = "https://catalog.invalid/mount/v1";
const presetRoutes = {
  google: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/messages",
  xai: "https://api.x.ai/v1/responses",
  deepseek: "https://api.deepseek.com/chat/completions",
  groq: "https://api.groq.com/openai/v1/chat/completions",
  mistral: "https://api.mistral.ai/v1/chat/completions",
  opencode: "https://opencode.ai/inference/openai/v1/chat/completions",
  "opencode-go": "https://opencode.ai/inference/go/openai/v1/chat/completions",
  custom: customBase + "/chat/completions",
};
const attemptsPerRun = 8 + Object.keys(presetRoutes).length;
const digest = (key) => createHash("sha256").update(key).digest("hex");
const followPrompt = "Continue this thread and acknowledge the previous tool result.";
const freshPrompt = "Please confirm this fresh local chat.";
const waitingPrompt =
  "List my projects and set the simulated device to dark appearance. Wait for approval.";
const stalePrompt = "Continue the original chat with the original account.";
const toolName = "synara_run_code";
const udid = "00000000-0000-4000-8000-000000000001";
const code = `
  const found = await tools.find("synara_list_projects");
  if (found.value.tools[0]?.name !== "synara_list_projects") throw new Error("discovery failed");
  const projects = await tools.call("synara_list_projects", {});
  const action = await tools.call("device_configure", {udid:"${udid}",appearance:"dark"});
  return { titles: projects.value.projects.map(p => p.title), action };
`;

function openAiEvents(tool, text) {
  const id = randomUUID().replaceAll("-", "");
  const item = tool
    ? {
        type: "function_call",
        name: toolName,
        id: "fc_" + id,
        call_id: "call_" + id,
        arguments: JSON.stringify({ code }),
      }
    : {
        type: "message",
        role: "assistant",
        id: "msg_" + id,
        content: [{ type: "output_text", text, annotations: [] }],
      };
  return [
    { type: "response.created", response: { id: "resp_" + id } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: tool ? { ...item, arguments: "" } : { ...item, content: [] },
    },
    tool
      ? { type: "response.function_call_arguments.delta", output_index: 0, delta: item.arguments }
      : { type: "response.output_text.delta", output_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_" + id,
        status: "completed",
        output: [item],
        usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
      },
    },
  ];
}

function anthropicEvents(tool, text, model) {
  return [
    {
      type: "message_start",
      message: {
        id: "msg_local",
        type: "message",
        model,
        role: "assistant",
        content: [],
        usage: { input_tokens: 50, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: tool
        ? { type: "tool_use", id: "toolu_local", name: toolName, input: {} }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify({ code }) }
        : { type: "text_delta", text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: tool ? "tool_use" : "end_turn" },
      usage: { output_tokens: 20 },
    },
    { type: "message_stop" },
  ];
}

// Preloaded in the isolated server only. The SDK, gateway transport, interpreter,
// permission checks and conversation pipeline run normally, including the approval RPC.
async function installFixture() {
  assert(!Bun.which("pi"), "pi must be absent");
  const { IosSimulatorBackend } = await import("../../server/src/device/IosSimulatorBackend.ts");
  const expected = JSON.parse(process.env.BYOK_EVAL_DIGESTS);
  let effects = 0;
  Object.assign(IosSimulatorBackend.prototype, {
    async availability() {
      return { kind: "available" };
    },
    async listDevices() {
      return [];
    },
    async configure(device, config) {
      console.log("eval: device invoked");
      assert(device === udid && config.kind === "appearance" && config.appearance === "dark");
      assert(++effects === 1, "unexpected device action");
      console.log("eval: simulated device accepted one action");
    },
  });
  const localFetch = globalThis.fetch;
  const counts = { openai: 0, anthropic: 0 };
  globalThis.fetch = Object.assign(
    async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === process.env.BYOK_EVAL_ORIGIN) return localFetch(input, init);
      const endpoint = url.origin + url.pathname;
      if (
        request.method === "GET" &&
        (endpoint === customBase + "/models" ||
          /^https:\/\/opencode\.ai\/inference\/(go\/)?v1\/models$/.test(endpoint))
      ) {
        const key = request.headers.get("authorization")?.replace(/^Bearer /, "");
        if (endpoint.startsWith(customBase)) assert(key && digest(key) === expected.custom);
        else assert(!key && !request.headers.has("x-api-key"));
        return Response.json({
          object: "list",
          data: [{ id: endpoint.startsWith(customBase) ? "demo" : "beam-free", object: "model" }],
        });
      }
      const preset = Object.keys(presetRoutes).find((id) => presetRoutes[id] === endpoint);
      if (preset) {
        console.log("eval: upstream attempt " + preset);
        const credential =
          request.headers.get("authorization")?.replace(/^Bearer /, "") ??
          request.headers.get("x-api-key");
        assert(credential && digest(credential) === expected[preset]);
        assert(request.redirect === "error" && request.method === "POST");
        if (preset.startsWith("opencode")) {
          assert(request.headers.get("x-opencode-session"));
          assert(/^Synara\/\d+\./.test(request.headers.get("user-agent")));
        }
        const body = await request.json();
        const tools = [
          ...(body.tools ?? []),
          ...(body.input ?? []).flatMap((item) => item.tools ?? []),
        ].filter((tool) => !tool.defer_loading);
        assert(
          body.stream &&
            tools.length === 1 &&
            (tools[0].function?.name ?? tools[0].name) === toolName,
          "unexpected tools " + preset,
        );
        if (preset === "google") {
          const signature = "offline-gemini-tool-signature";
          const result = body.messages.find((m) => m.role === "tool");
          if (!result) {
            const call = {
              index: 0,
              id: "call_google",
              type: "function",
              function: {
                name: toolName,
                arguments: JSON.stringify({
                  code: 'return await tools.call("synara_list_projects", {});',
                }),
              },
              extra_content: { google: { thought_signature: signature } },
            };
            const chunk = {
              id: "chatcmpl-tool",
              object: "chat.completion.chunk",
              created: 1,
              model: body.model,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", tool_calls: [call] },
                  finish_reason: "tool_calls",
                },
              ],
            };
            console.log("eval: verified google tool call");
            return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
              headers: { "content-type": "text/event-stream" },
            });
          }
          assert(result.content.includes(process.env.BYOK_EVAL_PROJECT));
          const call = body.messages
            .flatMap((m) => m.tool_calls ?? [])
            .find((c) => c.id === result.tool_call_id);
          assert.equal(call?.extra_content?.google?.thought_signature, signature);
        }
        const text = "offline " + preset + " verified";
        const events =
          preset === "xai"
            ? openAiEvents(false, text)
            : preset === "openrouter"
              ? anthropicEvents(false, text, body.model)
              : undefined;
        const sse = events
          ? events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join("")
          : "data: " +
            JSON.stringify({
              id: "chatcmpl-local",
              object: "chat.completion.chunk",
              created: 1,
              model: body.model,
              choices: [
                { index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" },
              ],
            }) +
            "\n\ndata: [DONE]\n\n";
        console.log("eval: verified " + preset + " request");
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      }
      const upstream =
        url.origin === "https://api.openai.com" && url.pathname === "/v1/responses"
          ? "openai"
          : url.origin === "https://api.anthropic.com" && url.pathname === "/v1/messages"
            ? "anthropic"
            : null;
      if (!upstream) throw new Error("External connections disabled.");
      console.log("eval: upstream attempt " + upstream);
      const openai = upstream === "openai";
      const credential = openai
        ? request.headers.get("authorization")?.replace(/^Bearer /, "")
        : request.headers.get("x-api-key");
      const body = await request.json();
      const wire = JSON.stringify(body);
      assert(!wire.includes(stalePrompt), "previous chat sent after credential change");
      const follow = openai && wire.includes(followPrompt);
      const fresh = openai && wire.includes(freshPrompt);
      const waiting = openai && wire.includes(waitingPrompt);
      if (waiting) {
        const result = body.input.find((item) => item.type === "function_call_output")?.output;
        if (result && !/sk-(proj|ant-api03)-offline-/.test(result)) {
          console.log("eval: unexpected tool outcome " + JSON.stringify(result).slice(0, 350));
        }
        console.log(
          "eval: pending tool, previous result supplied=" +
            Boolean(result) +
            " rotated=" +
            Boolean(credential && digest(credential) === expected.rotated) +
            " denied=" +
            /denied|cancelled/.test(result ?? ""),
        );
        assert(!result, "suspended turn submitted another request");
      }
      const expectedKey = fresh ? expected.rotated : expected[upstream];
      assert(credential && digest(credential) === expectedKey, "wrong authorization header");
      assert(
        (init?.redirect === "error" || request.redirect === "error") && request.method === "POST",
      );
      assert(!request.headers.has(openai ? "x-api-key" : "authorization"));
      assert(!request.headers.has("openai-project") && !request.headers.has("openai-organization"));
      assert(body.model === modelIds[upstream] && !body.fallbacks?.length, "unexpected model");
      assert(
        !/sk-(proj|ant-api03)-offline-/.test(request.url + wire),
        "credential in model body or url",
      );
      // Pi can send OpenAI tools inline. Anthropic also reserves an inactive cache placeholder.
      const tools = [
        ...(body.tools ?? []),
        ...(body.input ?? []).flatMap((item) =>
          item.type === "additional_tools" ? item.tools : [],
        ),
      ].filter(
        (t) => openai || t.name !== "__pi_deferred_placeholder__" || t.defer_loading !== true,
      );
      assert(
        body.stream === true && tools.length === 1 && tools[0].name === toolName,
        "expected only the scoped gateway tool",
      );
      const step = waiting ? 0 : ++counts[upstream];
      if (step > 2) {
        assert((step === 3 && follow) || (step === 4 && fresh), "unexpected model call");
      }
      if (step === 2) {
        const returned = openai
          ? body.input.find((item) => item.type === "function_call_output")?.output
          : body.messages.at(-1)?.content.find((item) => item.type === "tool_result")?.content;
        const output = typeof returned === "string" ? returned : returned?.[0]?.text;
        if (!output) throw new Error("missing gateway result");
        const result = JSON.parse(output).value;
        assert(result.titles.includes(process.env.BYOK_EVAL_PROJECT), "missing real project");
        assert(result.action.ok === openai && effects === 1, "approval not enforced");
        if (!openai) assert(/denied|cancelled/i.test(JSON.stringify(result.action)));
      }
      const text = follow
        ? "follow-up verified"
        : fresh
          ? "new credential verified"
          : "offline " + upstream + " verified";
      const events = openai
        ? openAiEvents(step === 1 || waiting, text)
        : anthropicEvents(step === 1, text, body.model);
      const sse = events
        .map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n")
        .join("");
      // Allow the real turn-start event to reach the approval service before the streamed tool call.
      if (waiting || step === 1) await delay(150);
      console.log("eval: verified " + upstream + " request " + step);
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
    { preconnect() {} },
  );
}

async function evaluate(rpc, home, accounts, project, check, issues) {
  const request = async (method, input) => {
    const response = await rpc.request(method, input).catch((error) => {
      check(String(error), method + " failure");
      throw error;
    });
    check(JSON.stringify(response ?? null), method);
    return response;
  };
  const dispatch = (type, fields) =>
    request("orchestration.dispatchCommand", {
      type,
      commandId: randomUUID(),
      createdAt: new Date().toISOString(),
      ...fields,
    });
  const status = async () => (await request("server.refreshProviders")).providers;
  const settings = await request("server.getSettings");
  assert(!Object.keys(settings.providerInstances).length, "expected a fresh install");
  const providerInstances = {};
  for (const { instanceId, upstream, apiKey } of accounts) {
    providerInstances[instanceId] = {
      driver: "pi",
      displayName: "Synara Built-in " + upstream,
      enabled: true,
    };
    await request("server.updateSettings", { providerInstances });
    await request("server.setPiByokKey", {
      instanceId,
      apiKey,
      ...(upstream === "custom" ? { baseUrl: customBase } : {}),
    });
    if (upstream in presetRoutes) continue;
    await assert.rejects(
      request("server.setPiByokKey", {
        instanceId,
        apiKey: accounts.find((a) => a.upstream !== upstream).apiKey,
      }),
      /api key/i,
    );
  }
  const configured = await status();
  const turns = [];
  const projectId = randomUUID();
  const workspaceRoot = join(home, "project");
  await fs.mkdir(workspaceRoot);
  await dispatch("project.create", { projectId, title: project, workspaceRoot });
  const createChat = (turn) =>
    dispatch("thread.create", {
      ...turn,
      projectId,
      title: "Offline chat",
      envMode: "local",
      branch: null,
      worktreePath: null,
    });
  const send = (turn, text) =>
    dispatch("thread.turn.start", {
      ...turn,
      message: { messageId: randomUUID(), role: "user", text, attachments: [] },
    });
  const detail = async (threadId) =>
    (await request("orchestration.getThreadDetailSnapshot", { threadId })).thread;
  const expectReply = async (turn, prompt, expected, previousId) => {
    await send(turn, prompt);
    const due = Date.now() + 20000;
    while (true) {
      const thread = await detail(turn.threadId);
      const latest = thread.latestTurn;
      if (latest?.state === "completed" && latest.turnId !== previousId) {
        assert(thread.messages.some((m) => m.role === "assistant" && m.text === expected));
        console.log(expected);
        return;
      }
      if (Date.now() > due || latest?.state === "error" || thread.session?.lastError)
        throw new Error("chat failed " + expected + " " + thread.session?.lastError);
      await delay(100);
    }
  };
  const checkPending = async (turn) => {
    // Rotate while a program is waiting for consent. Neither credential may
    // be used to continue an already submitted prompt after the change.
    const suspended = { ...turn, threadId: randomUUID() };
    await createChat(suspended);
    await send(suspended, waitingPrompt);
    let changed = false;
    const deadline = Date.now() + 20000;
    while (true) {
      const thread = await detail(suspended.threadId);
      const approval = thread.activities.find(
        (a) => a.kind === "approval.requested" && a.payload.toolName === "device_configure",
      );
      if (approval && !changed) {
        await request("server.setPiByokKey", {
          instanceId: accounts[0].instanceId,
          apiKey: accounts[0].apiKey + "-rotated",
        });
        assert(approval.payload.approvalScope === "device-task");
        changed = true;
        console.log("changed key during a pending device approval");
        await dispatch("thread.approval.respond", {
          threadId: suspended.threadId,
          requestId: approval.payload.requestId,
          decision: "decline",
        });
      }
      if (changed && ["error", "interrupted"].includes(thread.latestTurn?.state)) break;
      if (
        Date.now() > deadline ||
        ["completed", "error", "interrupted"].includes(thread.latestTurn?.state)
      )
        throw new Error(
          "pre-rotation prompt did not end safely " +
            JSON.stringify([
              changed,
              thread.latestTurn?.state,
              thread.session?.lastError,
              thread.activities.slice(-5).map((a) => a.kind),
            ]),
        );
      await delay(100);
    }
    console.log("pending prompt received an error or interruption after rotation");
  };
  for (const { instanceId, upstream } of accounts) {
    const account = configured.find((row) => row.instanceId === instanceId);
    assert(
      account?.status === "ready" && account.authType === "apiKey",
      upstream + " account unavailable",
    );
    const { models } = await request("provider.listModels", {
      instanceId,
      provider: "pi",
      refresh: "now",
    });
    assert(
      models.length && models.every((m) => m.slug.startsWith(upstream + "/")),
      "incorrect catalog",
    );
    const model =
      upstream === "google"
        ? models.find((m) => m.slug.startsWith("google/gemini-3"))?.slug
        : models[0].slug;
    assert(model, "missing compatible model");
    if (upstream in presetRoutes) {
      const turn = {
        threadId: randomUUID(),
        modelSelection: { provider: "pi", instanceId, model },
        runtimeMode: "approval-required",
        interactionMode: "default",
      };
      await createChat(turn);
      await expectReply(turn, "Confirm this offline test.", "offline " + upstream + " verified");
      continue;
    }
    assert(
      !/haiku/i.test(model) && model === upstream + "/" + modelIds[upstream],
      "unexpected first model " + model,
    );
    const threadId = randomUUID();
    const turn = {
      threadId,
      modelSelection: { provider: "pi", instanceId, model },
      runtimeMode: "approval-required",
      interactionMode: "default",
    };
    if (upstream === "openai") {
      try {
        await checkPending(turn);
      } catch (error) {
        issues.push(error);
      } finally {
        await request("server.setPiByokKey", { instanceId, apiKey: accounts[0].apiKey });
      }
    }
    turns.push(turn);
    await createChat(turn);
    await send(turn, "List my projects and set the simulated device to dark appearance.");
    const decision = upstream === "openai" ? "accept" : "decline";
    let answered = false;
    const deadline = Date.now() + 20000;
    while (true) {
      const thread = await detail(threadId);
      const approval = thread.activities.find(
        (a) => a.kind === "approval.requested" && a.payload.toolName === "device_configure",
      );
      if (approval && !answered) {
        assert(approval.payload.approvalScope === "device-task");
        await dispatch("thread.approval.respond", {
          threadId,
          requestId: approval.payload.requestId,
          decision,
        });
        answered = true;
      }
      if (thread.latestTurn?.state === "completed") {
        assert(
          answered &&
            thread.activities.some(
              (a) => a.kind === "approval.resolved" && a.payload.decision === decision,
            ),
          "missing approval decision",
        );
        assert(
          thread.messages.some(
            (m) => m.role === "assistant" && m.text === "offline " + upstream + " verified",
          ),
          "assistant response missing",
        );
        console.log(upstream, model, "chat and gateway", decision, "passed");
        if (upstream === "openai")
          await expectReply(turn, followPrompt, "follow-up verified", thread.latestTurn.turnId);
        break;
      }
      if (
        thread.activities.some((a) => a.kind === "provider.turn.start.failed") ||
        thread.latestTurn?.state === "error" ||
        Date.now() > deadline
      )
        throw new Error(
          upstream +
            " failed: " +
            JSON.stringify([
              thread.session?.lastError,
              thread.activities.slice(-3).map((a) => a.summary),
            ]),
        );
      await delay(100);
    }
  }
  // Existing sessions must not switch billing identities or retain a removed key.
  for (const [index, turn] of turns.entries()) {
    const account = accounts[index];
    await request("server.setPiByokKey", {
      instanceId: account.instanceId,
      apiKey: index === 0 ? account.apiKey + "-rotated" : null,
    });
    await send(turn, stalePrompt);
    const deadline = Date.now() + 12000;
    while (true) {
      const thread = await detail(turn.threadId);
      const failure = thread.activities.find((a) => a.kind === "provider.turn.start.failed");
      if (failure || (thread.latestTurn?.state === "error" && thread.session?.lastError)) {
        const error = JSON.stringify([failure?.payload, thread.session?.lastError]);
        assert(/built-in|api key/i.test(error), "unexpected failure after key change " + error);
        console.log(
          account.upstream,
          index === 0 ? "rotation" : "removal",
          "returned a chat error",
        );
        break;
      }
      if (Date.now() > deadline) throw new Error("stale session did not reject the key change");
      await delay(100);
    }
  }
  const after = await status();
  assert(after.find((row) => row.instanceId === accounts[0].instanceId)?.available === true);
  assert(after.find((row) => row.instanceId === accounts[1].instanceId)?.available === false);
  await assert.rejects(
    request("provider.listModels", {
      provider: "pi",
      instanceId: accounts[1].instanceId,
      refresh: "now",
    }),
    /api key/i,
  );
  // A new chat chosen by the owner must work with the replacement credential.
  const fresh = { ...turns[0], threadId: randomUUID() };
  await createChat(fresh);
  await expectReply(fresh, freshPrompt, "new credential verified");
  await request("server.getSettings");
  await request("server.getConfig");
  await request("orchestration.getSnapshot");
  return turns[0].threadId;
}

async function main() {
  const { bindEphemeralHttpServer } = await import("./harness/network.ts");
  const { workspaceRpc } = await import("./harness/rpc.ts");
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "synara-built-in-")));
  const project = "eval-" + randomUUID();
  const accounts = [...Object.keys(modelIds), ...Object.keys(presetRoutes)].map((upstream) => ({
    upstream,
    instanceId: "synara-byok-" + upstream + "-" + randomUUID(),
    apiKey:
      ({ openai: "sk-proj-", anthropic: "sk-ant-api03-", openrouter: "sk-or-" }[upstream] ?? "") +
      "offline-" +
      randomUUID().replaceAll("-", "").repeat(2),
  }));
  const check = (value, where) => {
    assert(
      accounts.every((a) => !value.includes(a.apiKey)),
      "credential exposed via " + where,
    );
  };
  const issues = [];
  let savedThreadId;
  const launch = async (restart) => {
    const reservation = await bindEphemeralHttpServer();
    const { origin } = reservation;
    const { port } = new URL(origin);
    await reservation.close();
    const sandbox = `(version 1)(allow default)(deny network*)
    (allow network-bind (local ip "localhost:${port}"))
    (allow network-inbound (local ip "localhost:${port}"))
    (allow network-outbound (remote ip "localhost:${port}"))
    (deny process-exec)(allow process-exec (literal ${JSON.stringify(await fs.realpath(process.execPath))}))
    (deny file-write*)(allow file-write* (subpath ${JSON.stringify(home)})(subpath "/dev"))`;
    const child = Bun.spawn(
      [
        "/usr/bin/sandbox-exec",
        "-p",
        sandbox,
        process.execPath,
        "--no-install",
        "--no-env-file",
        "--preload",
        import.meta.path,
        resolve(import.meta.dir, "../../server/src/index.ts"),
        "--home-dir",
        home,
        "--port",
        port,
        "--host",
        "127.0.0.1",
        "--no-browser",
        "--no-auto-bootstrap-project-from-cwd",
      ],
      {
        cwd: home,
        env: {
          HOME: home,
          TMPDIR: home,
          PATH: "/usr/bin:/bin",
          SHELL: "/bin/sh",
          PI_OFFLINE: "1",
          SYNARA_PATH_HYDRATED: "1",
          BYOK_EVAL_ORIGIN: origin,
          BYOK_EVAL_PROJECT: project,
          BYOK_EVAL_DIGESTS: JSON.stringify({
            ...Object.fromEntries(accounts.map((a) => [a.upstream, digest(a.apiKey)])),
            rotated: digest(accounts[0].apiKey + "-rotated"),
          }),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const logs = Promise.all([child.stdout.text(), child.stderr.text()]);
    let completed = false;
    try {
      const deadline = Date.now() + 25000;
      while (true) {
        if (child.exitCode !== null || Date.now() >= deadline) throw new Error("startup failed");
        try {
          await fetch(origin + "/health", { signal: AbortSignal.timeout(1000) });
          break;
        } catch {
          await delay(100);
        }
      }
      const rpc = await workspaceRpc(origin);
      try {
        if (!restart) {
          savedThreadId = await evaluate(rpc, home, accounts, project, check, issues);
        } else {
          const statuses = await rpc.request("server.refreshProviders");
          check(JSON.stringify(statuses), "restart status");
          for (const { instanceId } of accounts) {
            const row = statuses.providers.find((item) => item.instanceId === instanceId);
            assert(row?.available === false && row.authStatus === "unauthenticated");
          }
          const { thread } = await rpc.request("orchestration.getThreadDetailSnapshot", {
            threadId: savedThreadId,
          });
          check(JSON.stringify(thread), "restored chat");
          assert(
            thread.messages.some(
              (m) => m.role === "assistant" && m.text === "offline openai verified",
            ),
          );
          console.log("server restart preserved history and cleared session keys");
        }
        completed = true;
      } finally {
        await rpc[Symbol.asyncDispose]();
      }
    } finally {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await child.exited;
      clearTimeout(timer);
      const output = (await logs).join("\n");
      check(output, "server logs");
      let files = 0;
      for (const item of await fs.readdir(home, { recursive: true, withFileTypes: true })) {
        if (item.isFile()) {
          check(await fs.readFile(join(item.parentPath, item.name)), "server state");
          files++;
        }
      }
      assert(files > 0, "empty server state");
      console.log("no synthetic keys in RPC responses, logs or", files, "server files");
      const attempts = output.match(/eval: upstream attempt/g)?.length ?? 0;
      if (!completed || attempts !== (restart ? 0 : attemptsPerRun))
        console.error(
          output
            .split("\n")
            .filter((l) => /eval:|ERROR|failed:/.test(l))
            .slice(-35),
        );
      if (restart) assert.equal(attempts, 0, "unexpected restart request");
      else if (completed) {
        assert.equal(attempts, attemptsPerRun, "unexpected request after key change");
        assert.equal(output.match(/eval: verified/g)?.length, attemptsPerRun);
        assert.equal(output.match(/eval: device invoked/g)?.length, 1);
        assert.equal(output.match(/eval: simulated device accepted/g)?.length, 1);
      }
    }
  };
  try {
    await launch(false).catch((error) => issues.push(error));
    if (process.argv.includes("--restart") && savedThreadId)
      await launch(true).catch((error) => issues.push(error));
    if (issues.length) throw new AggregateError(issues, "server eval failed");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
  console.log("key rotation, removal, account isolation and credential scans passed");
}

if (process.env.BYOK_EVAL_ORIGIN) await installFixture();
else if (import.meta.main) await main();
