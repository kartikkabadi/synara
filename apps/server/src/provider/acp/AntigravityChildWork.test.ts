// Verifies the local record boundary for child ownership and linked profile paths.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { asAntigravitySubagentCall } from "./AntigravityChildWork.ts";

it("ignores other clients' records and rejects a linked inbox in the native profile", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "synara-antigravity-profile-" });
      const sessionId = "aa100000-0000-0000-0000-000000000000";
      const childId = "aa100000-0000-0000-0000-000000000001";
      const metadata = (id: string) =>
        join(root, ".gemini", "antigravity-cli", "brain", id, ".system_generated");
      const children = join(metadata(sessionId), "subagents");
      const messages = join(metadata(childId), "messages");
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "synara-antigravity-outside-" });
      const descriptor = JSON.stringify({ conversationId: childId });
      const launch = JSON.stringify({
        sender: sessionId,
        content: "Unrelated profile content",
        sourceMetadata: {
          tool: { conversationId: sessionId, toolCall: { id: "call-a", name: "invoke_subagent" } },
        },
      });
      yield* fs.makeDirectory(children, { recursive: true });
      yield* fs.writeFileString(join(children, `${childId}.json`), descriptor);
      const siblingProfile = join(root, ".gemini", "antigravity-acp", "brain");
      const siblingRecords = join(siblingProfile, sessionId, ".system_generated", "subagents");
      const siblingInbox = join(siblingProfile, childId, ".system_generated", "messages");
      yield* fs.makeDirectory(siblingRecords, { recursive: true });
      yield* fs.makeDirectory(siblingInbox, { recursive: true });
      yield* fs.writeFileString(join(siblingRecords, `${childId}.json`), descriptor);
      yield* fs.writeFileString(join(siblingInbox, "launch.json"), launch);
      vi.stubEnv("HOME", root);
      vi.stubEnv("USERPROFILE", root);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const read = () =>
        asAntigravitySubagentCall({
          toolCallId: "call-a",
          data: { rawInput: { _toolName: "invoke_subagent", Prompt: "Only the ACP prompt" } },
        });
      expect(read()?.data.prompt).toBe("Only the ACP prompt");
      expect(read()?.data.receiverAgents).toBeUndefined();

      yield* fs.writeFileString(join(outside, "launch.json"), launch);
      yield* fs.makeDirectory(metadata(childId), { recursive: true });
      yield* Effect.promise(() =>
        symlink(outside, messages, process.platform === "win32" ? "junction" : "dir"),
      );
      expect(read()?.data.receiverAgents).toBeUndefined();
      expect(JSON.stringify(read())).not.toContain("Unrelated profile content");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
