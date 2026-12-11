#!/usr/bin/env node
// Deterministic OpenAI-compatible chat-completions backend used by real CLI
// providers in acceptance tests. It implements enough of the wire protocol for
// provider executables to perform real HTTP, SSE streaming, retries, and teardown.
import http from "node:http";
import fs from "node:fs";

const portFile = process.argv[2];
const server = http.createServer((request, response) => {
  console.error(`acceptance-backend ${request.method} ${request.url}`);
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname.endsWith("/responses") && request.method === "POST") {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      let payload = {};
      try {
        payload = JSON.parse(body || "{}");
      } catch {}
      const model = typeof payload.model === "string" ? payload.model : "gpt-5";
      const text = "ACCEPTANCE_OPENCODE_RESPONSE";
      const id = `resp_acceptance_${Date.now()}`;
      const itemId = `msg_acceptance_${Date.now()}`;
      const outputItem = {
        type: "message",
        id: itemId,
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      };
      const completed = {
        id,
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        status: "completed",
        model,
        output: [outputItem],
        parallel_tool_calls: true,
        tool_choice: "auto",
        tools: [],
        usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
      };
      if (payload.stream === true) {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const event = (type, data) => {
          response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        event("response.created", {
          type: "response.created",
          response: { ...completed, status: "in_progress", output: [] },
        });
        event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...outputItem, status: "in_progress", content: [] },
        });
        event("response.content_part.added", {
          type: "response.content_part.added",
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
        event("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          delta: text,
        });
        event("response.output_text.done", {
          type: "response.output_text.done",
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          text,
        });
        event("response.content_part.done", {
          type: "response.content_part.done",
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text, annotations: [] },
        });
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: outputItem,
        });
        event("response.completed", { type: "response.completed", response: completed });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(completed));
    });
    return;
  }
  if (url.pathname.endsWith("/messages") && request.method === "POST") {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      let payload = {};
      try {
        payload = JSON.parse(body || "{}");
      } catch {}
      const model = typeof payload.model === "string" ? payload.model : "claude-acceptance";
      const text = "ACCEPTANCE_CLAUDE_RESPONSE";
      const id = `msg_acceptance_${Date.now()}`;
      if (payload.stream === true) {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const event = (type, data) => {
          response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        event("message_start", {
          type: "message_start",
          message: {
            id,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 8, output_tokens: 1 },
          },
        });
        event("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
        event("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        });
        event("content_block_stop", { type: "content_block_stop", index: 0 });
        event("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 4 },
        });
        event("message_stop", { type: "message_stop" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id,
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 8, output_tokens: 4 },
        }),
      );
    });
    return;
  }
  if (!url.pathname.endsWith("/chat/completions") || request.method !== "POST") {
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "not found" } }));
    return;
  }
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    let payload = {};
    try {
      payload = JSON.parse(body || "{}");
    } catch {}
    const prompt = Array.isArray(payload.messages)
      ? payload.messages
          .map((message) => (typeof message?.content === "string" ? message.content : ""))
          .join("\n")
      : "";
    const model = typeof payload.model === "string" ? payload.model : "acceptance-fast";
    const text = prompt.includes("FAIL FIXTURE")
      ? "ACCEPTANCE_MODEL_BACKEND_FAILURE"
      : "ACCEPTANCE_OPENCODE_RESPONSE";
    const id = `chatcmpl-acceptance-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    if (payload.stream === true) {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const writeChunk = (delta, finishReason = null) => {
        response.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      };
      writeChunk({ role: "assistant", content: "" });
      writeChunk({ role: "assistant", content: text });
      writeChunk({}, "stop");
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id,
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: text },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
      }),
    );
  });
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object" && portFile) {
    fs.writeFileSync(portFile, String(address.port), "utf8");
  }
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => process.exit(0));
}
