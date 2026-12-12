// Run with bun scripts/computer-use-fixtures/space-gateway-eval.mjs.
// Real code-mode transport and Cua adapter. Every host request terminates in memory.
import assert from "node:assert/strict";
import { CUA_NATIVE_REVISION } from "../../packages/shared/src/cuaDriverProtocol.ts";
import { Effect, Option } from "effect";
import { makeAgentGatewayMcpTransport } from "../../apps/server/src/agentGateway/mcpTransport.ts";
import { makeAgentGatewayComputerTools } from "../../apps/server/src/agentGateway/computerTools.ts";
import { ComputerApprovalGate } from "../../apps/server/src/computer/ComputerApprovalGate.ts";
import { ComputerManager } from "../../apps/server/src/computer/ComputerManager.ts";
import { CuaComputerBackend } from "../../apps/server/src/computer/CuaComputerBackend.ts";

function row(window_id, space, display, current) {
  return {
    pid: 41,
    window_id,
    title: "Agenda",
    app_name: "Notes",
    bundle_id: "test.Notes",
    bounds: { x: display === 501 ? 120 : -1200, y: 85, width: 900, height: 590 },
    is_on_screen: space === current,
    on_current_space: space === current,
    current_space_id: current,
    space_ids: [space],
    display_ids: [display],
    keyboard_focused: window_id === 11,
    z_index: 100 - window_id,
  };
}

function desktop() {
  const target = row(22, 2, 902, 3);
  const windows = [
    row(11, 1, 501, 1),
    target,
    row(23, 2, 902, 3),
    row(33, 3, 902, 3),
    row(44, 4, 902, 3),
  ];
  const spaces = [1, 2, 3, 4].map((space_id) => ({
    space_id,
    space_uuid: "uuid-" + space_id,
    display_id: space_id === 1 ? "display-primary" : "display-secondary",
    kind: space_id === 4 ? "fullscreen" : "desktop",
    current: space_id === 1 || space_id === 3,
  }));
  const writes = [];
  const unexpected = [];
  async function request(_endpoint, { name, method, args = {}, deliveryMode }) {
    const header = {
      ok: true,
      desktopEpoch: 0,
      hostPlatform: "darwin",
      driverNativeRevision: CUA_NATIVE_REVISION,
    };
    if (method === "probe" || method === "stop") return header;
    host.requests.push({ name, shot: !!args.include_screenshot });
    const window = windows.find((w) => w.window_id === args.window_id && w.pid === args.pid);
    const reply = (structuredContent) => ({
      ...header,
      result: { structuredContent: structuredClone(structuredContent) },
    });
    switch (name) {
      case "check_permissions":
        return reply({
          accessibility: true,
          screen_recording: true,
          source: { host_bundle_id: "test.gateway" },
        });
      case "get_screen_size":
        return reply({ width: 1440, height: 900, scale_factor: 2 });
      case "list_apps":
        return reply({ apps: [{ pid: 41, bundle_id: "test.Notes", name: "Notes" }] });
      case "list_windows":
        return reply({ windows });
      case "list_spaces":
        if (!host.managed)
          return reply({
            effect: "refused",
            code: "unknown_tool",
            message: "Unknown tool: list_spaces",
          });
        return reply({ source: "macos-managed-spaces", complete: true, spaces });
      case "get_window_state": {
        if (!window)
          return reply({ effect: "refused", code: "stale_target", message: "Window disappeared." });
        const packet = reply({
          screenshot_frame_valid: true,
          screenshot_frame_freshness: "captured_current_space",
          pid: window.pid,
          window_id: window.window_id,
          window_title: window.title,
          window_bounds: window.bounds,
          window_is_on_screen: window.is_on_screen,
          window_on_current_space: window.on_current_space,
          window_space_ids: window.space_ids,
          window_display_ids: window.display_ids,
          window_current_space_id: window.current_space_id,
          elements_complete: true,
          elements: [
            {
              element_token: "field-" + window.window_id,
              role: "AXTextField",
              label: "Subject",
              value: window.value ?? "",
              frame: { ...window.bounds, height: 40 },
            },
            {
              element_token: "button-" + window.window_id,
              role: "AXButton",
              label: "Edit",
              actions: ["AXPress"],
              frame: { ...window.bounds, y: 160, height: 60 },
            },
          ],
        });
        if (args.include_screenshot) {
          // Only the PNG dimensions are used to map synthetic coordinates.
          const png = Buffer.alloc(24);
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
          png.write("IHDR", 12);
          png.writeUInt32BE(window.bounds.width, 16);
          png.writeUInt32BE(window.bounds.height, 20);
          packet.result.content = [
            { type: "image", mimeType: "image/png", data: png.toString("base64") },
          ];
        }
        return packet;
      }
      case "check_input_ready":
        return reply({ ready: !!window, pid: window?.pid, window_id: window?.window_id });
      case "wait_for_settle":
        return reply({ settled: true });
      case "set_window_frame": {
        writes.push([name, args.pid, args.window_id, args.x, args.y, args.width, args.height]);
        if (!window) throw new Error("window gone");
        window.bounds = { x: args.x, y: args.y, width: args.width, height: args.height };
        return reply({
          route: "window_frame",
          delivery: { mode: "background" },
          effect: "confirmed",
          evidence: [{ kind: "value_readback" }],
        });
      }
      case "clipboard_write":
        writes.push([name, !!args.preserve]);
        return reply(
          args.preserve ? { restore_token: args.preserve_token } : { clipboard_restored: true },
        );
      case "hotkey":
      case "drag":
      case "press_key":
      case "click":
        writes.push([name, args, deliveryMode]);
        if (name === "click") host.afterClick?.();
        return reply({
          route: "synthetic_events",
          delivery: { mode: "background" },
          effect: "unverifiable",
        });
      case "type_text":
        writes.push([
          args.pid,
          args.window_id,
          args.element_token,
          deliveryMode,
          args.semantic_only,
          args.text,
        ]);
        if (!window) throw new Error("write to absent window");
        window.value = args.text;
        host.afterWrite?.(window);
        return reply({
          route: "accessibility",
          delivery: { mode: "background" },
          effect: "confirmed",
          evidence: [{ kind: "value_readback" }],
        });
      default:
        unexpected.push(name);
        throw new Error("Unexpected driver request " + name);
    }
  }
  const manager = new ComputerManager({
    backend: new CuaComputerBackend({
      endpoint: "/in-memory-only",
      request,
      semanticTextLaneGapMs: 0,
    }),
    actionSettleMs: 0,
  });
  const gate = new ComputerApprovalGate();
  let approvals = 0;
  const tools = makeAgentGatewayComputerTools({
    manager,
    resolveSpaceDesignation: async () => [2, 4],
    authorizeAction: async (_name, _args, context, signal) => {
      const threadId = context.callerThreadId;
      const granted = await gate.requestTask({
        threadId,
        turnId: context.callerTurnId,
        signal,
        publish: async (id, decision) => {
          if (decision === undefined) {
            await host.beforeApproval?.();
            assert(gate.respond(threadId, id, "accept"));
          }
        },
      });
      if (granted) {
        approvals++;
        await host.afterApproval?.(threadId);
      }
      return granted;
    },
  });
  function agent(id) {
    const session = {
      threadId: id,
      provider: "pi",
      sessionKey: "fixture-" + id,
      capabilities: new Set(["computer:control", "thread:write"]),
    };
    const shell = {
      modelSelection: { provider: "pi" },
      latestTurn: { state: "running", turnId: "turn-" + id },
    };
    const handle = makeAgentGatewayMcpTransport({
      agentCodeMode: true,
      instructions: "",
      tools,
      credentials: {
        verifySession: () => session,
        verifyWriteAuthority: () => true,
        bindWriteAuthority: (_, turnId) => ({ turnId }),
        registerInFlightRequest: () => () => {},
      },
      snapshotQuery: { getThreadShellById: () => Effect.succeed(Option.some(shell)) },
      requireThreadShell: () => Effect.succeed(shell),
    });
    return async (code) => {
      const response = await Effect.runPromise(
        handle({
          authorizationHeader: "Bearer fixture-" + id,
          body: {
            id: crypto.randomUUID(),
            method: "tools/call",
            jsonrpc: "2.0",
            params: { name: "synara_run_code", arguments: { code } },
          },
        }),
      );
      const out = JSON.parse(response.body.result.content[0].text);
      assert.equal(typeof out.value?.ok, "boolean", JSON.stringify(out));
      return out.value;
    };
  }
  const host = {
    manager,
    gate,
    requests: [],
    managed: true,
    a: agent("alpha"),
    b: agent("beta"),
    target,
    spaces,
    windows,
    writes,
    afterApproval: null,
    async close() {
      await manager.dispose();
      assert.deepEqual(unexpected, []);
    },
    get approvals() {
      return approvals;
    },
  };
  return host;
}

const id = (n) => "cua:41:" + n;
const action = (tool, args) =>
  "return await tools.call(" + JSON.stringify(tool) + "," + JSON.stringify(args) + ")";
const space = (operation, window_id, space_id) =>
  action("computer_spaces", { operation, window_id, space_id });
const write = (n) =>
  action("computer_type_text", { window_id: id(n), label: "Subject", text: "draft " + n });
const reserve = space("reserve", id(22), 2);
const receipt = (n) => [41, n, "field-" + n, "background", true, "draft " + n];
function success(result) {
  assert(result.ok, JSON.stringify(result));
  return result.value;
}
function refused(result, code) {
  const error = result.value?.error;
  assert(!result.ok && (error?.code || typeof error === "string"), JSON.stringify(result));
  if (code) assert.equal(error.code ?? error, code);
}
let total = 0;
let passed = 0;
async function scenario(label, run) {
  total++;
  const host = desktop();
  try {
    await run(host);
    passed++;
  } catch (error) {
    console.error("fail", label, error.message);
    process.exitCode = 1;
  } finally {
    await host.close();
  }
}

await scenario("discover both displays, inactive desktop and fullscreen window", async ({ a }) => {
  const { tools } = success(await a('return tools.find("computer_spaces")'));
  assert(tools.some((t) => t.name === "computer_spaces"));
  const list = success(await a(space("list")));
  assert.equal(list.inventory.spaces.find((s) => s.id === 4)?.kind, "fullscreen");
  assert.deepEqual(
    list.windows.map((w) => [w.id, w.displayIds, w.spaceIds]),
    [
      [id(11), [501], [1]],
      [id(22), [902], [2]],
      [id(23), [902], [2]],
      [id(33), [902], [3]],
      [id(44), [902], [4]],
    ],
  );
  const state = success(await a(action("computer_get_state", { window_id: id(22) })));
  assert.deepEqual(state.windows[0].displayIds, [902]);
  assert.equal(state.windows[0].bounds.x, -1200);
});

await scenario("focus drift, competing agents and explicit selection", async (host) => {
  const { a, b, writes, windows } = host;
  success(await a(reserve));
  let conflict;
  host.afterApproval = async (thread) => {
    if (thread !== "alpha") return;
    windows[0].keyboard_focused = false;
    windows[3].keyboard_focused = true;
    conflict = [await b(reserve), await b(write(22))];
  };
  const first = await a(write(22));
  host.afterApproval = null;
  assert.deepEqual(writes, [receipt(22)]);
  success(first);
  refused(conflict[0], "computer_space_reserved");
  refused(conflict[1], "computer_space_reserved");
  refused(await a(write(23)), "computer_space_window_not_selected");
  success(await a(space("select", id(23))));
  success(await a(write(23)));
  assert.deepEqual(writes, [receipt(22), receipt(23)]);
  assert.equal(windows[0].value, undefined);
  assert.equal(windows[1].value, "draft 22");
  assert.equal(windows[2].value, "draft 23");
  success(await a(space("release")));
  success(await b(reserve));
});

for (const [reason, change] of Object.entries({
  display: (w) => {
    w.display_ids = [501];
  },
  bounds: (w) => {
    w.bounds.x += 45;
  },
  space: (w) => {
    w.space_ids = [4];
  },
  owner: (w) => {
    w.pid = 72;
  },
  closed: (w) => {
    w.window_id = 99;
  },
  moved: (w) => Object.assign(w, row(22, 1, 501, 1)),
  current: (_w, spaces) => {
    spaces[1].current = true;
    spaces[2].current = false;
  },
})) {
  await scenario("refuse " + reason + " change after consent", async (host) => {
    success(await host.a(reserve));
    host.afterApproval = () => change(host.target, host.spaces);
    const result = await host.a(write(22));
    assert.equal(host.approvals, 1);
    assert.deepEqual(host.writes, []);
    refused(result);
  });
}
await scenario("fullscreen by exact ID, no desktop switch", async ({ a, writes }) => {
  refused(await a(space("switch", undefined, 2)), "computer_space_operation_unsupported");
  const fullscreen = await a(space("reserve", id(44), 4));
  if (!fullscreen.ok) refused(fullscreen, "computer_space_identity_unproven");
  success(await a(write(44)));
  assert.deepEqual(writes, [receipt(44)]);
});
await scenario("inactive-space keyboard input", async ({ a, writes }) => {
  success(await a(reserve));
  refused(await a(action("computer_press_key", { window_id: id(22), key: "Tab" })));
  assert.deepEqual(writes, []);
});

await scenario("one program returns to the initial app window", async ({ a, writes }) => {
  const outcome = await a(`
  const listed=await tools.call("computer_spaces",{operation:"list"});
  if(!listed.ok)return listed;
  const original=listed.value.windows.find(w=>w.keyboardFocused);
  const remote=listed.value.windows.find(w=>w.spaceIds.includes(2) && w.id==="cua:41:22");
  const selected=await tools.call("computer_spaces",{operation:"reserve",space_id:2,window_id:remote.id});
  if(!selected.ok)return selected;
  const changed=await tools.call("computer_type_text",{window_id:remote.id,label:"Subject",text:"draft 22"});
  if(!changed.ok)return changed;
  const released=await tools.call("computer_spaces",{operation:"release"});
  if(!released.ok)return released;
  return await tools.call("computer_type_text",{window_id:original.id,label:"Subject",text:"draft 11"});
 `);
  success(outcome);
  assert.deepEqual(writes, [receipt(22), receipt(11)]);
});
await scenario("unavailable Space inventory retains exact targeting", async (host) => {
  host.managed = false;
  for (const window of host.windows) delete window.display_ids;
  refused(await host.a(space("list")), "computer_spaces_unavailable");
  success(await host.a(write(11)));
  assert.deepEqual(host.writes, [receipt(11)]);
});
const matrix = {
  display: (w) => (w.display_ids = [501]),
  lost: (w) => delete w.display_ids,
  bounds: (w) => (w.bounds.x += 100),
  space: (w) => (w.space_ids = [1]),
  activeSpace: (w) => (w.current_space_id = 1),
  otherSpace: (w) => (w.on_current_space = false),
  owner: (w) => (w.pid = 72),
  appName: (w) => (w.app_name = "Different"),
  closed: (w) => (w.window_id = 87),
  moved: (w) => Object.assign(w, row(33, 1, 501, 1)),
  hidden: (w) => (w.is_on_screen = false),
};
for (const [label, change] of Object.entries(matrix))
  await scenario("direct " + label, async (host) => {
    const listed = success(
      await host.a(action("computer_list_windows", { app: "Notes", display_id: 902, space_id: 3 })),
    );
    assert.deepEqual(
      listed.windows.map((w) => w.id),
      [id(33)],
    );
    host.beforeApproval = () => change(host.windows[3]);
    const result = await host.a(write(33));
    assert.equal(host.approvals, 1);
    assert.deepEqual(host.writes, []);
    refused(result, "computer_target_refused");
  });
for (const op of ["key", "ref", "batch"])
  await scenario("direct " + op, async (host) => {
    const state = success(
      await host.a(action("computer_get_state", { window_id: id(33), include_text: true })),
    );
    const ref = state.elements[0].ref;
    host.beforeApproval = () => (host.windows[3].display_ids = [501]);
    const command =
      op === "ref"
        ? action("computer_type_text", { ref, text: "draft 33" })
        : op === "batch"
          ? action("computer_run", {
              steps: [{ type: "type_text", window_id: id(33), label: "Subject", text: "draft 33" }],
            })
          : action("computer_press_key", { window_id: id(33), key: "Tab" });
    const result = await host.a(command);
    assert.equal(host.approvals, 1);
    assert.deepEqual(host.writes, []);
    if (op === "batch") {
      assert.equal(result.value.completed, 0);
      assert.equal(result.value.steps[0].error.code, "computer_target_refused");
    } else refused(result, "computer_target_refused");
  });
await scenario("between two steps", async (host) => {
  success(await host.a(action("computer_list_windows", { app: "Notes" })));
  host.afterWrite = () => (host.windows[3].display_ids = [501]);
  const command = action("computer_run", {
    steps: [11, 33].map((n) => ({
      type: "type_text",
      window_id: id(n),
      label: "Subject",
      text: "draft " + n,
    })),
  });
  const result = await host.a(command);

  assert.deepEqual(host.writes, [receipt(11)]);
  assert.equal(result.value.completed, 1);
  assert.equal(result.value.steps[1].error.code, "computer_target_refused");
});

for (const targeted of [true, false])
  for (const drift of ["none", "display", "moved", "lost", "bounds", "owner", "space"])
    await scenario(
      (targeted ? "explicit window" : "screenshot alone") + " with " + drift,
      async (host) => {
        const state = success(
          await host.a(
            action("computer_get_state", { window_id: id(33), include_screenshot: true }),
          ),
        );
        const shot = state.screenshot;
        assert.deepEqual(shot.region.displayIds, [902]);
        const original = { x: -1200, y: 85, width: 900, height: 590, display_ids: [902] };
        host.beforeApproval = () => {
          const w = host.windows[3];
          switch (drift) {
            case "display":
              w.display_ids = [501];
              break;
            case "lost":
              delete w.display_ids;
              break;
            case "moved":
              Object.assign(w, row(33, 1, 501, 1));
              break;
            case "bounds":
              w.bounds.x += 250;
              break;
            case "space":
              w.space_ids = [2];
              w.current_space_id = 2;
              host.spaces[1].current = true;
              host.spaces[2].current = false;
              break;
            case "owner":
              w.pid = 71;
              break;
          }
        };
        const result = await host.a(
          action("computer_click", {
            ...(targeted ? { window_id: id(33) } : {}),
            screenshot_id: shot.screenshotId,
            x: 60,
            y: 110,
          }),
        );
        assert.equal(host.approvals, 1);
        if (drift === "none") {
          success(result);
          assert.deepEqual(result.value.point, { x: -1140, y: 195 });
          assert.equal(host.writes.length, 1);
          const [name, args, mode] = host.writes[0];
          assert.deepEqual(
            [name, args.pid, args.window_id, args.x, args.y, args.coordinate_space, mode],
            ["click", 41, 33, 60, 110, "window_points", "background"],
          );
          assert.deepEqual(args.expected_window_bounds, original);
        } else {
          assert.equal(host.writes.length, 0);
          assert.equal(result.ok, false);
        }
      },
    );
await scenario("selected inactive ref", async (host) => {
  const { a, b } = host;
  const scoped = action("computer_get_state", { window_id: id(22), include_text: true });
  const initial = success(await a(scoped));
  assert.equal(initial.elements.length, 0);
  success(await a(reserve));
  const after = success(await a(scoped));

  const other = success(await b(scoped));
  assert.equal(other.elements.length, 0);
  const ref = after.elements[0]?.ref;
  assert.equal(typeof ref, "number");
  const result = await a(action("computer_type_text", { ref, text: "draft 22" }));
  success(result);
  assert.deepEqual(host.writes, [receipt(22)]);
});
await scenario("unselected inactive ref", async (host) => {
  const { a } = host;
  success(await a(reserve));
  const { elements } = success(
    await a(action("computer_get_state", { window_id: id(22), include_text: true })),
  );
  const ref = elements[0].ref;
  success(await a(space("select", id(23))));
  const result = await a(action("computer_type_text", { ref, text: "draft 22" }));

  assert.equal(result.ok, false);
  assert.deepEqual(host.writes, []);
});
await scenario("reserve exact fullscreen window", async (host) => {
  const result = success(await host.a(space("reserve", id(44), 4)));
  assert.equal(result.reservation.selectedWindowId, id(44));
  assert.equal(result.reservation.spaceId, 4);
  success(await host.a(write(44)));
  assert.deepEqual(host.writes, [receipt(44)]);
});
await scenario("no matching display never falls back", async (host) => {
  const selected = success(
    await host.a(action("computer_list_windows", { app: "Notes", display_id: 999 })),
  );
  assert.deepEqual(selected.windows, []);
  refused(await host.a(space("reserve", id(11), 1)), "computer_space_not_designated");
  assert.deepEqual(host.writes, []);
});
await scenario("conflicting ref and window", async (host) => {
  const { elements } = success(
    await host.a(action("computer_get_state", { window_id: id(33), include_text: true })),
  );
  const r = await host.a(
    action("computer_type_text", { window_id: id(11), ref: elements[0].ref, text: "draft" }),
  );
  assert.equal(r.ok, false);
  assert.deepEqual(host.writes, []);
});

const capture = (a, n) =>
  a(action("computer_get_state", { window_id: id(n), include_screenshot: true })).then(success);
for (const type of ["click", "drag"])
  for (const batch of [false, true])
    for (const mode of ["unchanged", "space", "implicit", "explicit"]) {
      await scenario(type + " " + (batch ? "batch" : "direct") + " " + mode, async (host) => {
        const a = host.a;
        const orig = await capture(a, 33);
        const shot = orig.screenshot.screenshotId;
        const target = (x, y) => ({
          x,
          y,
          ...(mode === "implicit" ? {} : { screenshot_id: shot }),
        });
        const args =
          type === "click"
            ? target(60, 110)
            : { from: target(60, 110), to: target(160, 210), duration_ms: 100 };
        let changed = false;
        host.beforeApproval = async () => {
          if (mode === "space") {
            host.windows[3].space_ids = [2];
            host.windows[3].current_space_id = 2;
            host.spaces[1].current = true;
            host.spaces[2].current = false;
          }
          if (mode === "implicit" || mode === "explicit") {
            const newer = await capture(a, 11);
            assert.notEqual(newer.screenshot.screenshotId, shot);
            changed = true;
          }
        };
        const tool = batch
          ? action("computer_run", { steps: [{ type, ...args }] })
          : action("computer_" + type, args);
        const result = await a(tool);

        assert.equal(host.approvals, 1);
        if (mode === "implicit" || mode === "explicit") assert(changed);
        if (mode === "space" || mode === "implicit") {
          assert.equal(host.writes.length, 0);
          assert.equal(result.ok, false);
        } else {
          success(result);
          assert.equal(host.writes.length, 1);
          assert.equal(host.writes[0][1].window_id, 33);
          assert.deepEqual(host.writes[0][1].expected_window_bounds.display_ids, [902]);
        }
      });
    }

for (const batch of [false, true])
  for (const key of ["from", "to"])
    for (const mode of ["implicit", "explicit", "conflict"]) {
      await scenario("drag " + key + " " + mode + " " + batch, async (host) => {
        const a = host.a;
        const other = await capture(a, 11);
        const orig = await capture(a, 33);
        const shot = orig.screenshot.screenshotId;
        const args = {
          from: { x: 60, y: 110, screenshot_id: shot },
          to: { x: 160, y: 210, screenshot_id: shot },
          duration_ms: 100,
        };
        if (mode === "implicit") delete args[key].screenshot_id;
        if (mode === "conflict") args[key].screenshot_id = other.screenshot.screenshotId;
        let changed = false;
        host.beforeApproval = async () => {
          if (mode === "implicit") {
            const newer = await capture(a, 11);
            assert.notEqual(newer.screenshot.screenshotId, shot);
            changed = true;
          }
        };
        const result = await a(
          batch
            ? action("computer_run", { steps: [{ type: "drag", ...args }] })
            : action("computer_drag", args),
        );
        const code = result.value?.error?.code ?? result.value?.steps?.[0]?.error?.code;

        if (mode === "explicit") {
          success(result);
          assert.equal(host.writes.length, 1);
          const [name, payload] = host.writes[0];
          assert.deepEqual(
            [
              name,
              payload.window_id,
              payload.from_x,
              payload.from_y,
              payload.to_x,
              payload.to_y,
              payload.expected_window_bounds.display_ids,
            ],
            ["drag", 33, 60, 110, 160, 210, [902]],
          );
        } else {
          assert.equal(result.ok, false);
          assert.equal(host.writes.length, 0);
          if (mode === "implicit") {
            assert(changed);
            assert.equal(code, "computer_target_refused");
          }
        }
      });
    }

for (const batch of [false, true])
  await scenario("window placement with no screenshot " + batch, async (host) => {
    const list = success(await host.a(action("computer_list_windows", { app: "Notes" })));
    assert(list.windows.some((w) => w.id === id(33)));
    const args = { window_id: id(33), x: -1090, y: 144, width: 788, height: 449 };
    assert.equal(
      host.requests.some((r) => r.shot),
      false,
    );
    const result = await host.a(
      batch
        ? action("computer_run", { steps: [{ type: "set_window_frame", ...args }] })
        : action("computer_set_window_frame", args),
    );

    const response = success(result);
    assert.equal(host.approvals, 1);
    assert.deepEqual(host.writes, [["set_window_frame", 41, 33, -1090, 144, 788, 449]]);
    assert.deepEqual(host.windows[3].bounds, { x: -1090, y: 144, width: 788, height: 449 });
    assert.equal((batch ? response.steps[0].result : response).delivery.verified, "confirmed");
  });
for (const route of ["direct", "implicit batch", "explicit batch"])
  for (const name of ["computer_press_key", "computer_type_text", "computer_paste"])
    for (const drift of [true, false]) {
      await scenario(route + " " + name + (drift ? " drift" : " stable"), async (host) => {
        const a = host.a;
        const state = success(
          await a(action("computer_get_state", { window_id: id(33), include_screenshot: true })),
        );
        const aim = await a(
          action("computer_click", {
            window_id: id(33),
            x: 70,
            y: 113,
            screenshot_id: state.screenshot.screenshotId,
          }),
        );
        success(aim);
        assert.equal(host.writes[0][1].window_id, 33);
        assert.equal(host.manager.aimedWindowId, id(33));
        host.gate.revokeTaskGrants();
        host.writes.length = 0;
        host.requests.length = 0;
        let prompted = false;
        host.beforeApproval = () => {
          prompted = true;
          if (drift) {
            host.windows[3].bounds.x += 90;
          }
        };
        const fields = name === "computer_press_key" ? { key: "Tab" } : { text: "example" };
        const result = await a(
          route === "direct"
            ? action(name, fields)
            : action("computer_run", {
                steps: [
                  {
                    type: name.slice("computer_".length),
                    ...(route === "explicit batch" ? { window_id: id(33) } : {}),
                    ...fields,
                  },
                ],
              }),
        );

        assert(prompted);
        assert.equal(host.approvals, 2);
        if (drift) {
          assert.deepEqual(host.writes, []);
          if (route === "direct") refused(result, "computer_target_refused");
          else {
            assert.equal(result.ok, false);
            assert.equal(result.value.steps[0].error.code, "computer_target_refused");
          }
          assert(!host.requests.some((r) => r.name.includes("clipboard")));
        } else {
          success(result);
          if (name === "computer_type_text") assert.equal(host.writes[0][1], 33);
          else if (name === "computer_press_key") assert.equal(host.writes[0][1].window_id, 33);
          else {
            assert.equal(host.writes[1][1].window_id, 33);
            assert.deepEqual(host.writes[2], ["clipboard_write", false]);
          }
        }
      });
    }
for (const source of ["explicit", "frame", "ref"])
  for (const drift of ["none", "approval", "step", "first"]) {
    await scenario(source + " " + drift, async (host) => {
      const a = host.a;
      const state = async (n) =>
        success(
          await a(action("computer_get_state", { window_id: id(n), include_screenshot: true })),
        );
      const first = await state(11);
      success(
        await a(
          action("computer_click", {
            window_id: id(11),
            x: 50,
            y: 97,
            screenshot_id: first.screenshot.screenshotId,
          }),
        ),
      );
      assert.equal(host.manager.aimedWindowId, id(11));
      const second = await state(33);
      host.gate.revokeTaskGrants();
      host.writes.length = 0;
      const step =
        source === "ref"
          ? { type: "click", ref: second.elements.find((e) => e.label === "Edit").ref }
          : {
              type: "click",
              ...(source === "explicit" ? { window_id: id(33) } : {}),
              x: 50,
              y: 97,
              screenshot_id: second.screenshot.screenshotId,
            };
      host.beforeApproval = () => {
        if (drift === "approval") host.windows[3].bounds.x += 84;
      };
      host.afterClick = () => {
        if (drift === "step") host.windows[3].bounds.x += 84;
        if (drift === "first") host.windows[0].bounds.x += 84;
      };
      const result = await a(
        action("computer_run", { steps: [step, { type: "type_text", text: "draft 33" }] }),
      );
      const calls = host.writes.map((r) =>
        r[0] === "click" ? "click " + r[1].window_id : "type " + r[1],
      );

      assert.equal(host.approvals, 2);
      if (drift === "approval" || drift === "step") {
        assert.equal(result.ok, false);
        assert.deepEqual(calls, drift === "step" ? ["click 33"] : []);
        assert.equal(result.value.steps.at(-1).error.code, "computer_target_refused");
      } else {
        success(result);
        assert.deepEqual(calls, ["click 33", "type 33"]);
        assert.equal(host.windows[3].value, "draft 33");
      }
    });
  }
console.log(passed + " of " + total + " gateway scenarios passed");
assert.equal(total, 107);
