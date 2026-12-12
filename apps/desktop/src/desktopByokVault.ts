// Built-in account keys travel only on the currently owned server's IPC channel.
import type { ChildProcess } from "node:child_process";
import { lstat, mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  DesktopByokIpcRequest,
  type DesktopByokIpcResponse,
  normalizePiByokBaseUrl,
  PI_BYOK_ENDPOINTS,
  piByokProvider,
  SECRET_VALUE_MAX_LENGTH,
} from "@synara/contracts";
import { isPiByokApiKey } from "@synara/shared/providerInstances";
import { Schema } from "effect";

import type { VaultKeyStore } from "./browserAutomation/vaultKeyProtection";
import { readRegularFile, writePrivateFileAtomically } from "./privateFiles";

type Result = Pick<DesktopByokIpcResponse, "status" | "apiKey" | "baseUrl">;
export class DesktopByokVault {
  private readonly directory: string;
  // Serialize across backend restarts so a pending rotation cannot undo a later removal.
  private pending = Promise.resolve();

  constructor(
    baseDir: string,
    private readonly bundleId: string,
    private readonly store: VaultKeyStore,
  ) {
    this.directory = join(baseDir, "built-in-keys-" + bundleId);
  }

  attach(child: ChildProcess, isCurrentChild: () => boolean): void {
    const current = () => child.connected && isCurrentChild();
    const onMessage = (request: unknown) => {
      if (!current() || !Schema.is(DesktopByokIpcRequest)(request)) return;
      const reply = (result: Result) => {
        if (!current()) return;
        const response: DesktopByokIpcResponse = {
          type: "synara:byok:response",
          id: request.id,
          ...result,
        };
        try {
          child.send(response, () => {});
        } catch {
          // The owned server exited. Never log failed sends containing keys.
        }
      };
      this.pending = this.pending.then(async () => {
        if (!current()) return;
        try {
          reply(await this.handle(request));
        } catch {
          reply({ status: "error" });
        }
      });
    };
    child.on("message", onMessage);
    child.once("exit", () => child.removeListener("message", onMessage));
  }

  private async handle({
    instanceId,
    op,
    apiKey,
    baseUrl,
  }: DesktopByokIpcRequest): Promise<Result> {
    const provider = piByokProvider(instanceId);
    if (
      !provider ||
      (op === "write" && provider === "custom"
        ? !baseUrl || normalizePiByokBaseUrl(baseUrl) !== baseUrl
        : baseUrl !== undefined) ||
      (op === "write" ? !apiKey || !isPiByokApiKey(provider, apiKey) : apiKey !== undefined)
    ) {
      return { status: "error" };
    }
    const path = join(this.directory, instanceId + ".enc");
    try {
      if (op === "write") await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const dir = await lstat(this.directory);
      if (
        !dir.isDirectory() ||
        (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0))
      ) {
        return { status: "error" };
      }
      // Forgetting a key must also work when the OS key store is locked.
      if (op === "remove") {
        await unlink(path);
        return { status: "ok" };
      }
      // Missing accounts need no Keychain interaction, even when other keys exist.
      const encrypted =
        op === "read" ? await readRegularFile(path, SECRET_VALUE_MAX_LENGTH * 4) : null;
      if (!(await this.store.available())) return { status: "unavailable" };
      // Bind the ciphertext to its application, account and destination. A renamed
      // file or changed provider endpoint must never receive an existing key.
      const scope = (target?: string) =>
        JSON.stringify([
          1,
          this.bundleId,
          instanceId,
          provider,
          provider === "custom" ? target : PI_BYOK_ENDPOINTS[provider],
        ]) + "\n";
      if (encrypted === null) {
        await writePrivateFileAtomically(path, this.store.encrypt(scope(baseUrl) + apiKey));
        return { status: "ok" };
      }
      const value = this.store.decrypt(encrypted);
      let target: string | undefined;
      if (provider === "custom") {
        const binding: unknown = JSON.parse(value.slice(0, value.indexOf("\n")));
        if (!Array.isArray(binding) || typeof binding[4] !== "string") return { status: "error" };
        target = normalizePiByokBaseUrl(binding[4]);
        if (!target) return { status: "error" };
      }
      const expected = scope(target);
      const key = value.slice(expected.length);
      if (
        !value.startsWith(expected) ||
        key.length > SECRET_VALUE_MAX_LENGTH ||
        !isPiByokApiKey(provider, key)
      )
        return { status: "error" };
      return { status: "ok", apiKey: key, baseUrl: target };
    } catch (error) {
      if (op !== "write" && (error as NodeJS.ErrnoException)?.code === "ENOENT")
        return { status: op === "remove" ? "ok" : "missing" };
      return { status: "error" };
    }
  }
}
