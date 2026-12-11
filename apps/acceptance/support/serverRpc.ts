import WebSocket from "ws";
import {
  WS_CLIENT_REQUIRED_CAPABILITIES,
  WS_COMPATIBILITY_QUERY,
  WS_NEGOTIATE_QUERY,
  WS_PROTOCOL_EPOCH,
  WS_PROTOCOL_MAX_REVISION,
  WS_PROTOCOL_MIN_REVISION,
} from "@synara/contracts";

interface RpcConnection {
  readonly request: <T = unknown>(tag: string, payload?: unknown, timeoutMs?: number) => Promise<T>;
  readonly close: () => void;
}

export async function connectWorkspaceRpc(bridgeWsUrl: string): Promise<RpcConnection> {
  const bridgeUrl = new URL(bridgeWsUrl);
  const token = bridgeUrl.searchParams.get("token") ?? "";
  const httpOrigin = `${bridgeUrl.protocol === "wss:" ? "https" : "http"}://${bridgeUrl.host}`;
  const negotiateUrl = new URL("/ws/negotiate", httpOrigin);
  negotiateUrl.search = new URLSearchParams({
    [WS_NEGOTIATE_QUERY.clientBuild]: "synara-acceptance",
    [WS_NEGOTIATE_QUERY.protocolEpoch]: String(WS_PROTOCOL_EPOCH),
    [WS_NEGOTIATE_QUERY.minRevision]: String(WS_PROTOCOL_MIN_REVISION),
    [WS_NEGOTIATE_QUERY.maxRevision]: String(WS_PROTOCOL_MAX_REVISION),
  }).toString();
  for (const capability of WS_CLIENT_REQUIRED_CAPABILITIES) {
    negotiateUrl.searchParams.append(WS_NEGOTIATE_QUERY.requiredCapability, capability);
  }
  const response = await fetch(negotiateUrl, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`workspace RPC negotiation failed with HTTP ${response.status}`);
  }
  const negotiated = (await response.json()) as {
    readonly protocolEpoch: number;
    readonly negotiatedRevision: number;
    readonly serverInstanceId: string;
  };

  const socketUrl = new URL("/ws", httpOrigin);
  socketUrl.protocol = bridgeUrl.protocol === "wss:" ? "wss:" : "ws:";
  socketUrl.search = new URLSearchParams({
    [WS_COMPATIBILITY_QUERY.clientBuild]: "synara-acceptance",
    [WS_COMPATIBILITY_QUERY.protocolEpoch]: String(negotiated.protocolEpoch),
    [WS_COMPATIBILITY_QUERY.protocolRevision]: String(negotiated.negotiatedRevision),
    [WS_COMPATIBILITY_QUERY.serverInstanceId]: negotiated.serverInstanceId,
  }).toString();
  if (token) socketUrl.searchParams.set("token", token);
  const socket = new WebSocket(socketUrl, {
    handshakeTimeout: 10_000,
    perMessageDeflate: false,
  });
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  socket.on("message", (data) => {
    const frame = JSON.parse(data.toString()) as Record<string, unknown>;
    if (frame._tag === "Ping") {
      socket.send(JSON.stringify({ _tag: "Pong" }));
      return;
    }
    if (frame._tag !== "Exit") return;
    const request = pending.get(String(frame.requestId));
    pending.delete(String(frame.requestId));
    const exit = frame.exit as { readonly _tag?: string; readonly value?: unknown } | undefined;
    if (exit?._tag === "Success") request?.resolve(exit.value);
    else request?.reject(new Error(`workspace RPC failed: ${JSON.stringify(frame.exit)}`));
  });
  const failPending = () => {
    for (const request of pending.values()) request.reject(new Error("workspace RPC closed"));
    pending.clear();
  };
  socket.on("close", failPending);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });

  let nextId = 0;
  return {
    async request<T = unknown>(tag: string, payload: unknown = {}, timeoutMs = 30_000): Promise<T> {
      const requestId = String(++nextId);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        return await new Promise<T>((resolve, reject) => {
          timeout = setTimeout(() => reject(new Error(`${tag} timed out`)), timeoutMs);
          pending.set(requestId, { resolve: (value) => resolve(value as T), reject });
          socket.send(
            JSON.stringify({ _tag: "Request", id: requestId, tag, payload, headers: [] }),
            (error) => {
              if (error) reject(error);
            },
          );
        });
      } finally {
        if (timeout) clearTimeout(timeout);
        pending.delete(requestId);
      }
    },
    close: () => {
      socket.terminate();
      failPending();
    },
  };
}
