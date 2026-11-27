import type { HostConnectionState } from "@synara/contracts";
import { jitterMs } from "../backoff";
import { classifyConnectionFailure } from "./failure";
import {
  hostConnectionRetryDelayMs,
  isHostConnectionAttentionState,
} from "./hostConnectionLifecycle";
import type { HostConnectionsPort } from "./port";
import type { HostConnectionRegistry } from "./registry";

export { attentionRetryDelayMs, backgroundRetryDelayMs } from "./hostConnectionLifecycle";

/** Restores persisted intent and retries failures without a renderer.
 * Idle verified relationships need no open RPC stream. At most two background
 * dials compete with interactive attachments. An explicit Connect retries immediately. */
export function superviseHostConnections(
  port: HostConnectionsPort,
  registry: HostConnectionRegistry,
): () => void {
  const pending = new Set<string>();
  const failures = new Map<
    string,
    { count: number; retryAt: number; state: HostConnectionState }
  >();
  const recordFailure = (hostId: string, state: HostConnectionState, error?: unknown) => {
    const previous = failures.get(hostId);
    // Each failure state keeps its own backoff, so a woken host is not held at the slow cadence.
    const count = previous?.state === state ? previous.count + 1 : 1;
    const delay = jitterMs(
      hostConnectionRetryDelayMs({
        intent: "background",
        failures: count,
        state,
        error,
      }),
    );
    failures.set(hostId, { count, retryAt: Date.now() + delay, state });
    // One line per state change keeps the local log useful without repeating every retry.
    if (previous?.state !== state)
      console.warn(
        `[synara] Remote computer ${hostId} is ${state}; retrying in the background in ${Math.round(delay / 1000)}s.`,
      );
  };
  // A successful explicit probe can return to idle and fail again between ticks.
  const stopObserving = registry.onChange(() => {
    for (const id of failures.keys()) {
      const { state } = registry.status(id);
      if (state === "connected" || state === "idle") failures.delete(id);
    }
  });
  let stopped = false;
  let reading = false;
  const reconcile = async () => {
    if (stopped || reading) return;
    reading = true;
    try {
      const { desiredHosts = [] } = await port.list();
      if (stopped) return;
      const desiredIds = new Set(desiredHosts.map((host) => host.hostId));
      for (const id of failures.keys()) if (!desiredIds.has(id)) failures.delete(id);
      for (const host of desiredHosts.slice(0, 32)) {
        if (pending.size >= 2) break;
        if (pending.has(host.hostId) || (failures.get(host.hostId)?.retryAt ?? 0) > Date.now())
          continue;
        const status = registry.status(host.hostId);
        if (registry.hasConnector(host.hostId)) {
          if (isHostConnectionAttentionState(status.state)) {
            // A live renderer or tool reached this state; wait one slow interval before
            // replacing the relationship so an owner action is not raced.
            if (!failures.has(host.hostId)) {
              recordFailure(host.hostId, status.state);
              continue;
            }
          } else if (
            status.state !== "reconnecting" ||
            (status.nextRetryAt && Date.parse(status.nextRetryAt) > Date.now())
          )
            continue;
        }
        pending.add(host.hostId);
        void port
          .connect({ hostId: host.hostId })
          .then(
            () => {
              failures.delete(host.hostId);
              if (stopped) registry.remove(host.hostId);
            },
            (error) => {
              if (!stopped) recordFailure(host.hostId, classifyConnectionFailure(error), error);
            },
          )
          .finally(() => pending.delete(host.hostId));
      }
    } catch {
      /* Local account/trust storage may be temporarily unavailable. */
    } finally {
      reading = false;
    }
  };
  const timer = setInterval(() => void reconcile(), 1_000);
  timer.unref();
  void reconcile();
  return () => {
    stopped = true;
    clearInterval(timer);
    stopObserving();
    registry.closeAll();
  };
}
