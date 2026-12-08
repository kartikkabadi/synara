import type { ChildProcess } from "node:child_process";
import * as processRuntime from "@synara/shared/processRuntime";
import { afterEach, describe, expect, it, vi } from "vitest";

import { captureProcessTree, createProcessTreeKiller } from "./processTreeController";

const stubRootState = (state: string) =>
  vi
    .spyOn(processRuntime, "spawnProcessSync")
    .mockReturnValue({ status: 0, stdout: state } as never);

describe("asynchronous POSIX process capture", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([1, 2, 3])(
    "retries %i failed scans without treating failure as exit",
    async (failures) => {
      vi.useFakeTimers();
      const scan = vi
        .spyOn(processRuntime, "execProcessFile")
        .mockImplementation((_command, _args, _options, callback) => {
          const failed = scan.mock.calls.length <= failures;
          callback(
            failed ? Object.assign(new Error("spawn ps"), { code: "ENOENT" }) : null,
            "100 1 S Sun Dec 6 12:00:00 2026 root\n101 100 S Sun Dec 6 12:00:00 2026 worker",
            "",
          );
          return {} as ChildProcess;
        });
      const probe = vi.spyOn(processRuntime, "spawnProcessSync");
      const pending = captureProcessTree(100, { platform: "darwin" });
      await vi.runAllTimersAsync();
      const tree = await pending;
      expect(scan).toHaveBeenCalledTimes(Math.min(failures + 1, 3));
      expect(probe).not.toHaveBeenCalled();
      expect(scan.mock.calls.map((call) => call[2].timeout)).toEqual(
        [4_000, 1_000, 1_000].slice(0, scan.mock.calls.length),
      );
      expect(tree).toEqual(
        failures === 3
          ? {
              descendants: [],
              captureComplete: false,
              captureError: "process table scan failed (ENOENT)",
            }
          : {
              descendants: [{ pid: 101, command: "worker", startedAt: "Sun Dec 6 12:00:00 2026" }],
              captureComplete: true,
            },
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a real spawn failure as an incomplete capture",
    async () => {
      vi.stubEnv("PATH", "/nonexistent-synara-process-scan");
      const tree = await captureProcessTree(100, { platform: "darwin" });
      expect(tree).toEqual({
        descendants: [],
        captureComplete: false,
        captureError: expect.stringContaining("ENOENT"),
      });
    },
  );

  it("enforces the scan deadline when ps ignores its callback and discards late output", async () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const scan = vi
      .spyOn(processRuntime, "execProcessFile")
      .mockImplementation((_command, _args, options, callback) => {
        if (scan.mock.calls.length === 1) {
          setTimeout(
            () => callback(null, "101 100 S Sun Dec 6 12:00:00 2026 worker", ""),
            (options.timeout ?? 0) + 500,
          );
        }
        return { kill } as unknown as ChildProcess;
      });
    const pending = captureProcessTree(100, { platform: "darwin" });
    await vi.runAllTimersAsync();
    expect(scan.mock.calls.map((call) => call[2].timeout)).toEqual([4_000, 950]);
    expect(kill).toHaveBeenCalledTimes(2);
    // The late, valid-looking snapshot from the first attempt is not proof.
    await expect(pending).resolves.toEqual({
      descendants: [],
      captureComplete: false,
      captureError: "process table scan failed (timeout)",
    });
  });

  it("floors a fractional retry budget to whole milliseconds", async () => {
    vi.useFakeTimers();
    // deadline, first delay check, then a fractional remaining budget.
    const nowValues = [0, 0, 4_049.5];
    let nowIndex = 0;
    vi.stubGlobal("performance", {
      now: () => nowValues[Math.min(nowIndex++, nowValues.length - 1)],
    });
    const scan = vi
      .spyOn(processRuntime, "execProcessFile")
      .mockImplementation((_command, _args, _options, callback) => {
        if (scan.mock.calls.length === 1) {
          callback(Object.assign(new Error("spawn ps"), { code: "ENOENT" }), "", "");
        } else {
          callback(
            null,
            "100 1 S Sun Dec 6 12:00:00 2026 root\n101 100 S Sun Dec 6 12:00:00 2026 worker",
            "",
          );
        }
        return { kill: vi.fn() } as unknown as ChildProcess;
      });
    const pending = captureProcessTree(100, { platform: "darwin" });
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ captureComplete: true });
    // 5000 - 4049.5 = 950.5 would be rejected by execFile; the retry uses 950.
    expect(scan.mock.calls.map((call) => call[2].timeout)).toEqual([4_000, 950]);
  });

  it.each([60_000, -60_000])(
    "ignores a %ims system clock jump during a failed scan",
    async (shiftMs) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const scan = vi
        .spyOn(processRuntime, "execProcessFile")
        .mockImplementation((_command, _args, _options, callback) => {
          if (scan.mock.calls.length === 1) vi.setSystemTime(Date.now() + shiftMs);
          callback(Object.assign(new Error("spawn ps"), { code: "ENOENT" }), "", "");
          return {} as ChildProcess;
        });
      const pending = captureProcessTree(100, { platform: "darwin" });
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({
        captureComplete: false,
        captureError: "process table scan failed (ENOENT)",
      });
      expect(scan.mock.calls.map((call) => call[2].timeout)).toEqual([4_000, 1_000, 1_000]);
    },
  );

  describe.each([
    { failedScans: 0, context: "first scan" },
    { failedScans: 2, context: "after failed scans" },
  ])("root evidence on $context", ({ failedScans }) => {
    it.each([
      {
        case: "the root is gone",
        stdout: "1 0 S Sun Dec 6 12:00:00 2026 launchd",
        expected: { descendants: [], captureComplete: false },
      },
      {
        case: "the root is a zombie",
        stdout: "100 1 Z Sun Dec 6 12:00:00 2026 root",
        expected: { descendants: [], captureComplete: false },
      },
      {
        case: "the root has only a child row",
        stdout: "101 100 S Sun Dec 6 12:00:00 2026 worker",
        expected: { descendants: [], captureComplete: false },
      },
      {
        case: "the root is alive",
        stdout: "100 1 S Sun Dec 6 12:00:00 2026 root\n101 100 S Sun Dec 6 12:00:00 2026 worker",
        expected: {
          descendants: [{ pid: 101, command: "worker", startedAt: "Sun Dec 6 12:00:00 2026" }],
          captureComplete: true,
        },
      },
    ])("requires a live root when $case", async ({ stdout, expected }) => {
      vi.useFakeTimers();
      const scan = vi
        .spyOn(processRuntime, "execProcessFile")
        .mockImplementation((_command, _args, _options, callback) => {
          if (scan.mock.calls.length <= failedScans) {
            callback(Object.assign(new Error("spawn ps"), { code: "ENOENT" }), "", "");
          } else {
            callback(null, stdout, "");
          }
          return {} as ChildProcess;
        });
      const pending = captureProcessTree(100, { platform: "darwin" });
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toEqual(expected);
      expect(scan).toHaveBeenCalledTimes(failedScans + 1);
    });
  });

  it("requests untruncated command lines for identity checks", async () => {
    const scan = vi
      .spyOn(processRuntime, "execProcessFile")
      .mockImplementation((_command, _args, _options, callback) => {
        callback(
          null,
          "100 1 S Sun Dec 6 12:00:00 2026 root\n101 100 S Sun Dec 6 12:00:00 2026 worker",
          "",
        );
        return {} as ChildProcess;
      });
    const identityScan = vi
      .spyOn(processRuntime, "spawnProcessSync")
      .mockReturnValue({ status: 0, stdout: "" } as never);

    await captureProcessTree(100, { platform: "darwin" });
    createProcessTreeKiller({ platform: "darwin" }).inspect?.({
      descendants: [{ pid: 101, command: "worker", startedAt: "Sun Dec 6 12:00:00 2026" }],
      captureComplete: true,
    });

    expect(scan.mock.calls[0]?.[1]).toContain("-ww");
    expect(identityScan.mock.calls[0]?.[1]).toContain("-ww");
  });

  it("keeps descendants captured before the provider exits", async () => {
    vi.useFakeTimers();
    const scan = vi
      .spyOn(processRuntime, "execProcessFile")
      .mockImplementation((_command, _args, _options, callback) => {
        if (scan.mock.calls.length <= 2) {
          callback(Object.assign(new Error("spawn ps"), { code: "ENOENT" }), "", "");
        } else {
          callback(
            null,
            "100 1 S Sun Dec 6 12:00:00 2026 root\n101 100 S Sun Dec 6 12:00:00 2026 worker",
            "",
          );
        }
        return {} as ChildProcess;
      });
    // A probe after the capture would see the exited provider and erase the workers.
    const probe = stubRootState("Z");
    const pending = captureProcessTree(100, { platform: "darwin" });
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({
      descendants: [{ pid: 101, command: "worker", startedAt: "Sun Dec 6 12:00:00 2026" }],
      captureComplete: true,
    });
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("Windows root evidence", () => {
  it("keeps rows under a missing root as incomplete evidence", async () => {
    const children = new Map([
      [1, [{ pid: 2, command: "other" }]],
      [100, [{ pid: 101, command: "late-worker" }]],
    ]);
    await expect(
      captureProcessTree(100, {
        platform: "win32",
        requireRoot: true,
        captureWindowsChildren: async () => children,
      }),
    ).resolves.toEqual({
      descendants: [{ pid: 101, command: "late-worker" }],
      captureComplete: false,
    });
    await expect(
      captureProcessTree(100, {
        platform: "win32",
        captureWindowsChildren: async () => children,
      }),
    ).resolves.toEqual({
      descendants: [{ pid: 101, command: "late-worker" }],
      captureComplete: true,
    });
  });
});
