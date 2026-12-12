// Only the desktop-owned server has an inherited IPC channel to the local vault.
import { randomUUID } from "node:crypto";
import {
  DESKTOP_BYOK_IPC_ENV,
  type DesktopByokIpcRequest,
  DesktopByokIpcResponse,
} from "@synara/contracts";
import { Schema } from "effect";

let enabled = false;

export function initializeDesktopByokBridge(owned: boolean): void {
  const requested = process.env[DESKTOP_BYOK_IPC_ENV] === "1";
  delete process.env[DESKTOP_BYOK_IPC_ENV];
  enabled =
    requested &&
    owned &&
    process.env.SYNARA_MODE === "desktop" &&
    process.connected === true &&
    typeof process.send === "function";
}

export function desktopByokEnabled(): boolean {
  return enabled;
}

type VaultOperation =
  | { op: "read" }
  | { op: "write"; apiKey: string; baseUrl?: string | undefined }
  | { op: "remove" };

// The credential service serializes operations. Correlation and cleanup also
// fence delayed replies after timeouts, cancellation or loss of the parent.
export function requestDesktopByok(
  instanceId: string,
  operation: VaultOperation,
  signal: AbortSignal,
): Promise<DesktopByokIpcResponse> {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const request: DesktopByokIpcRequest = {
      type: "synara:byok:request",
      id,
      instanceId,
      ...operation,
    };
    const timeout = setTimeout(fail, 10_000);
    timeout.unref();
    function cleanup() {
      clearTimeout(timeout);
      process.off("message", receive);
      process.off("disconnect", fail);
      signal.removeEventListener("abort", fail);
    }
    function fail() {
      cleanup();
      reject(new Error("Desktop key storage is unavailable."));
    }
    function receive(raw: unknown) {
      if (!Schema.is(DesktopByokIpcResponse)(raw) || raw.id !== id) return;
      cleanup();
      resolve(raw);
    }
    if (!enabled || !process.connected || !process.send || signal.aborted) return fail();
    process.on("message", receive);
    process.once("disconnect", fail);
    signal.addEventListener("abort", fail, { once: true });
    process.channel?.unref();
    try {
      process.send(request, (error) => {
        if (error) fail();
      });
    } catch {
      fail();
    }
  });
}
