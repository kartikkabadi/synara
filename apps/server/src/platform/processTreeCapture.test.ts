import type { ChildProcess } from "node:child_process";
import * as processRuntime from "@synara/shared/processRuntime";
import { afterEach, describe, expect, it, vi } from "vitest";

import { captureProcessTree } from "./processTreeController";

describe("asynchronous POSIX process capture", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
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
            "101 100 Sun Dec 6 12:00:00 2026 worker",
            "",
          );
          return {} as ChildProcess;
        });
      const pending = captureProcessTree(100, { platform: "darwin" });
      await vi.runAllTimersAsync();
      const tree = await pending;
      expect(scan).toHaveBeenCalledTimes(Math.min(failures + 1, 3));
      expect(scan.mock.calls.map((call) => call[2].timeout)).toEqual(
        [4_000, 1_000, 1_000].slice(0, scan.mock.calls.length),
      );
      expect(tree).toEqual(
        failures === 3
          ? { descendants: [], captureComplete: false, captureError: "ENOENT: spawn ps" }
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

  it("retries a timed-out scan only while the shared budget remains", async () => {
    vi.useFakeTimers();
    const scan = vi
      .spyOn(processRuntime, "execProcessFile")
      .mockImplementation((_command, _args, options, callback) => {
        setTimeout(
          () =>
            callback(
              Object.assign(new Error("scan timed out"), { signal: "SIGTERM" as const }),
              "",
              "",
            ),
          options.timeout,
        );
        return {} as ChildProcess;
      });
    const pending = captureProcessTree(100, { platform: "darwin" });
    await vi.runAllTimersAsync();
    expect(scan.mock.calls.map((call) => call[2].timeout)).toEqual([4_000, 950]);
    await expect(pending).resolves.toEqual({
      descendants: [],
      captureComplete: false,
      captureError: "SIGTERM: scan timed out",
    });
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
        captureError: "ENOENT: spawn ps",
      });
      expect(scan.mock.calls.map((call) => call[2].timeout)).toEqual([4_000, 1_000, 1_000]);
    },
  );
});
