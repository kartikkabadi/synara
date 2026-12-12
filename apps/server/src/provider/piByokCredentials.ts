import {
  normalizePiByokBaseUrl,
  piByokProvider,
  type ServerProviderStatus,
  type ServerSetPiByokKeyInput,
} from "@synara/contracts";
import { isPiByokApiKey, resolveProviderInstance } from "@synara/shared/providerInstances";
import { Effect, Layer, PubSub, Semaphore, ServiceMap, Stream } from "effect";

import { desktopByokEnabled, requestDesktopByok } from "../desktopByokBridge";
import { ServerSettingsService } from "../serverSettings";

type KeyStorage = NonNullable<ServerProviderStatus["apiKeyStorage"]>;

export class PiByokCredentials extends ServiceMap.Service<
  PiByokCredentials,
  {
    readonly baseUrl: (instanceId: string) => string | undefined;
    readonly read: (instanceId: string, baseUrl?: string) => Effect.Effect<string, Error>;
    readonly set: (input: ServerSetPiByokKeyInput) => Effect.Effect<void, Error>;
    readonly storage: (instanceId: string) => KeyStorage | undefined;
    readonly changes: Stream.Stream<void>;
  }
>()("synara/provider/PiByokCredentials") {}

const storageError = () => new Error("Could not access protected key storage. Try again.");
const vault = (instanceId: string, operation: Parameters<typeof requestDesktopByok>[1]) =>
  Effect.tryPromise({
    try: (signal) => requestDesktopByok(instanceId, operation, signal),
    catch: storageError,
  });
const removeSaved = (instanceId: string) =>
  Effect.gen(function* () {
    if (!desktopByokEnabled()) return;
    const result = yield* vault(instanceId, { op: "remove" });
    if (result.status !== "ok" && result.status !== "missing")
      return yield* Effect.fail(storageError());
  });

// No key goes through settings, an SDK credential file or a subprocess environment.
export const PiByokCredentialsLive = Layer.effect(
  PiByokCredentials,
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const keys = new Map<
      string,
      { apiKey: string; storage: KeyStorage; baseUrl: string | undefined }
    >();
    const changes = yield* PubSub.unbounded<void>();
    const lock = yield* Semaphore.make(1);
    const notify = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
    yield* Effect.addFinalizer(() => {
      keys.clear();
      return PubSub.shutdown(changes);
    });

    const requireAccount = (instanceId: string) =>
      Effect.gen(function* () {
        const current = yield* settings.getSettings;
        const provider = piByokProvider(instanceId);
        if (
          !provider ||
          !resolveProviderInstance(current, { provider: "pi", instanceId })?.enabled
        ) {
          return yield* Effect.fail(new Error("Synara Built-in account is missing or disabled."));
        }
        return provider;
      });

    const settingsChanges = yield* settings.subscribeChanges;
    const initial = yield* settings.getSettings.pipe(Effect.orDie);
    const accountIds = new Set(Object.keys(initial.providerInstances).filter(piByokProvider));
    // Restore only accounts present at startup. Re-creating a removed id must never
    // claim an old key, including after a delayed IPC reply.
    const restore = new Set(desktopByokEnabled() ? accountIds : []);
    const reconcile = (next: typeof initial) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          for (const instanceId of accountIds) {
            if (Object.hasOwn(next.providerInstances, instanceId)) continue;
            accountIds.delete(instanceId);
            restore.delete(instanceId);
            keys.delete(instanceId);
            yield* removeSaved(instanceId).pipe(
              Effect.catch(() =>
                Effect.logWarning("Could not remove a saved Synara Built-in key."),
              ),
            );
          }
          for (const instanceId of Object.keys(next.providerInstances)) {
            const provider = piByokProvider(instanceId);
            if (!provider) continue;
            accountIds.add(instanceId);
            if (
              !restore.has(instanceId) ||
              !resolveProviderInstance(next, { provider: "pi", instanceId })?.enabled
            )
              continue;
            restore.delete(instanceId);
            const result = yield* vault(instanceId, { op: "read" }).pipe(
              Effect.orElseSucceed(() => undefined),
            );
            if (
              result?.status === "ok" &&
              result.apiKey &&
              (provider === "custom"
                ? result.baseUrl && normalizePiByokBaseUrl(result.baseUrl) === result.baseUrl
                : result.baseUrl === undefined) &&
              isPiByokApiKey(provider, result.apiKey)
            ) {
              keys.set(instanceId, {
                apiKey: result.apiKey,
                baseUrl: result.baseUrl,
                storage: "protected",
              });
              yield* notify;
            } else if (result?.status !== "missing") {
              yield* Effect.logWarning("Could not restore a saved Synara Built-in key.");
            }
          }
        }),
      );
    // Do not hold server startup on an OS key-store prompt.
    yield* Stream.concat(Stream.make(initial), settingsChanges).pipe(
      Stream.runForEach(reconcile),
      Effect.forkScoped,
    );

    return PiByokCredentials.of({
      baseUrl: (instanceId) => keys.get(instanceId)?.baseUrl,
      read: (instanceId, baseUrl) =>
        Effect.gen(function* () {
          yield* requireAccount(instanceId);
          const key = keys.get(instanceId);
          if (!key || key.baseUrl !== baseUrl)
            return yield* Effect.fail(
              new Error("Enter an API key for this Synara Built-in account."),
            );
          return key.apiKey;
        }),
      set: ({ instanceId, apiKey, baseUrl: submitted }) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (!piByokProvider(instanceId))
              return yield* Effect.fail(new Error("Invalid Synara Built-in account."));
            if (apiKey === null) {
              restore.delete(instanceId);
              keys.delete(instanceId);
              yield* notify;
              yield* removeSaved(instanceId);
              return;
            }
            const provider = yield* requireAccount(instanceId);
            const baseUrl = normalizePiByokBaseUrl(submitted?.trim());
            if (provider === "custom" ? !baseUrl : submitted !== undefined)
              return yield* Effect.fail(new Error("Invalid Synara Built-in destination."));
            const key = apiKey.trim();
            if (!isPiByokApiKey(provider, key)) {
              return yield* Effect.fail(new Error("Enter a valid API key for this provider."));
            }
            let storage: KeyStorage = "session";
            if (desktopByokEnabled()) {
              const result = yield* vault(instanceId, { op: "write", apiKey: key, baseUrl });
              if (result.status === "ok") storage = "protected";
              else if (result.status === "unavailable") {
                // A session-only replacement must not silently revert to the previous key on restart.
                yield* removeSaved(instanceId);
              } else return yield* Effect.fail(storageError());
            }
            restore.delete(instanceId);
            keys.set(instanceId, { apiKey: key, baseUrl, storage });
            yield* notify;
          }),
        ),
      storage: (instanceId) => keys.get(instanceId)?.storage,
      changes: Stream.fromPubSub(changes),
    });
  }),
);
