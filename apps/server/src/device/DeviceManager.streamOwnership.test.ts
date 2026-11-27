/**
 * The stability fixes from #1905 that live in the manager: a viewerless
 * attach must not take over another thread's stream, a helper that dies under
 * a live stream is replaced, and Synara keeps track of the simulators it
 * booted through failed listings and concurrent boots.
 */
import { describe, expect, it } from "vitest";

import { DeviceBackendError } from "./DeviceBackend.ts";
import { DeviceManager } from "./DeviceManager.ts";
import { FakeDeviceBackend } from "./FakeDeviceBackend.ts";

const THREAD_A = "thread-a";
const THREAD_B = "thread-b";
const DEVICE_A = "FAKE-0001";
const DEVICE_B = "FAKE-0002";

const viewer = () => ({ send: () => undefined, bufferedAmount: () => 0, isOpen: () => true });

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function until(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeManager(backend = new FakeDeviceBackend()) {
  const manager = new DeviceManager({ backend, attachDeadlineMs: 0, attachRetryMs: 1 });
  return { backend, manager };
}

describe("a viewerless attach", () => {
  it("leaves another thread's watched stream alone until its own device gets a viewer", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    backend.bootExternally(DEVICE_B);
    await manager.attach(THREAD_A, DEVICE_A);
    manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => backend.hasStream(DEVICE_A), "device A streaming");

    // An agent on another thread drives device B with no pane open.
    await manager.attach(THREAD_B, DEVICE_B);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(backend.hasStream(DEVICE_A)).toBe(true);
    expect(backend.hasStream(DEVICE_B)).toBe(false);
    expect((await manager.getThreadState(THREAD_B)).attachPhase).toBeNull();

    // Opening a pane on device B is a viewer asking for it: now it switches.
    manager.subscribeFrames(DEVICE_B, viewer());
    await until(() => backend.hasStream(DEVICE_B), "device B streaming");
  });

  it("retries a deferred attach when the viewer arrives before the display", async () => {
    const backend = new FakeDeviceBackend();
    const manager = new DeviceManager({ backend, attachDeadlineMs: 200, attachRetryMs: 1 });
    backend.bootExternally(DEVICE_B);
    await manager.attach(THREAD_B, DEVICE_B, "agent");
    await until(() => manager.deviceAttachmentState(THREAD_B) === "deferred", "deferred attach");

    // The pane opens while the simulator still has no display to publish, so
    // the first woken attempt is a transient failure. It must enter a wait
    // phase from `connecting`; from `deferred` the table rejects that edge and
    // the retry died inside the error handler, leaving the pane blank.
    backend.failNextStream("display has no framebuffer surface yet");
    manager.subscribeFrames(DEVICE_B, viewer());

    await until(() => backend.hasStream(DEVICE_B), "the retried stream");
    expect(manager.deviceAttachmentState(THREAD_B)).toBe("live");
    expect(manager.deviceStreamState).toBe("active");
    expect((await manager.getThreadState(THREAD_B)).attachPhase).toBeNull();
    await manager.dispose();
  });

  it("does not take a watched device's stream when the waking viewer closes", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    backend.bootExternally(DEVICE_B);

    // Device B has a pane open and owns the single native stream.
    await manager.attach(THREAD_B, DEVICE_B);
    const unwatchB = manager.subscribeFrames(DEVICE_B, viewer());
    await until(() => backend.hasStream(DEVICE_B), "device B streaming");

    // A user attach for A defers, because starting it would cut B off.
    await manager.attach(THREAD_A, DEVICE_A);
    await until(() => manager.deviceAttachmentState(THREAD_A) === "deferred", "deferred A");

    // Park the publish that marks the woken attempt as connecting, then close
    // the pane that woke it while that publication is still in flight.
    const gate = deferred();
    const listDevices = backend.listDevices.bind(backend);
    let armed = true;
    backend.listDevices = async (options) => {
      if (armed) {
        armed = false;
        await gate.promise;
      }
      return listDevices(options);
    };
    const unwatchA = manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => manager.deviceAttachmentState(THREAD_A) === "connecting", "woken A");
    unwatchA();
    gate.resolve();

    await new Promise((resolve) => setTimeout(resolve, 50));
    // A user attach used to slip past the agent-only subscriber check and take
    // the stream from the device the remaining viewer is watching.
    expect(backend.hasStream(DEVICE_B)).toBe(true);
    expect(backend.hasStream(DEVICE_A)).toBe(false);
    expect(manager.deviceStreamState).toBe("active");
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("deferred");
    unwatchB();
    await manager.dispose();
  });
});

describe("repeat detach", () => {
  it("returns the detached snapshot for a second close and an archive", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    await manager.attach(THREAD_A, DEVICE_A);
    manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => backend.hasStream(DEVICE_A), "device A streaming");

    await expect(manager.detach(THREAD_A)).resolves.toMatchObject({
      attachedDeviceUdid: null,
    });
    // A second close of the same thread is the same detached state, not an
    // illegal detached -> detached edge.
    await expect(manager.detach(THREAD_A)).resolves.toMatchObject({
      attachedDeviceUdid: null,
    });
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("detached");

    // Archiving a thread that is already detached takes the same path.
    await expect(manager.handleThreadRemoved(THREAD_A)).resolves.toBeUndefined();
  });
});

describe("concurrent stream demand", () => {
  it("treats a repeat demand for the same device as one start", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    const stream = manager as unknown as { startStream(udid: string): Promise<boolean> };
    const [first, second] = await Promise.all([
      stream.startStream(DEVICE_A),
      stream.startStream(DEVICE_A),
    ]);
    expect([first, second]).toEqual([true, true]);
    expect(manager.deviceStreamState).toBe("active");
    expect(backend.callsOfKind("attachStream")).toHaveLength(1);
  });

  it("keeps a different device's demand when the discarded attach for the first one finishes", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    backend.bootExternally(DEVICE_B);
    const gate = deferred();
    const attach = backend.attachStream.bind(backend);
    backend.attachStream = async (udid, onFrame) => {
      // A is mid-attach while B is demanded, which is the order that used to
      // write idle over B's demand.
      if (udid === DEVICE_A) await gate.promise;
      return attach(udid, onFrame);
    };

    await manager.attach(THREAD_A, DEVICE_A);
    await until(() => manager.deviceStreamState === "attaching", "device A attaching");
    await manager.attach(THREAD_B, DEVICE_B);
    await manager.detach(THREAD_A);
    gate.resolve();

    await until(() => backend.hasStream(DEVICE_B), "device B streaming");
    await until(() => manager.deviceStreamState === "active", "the winning stream");
    expect(backend.hasStream(DEVICE_A)).toBe(false);
    expect(manager.deviceAttachmentState(THREAD_B)).toBe("live");
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("detached");
    await manager.dispose();
  });

  it("does not let a superseded deferred attach replace the new device's stream", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    backend.bootExternally(DEVICE_B);
    await manager.attach(THREAD_A, DEVICE_A, "agent");
    await until(() => manager.deviceAttachmentState(THREAD_A) === "deferred", "deferred attach");

    // Park the publish that marks the woken retry as connecting, so the same
    // thread can switch to another device while that attempt is inside it.
    const gate = deferred();
    const listDevices = backend.listDevices.bind(backend);
    let armed = true;
    backend.listDevices = async (options) => {
      if (armed) {
        armed = false;
        await gate.promise;
      }
      return listDevices(options);
    };
    manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => manager.deviceAttachmentState(THREAD_A) === "connecting", "the woken attach");

    await manager.attach(THREAD_A, DEVICE_B);
    await until(() => backend.hasStream(DEVICE_B), "device B streaming");

    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The stale attempt must not write the shared demand back to A: doing so
    // switches the native stream away from the pane the user is now watching.
    expect(backend.hasStream(DEVICE_B)).toBe(true);
    expect(backend.hasStream(DEVICE_A)).toBe(false);
    expect(manager.deviceStreamState).toBe("active");
    await manager.dispose();
  });

  it.each(["first", "second"] as const)(
    "keeps the winning demand when the %s attach detaches",
    async (loser) => {
      const { backend, manager } = makeManager();
      backend.bootExternally(DEVICE_A);
      const gate = deferred();
      const attach = backend.attachStream.bind(backend);
      backend.attachStream = async (udid, onFrame) => {
        await gate.promise;
        return attach(udid, onFrame);
      };
      await Promise.all([manager.attach(THREAD_A, DEVICE_A), manager.attach(THREAD_B, DEVICE_A)]);
      await until(() => manager.deviceStreamState === "attaching", "the held stream attach");
      await manager.detach(loser === "first" ? THREAD_A : THREAD_B);
      gate.resolve();
      await until(() => manager.deviceStreamState === "active", "the surviving stream");
      const survivor = loser === "first" ? THREAD_B : THREAD_A;
      expect(manager.deviceAttachmentState(survivor)).toBe("live");
      expect(backend.hasStream(DEVICE_A)).toBe(true);
    },
  );
});

describe("explicit lifecycle state", () => {
  it("moves a watched attach to live and back to detached", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("detached");
    expect(manager.deviceStreamState).toBe("idle");

    await manager.attach(THREAD_A, DEVICE_A);
    manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => backend.hasStream(DEVICE_A), "device A streaming");
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("live");
    expect(manager.deviceStreamState).toBe("active");

    await manager.detach(THREAD_A);
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("detached");
  });

  it("does not restart an agent attachment's capture when its viewer closes during the reopen", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    await manager.attach(THREAD_A, DEVICE_A, "agent");
    await until(() => manager.deviceAttachmentState(THREAD_A) === "deferred", "deferred attach");
    const unwatch = manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => backend.hasStream(DEVICE_A), "the first stream");
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("live");

    // Closing the last viewer stops capture but keeps the attachment live.
    unwatch();
    await until(() => !backend.hasStream(DEVICE_A), "capture stopped");
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("live");

    // Reopening wakes the attach; closing again while connecting is being
    // published used to resume capture for nobody, because no other stream was
    // active for the ownership check to protect.
    const gate = deferred();
    const listDevices = backend.listDevices.bind(backend);
    let armed = true;
    backend.listDevices = async (options) => {
      if (armed) {
        armed = false;
        await gate.promise;
      }
      return listDevices(options);
    };
    const reopen = manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => manager.deviceAttachmentState(THREAD_A) === "connecting", "the reopen");
    reopen();
    gate.resolve();

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(backend.hasStream(DEVICE_A)).toBe(false);
    expect(manager.deviceStreamState).toBe("idle");
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("live");
    await manager.dispose();
  });

  it("restarts a live attachment's capture through a wait phase after a transient failure", async () => {
    const backend = new FakeDeviceBackend();
    const manager = new DeviceManager({ backend, attachDeadlineMs: 200, attachRetryMs: 1 });
    backend.bootExternally(DEVICE_A);
    await manager.attach(THREAD_A, DEVICE_A);
    const unwatch = manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => backend.hasStream(DEVICE_A), "the first stream");
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("live");

    // Closing the last viewer stops capture but keeps the attachment live.
    unwatch();
    await until(() => !backend.hasStream(DEVICE_A), "capture stopped");
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("live");

    // Reopening while the framebuffer is briefly unavailable used to attempt
    // live -> waiting-for-display, which is not an edge, so the retry died
    // inside the error handler and the pane stayed blank.
    backend.failNextStream("display has no framebuffer surface yet");
    manager.subscribeFrames(DEVICE_A, viewer());

    await until(() => backend.hasStream(DEVICE_A), "the restarted stream");
    expect(manager.deviceAttachmentState(THREAD_A)).toBe("live");
    expect(manager.deviceStreamState).toBe("active");
    expect((await manager.getThreadState(THREAD_A)).attachPhase).toBeNull();
    await manager.dispose();
  });

  it("defers an agent-only attach without owning the stream", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_B);
    await manager.attach(THREAD_B, DEVICE_B, "agent");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(manager.deviceAttachmentState(THREAD_B)).toBe("deferred");
    expect(manager.deviceStreamState).toBe("idle");
    expect(backend.hasStream(DEVICE_B)).toBe(false);
  });

  it("records a failed attach as failed with the error kept", async () => {
    const backend = new FakeDeviceBackend();
    const manager = new DeviceManager({ backend, attachDeadlineMs: 0, attachRetryMs: 1 });
    backend.bootExternally(DEVICE_A);
    backend.failEveryStream("device helper build failed");
    await manager.attach(THREAD_A, DEVICE_A);
    manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => manager.deviceAttachmentState(THREAD_A) === "failed", "failed attach");
    expect((await manager.getThreadState(THREAD_A)).lastError).toMatch(/helper build failed/);
    expect((await manager.getThreadState(THREAD_A)).attachPhase).toBeNull();
    expect(manager.deviceStreamState).toBe("idle");
  });
});

describe("a helper that dies mid-stream", () => {
  it("brings the stream back for the viewers still watching", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    await manager.attach(THREAD_A, DEVICE_A);
    manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => backend.hasStream(DEVICE_A), "first stream");
    const attachesBefore = backend.callsOfKind("attachStream").length;

    backend.interruptStream(DEVICE_A);

    await until(
      () =>
        backend.hasStream(DEVICE_A) && backend.callsOfKind("attachStream").length > attachesBefore,
      "the replacement stream",
    );
  });

  it("tells the watching thread when the stream cannot come back", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    await manager.attach(THREAD_A, DEVICE_A);
    manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => backend.hasStream(DEVICE_A), "first stream");

    backend.failEveryStream("device helper build failed");
    backend.interruptStream(DEVICE_A, "device helper exited (code=null, signal=SIGSEGV)");

    let lastError: string | null = null;
    await until(() => {
      void manager.getThreadState(THREAD_A).then((state) => {
        lastError = state.lastError;
      });
      return lastError !== null;
    }, "an error on the thread");
    expect(lastError).toMatch(
      /helper stopped \(device helper exited.*SIGSEGV\).*could not be restarted/,
    );
  });

  it("keeps the ledger with the new device when recovery discards the old one", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    backend.bootExternally(DEVICE_B);
    await manager.attach(THREAD_A, DEVICE_A);
    const unsubscribe = manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => backend.hasStream(DEVICE_A), "device A streaming");
    expect(manager.deviceStreamState).toBe("active");

    const stream = manager as unknown as { startStream(udid: string): Promise<boolean> };
    // The helper dies and recovery is queued for later, then another device is
    // demanded before it runs. Recovery discards A and used to write idle even
    // though B was waiting, so B's attach could never move the ledger again.
    // Let the startup queues settle first, so recovery is the next promise the
    // stream chain runs rather than a reconcile that has already switched.
    await new Promise((resolve) => setTimeout(resolve, 20));
    backend.interruptStream(DEVICE_A);
    void stream.startStream(DEVICE_B);

    await until(() => backend.hasStream(DEVICE_B), "device B streaming");
    await until(() => manager.deviceStreamState === "active", "the ledger following device B");
    expect(backend.hasStream(DEVICE_A)).toBe(false);
    unsubscribe();
    await manager.dispose();
  });

  it("does nothing when nobody needs the stream any more", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    await manager.attach(THREAD_A, DEVICE_A);
    const unsubscribe = manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => backend.hasStream(DEVICE_A), "first stream");
    await manager.detach(THREAD_A);
    unsubscribe();
    const attachesBefore = backend.callsOfKind("attachStream").length;

    backend.interruptStream(DEVICE_A);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(backend.callsOfKind("attachStream")).toHaveLength(attachesBefore);
  });
});

describe("boot ownership", () => {
  it("survives a listing that fails", async () => {
    const { backend, manager } = makeManager();
    await manager.boot(DEVICE_A);
    const listDevices = backend.listDevices.bind(backend);
    backend.listDevices = async () => {
      throw new DeviceBackendError("simctl list failed");
    };

    await manager.synaraBootedDevices();
    backend.listDevices = listDevices;

    // Still Synara's: quitting shuts it down.
    await manager.dispose();
    expect(backend.callsOfKind("shutdown").map((call) => call.udid)).toContain(DEVICE_A);
  });

  it("keeps both of two boots that run at the same time", async () => {
    const { backend, manager } = makeManager();
    const boot = backend.boot.bind(backend);
    const bootA = Promise.withResolvers<void>();
    backend.boot = async (udid) => {
      // Device A stays mid-boot (still listed as shut down) while B boots and
      // reconciles against a listing that does not show A running yet.
      if (udid === DEVICE_A) await bootA.promise;
      return await boot(udid);
    };

    const bootingA = manager.boot(DEVICE_A);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await manager.boot(DEVICE_B);
    bootA.resolve();
    await bootingA;

    const owned = (await manager.synaraBootedDevices()).map((device) => device.udid);
    expect(owned.toSorted()).toEqual([DEVICE_A, DEVICE_B]);
  });
});

describe("helper recovery with a hidden attached pane", () => {
  it("does not undo the last viewer's stop while its chat stays attached", async () => {
    const { backend, manager } = makeManager();
    backend.bootExternally(DEVICE_A);
    await manager.attach(THREAD_A, DEVICE_A);
    const unsubscribe = manager.subscribeFrames(DEVICE_A, viewer());
    await until(() => backend.hasStream(DEVICE_A), "first stream");
    const before = backend.callsOfKind("attachStream").length;
    backend.interruptStream(DEVICE_A);
    unsubscribe();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(backend.callsOfKind("attachStream")).toHaveLength(before);
    expect(backend.hasStream(DEVICE_A)).toBe(false);
    await manager.dispose();
  });
});
