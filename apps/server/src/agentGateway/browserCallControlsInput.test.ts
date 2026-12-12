// FILE: agentGateway/browserCallControlsInput.test.ts
// Purpose: Which browser calls a program must serialize. The in-app family is reached
//          through a script, so all of it stays in the input queue; the Synara Browser
//          family names one operation per call, so its reads do not. Decided from the
//          shared family list, so a rename cannot silently serialize them again.
// Layer: Agent gateway

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { browserCallControlsInput } from "./mcpTransport.ts";
import type { ToolEntry } from "./toolRuntime.ts";

function entry(name: string, readOnlyHint: boolean, capability = "browser:control"): ToolEntry {
  return {
    definition: {
      name,
      description: name,
      inputSchema: { type: "object" },
      annotations: { title: name, readOnlyHint, destructiveHint: false },
    },
    requiredCapability: capability as ToolEntry["requiredCapability"],
    handler: () => Effect.succeed({ content: [] }),
  };
}

describe("browserCallControlsInput", () => {
  it("keeps the in-app browser family in the input queue", () => {
    expect(browserCallControlsInput("browser_run", entry("browser_run", false))).toBe(true);
    expect(browserCallControlsInput("browser_status", entry("browser_status", true))).toBe(true);
  });

  it("lets Synara Browser reads run beside input", () => {
    expect(
      browserCallControlsInput("synara_browser_read", entry("synara_browser_read", true)),
    ).toBe(false);
    expect(
      browserCallControlsInput("synara_browser_network", entry("synara_browser_network", true)),
    ).toBe(false);
    expect(
      browserCallControlsInput(
        "synara_browser_screenshot",
        entry("synara_browser_screenshot", true),
      ),
    ).toBe(false);
  });

  it("orders Synara Browser input actions", () => {
    for (const name of [
      "synara_browser_click",
      "synara_browser_type",
      "synara_browser_upload_file",
    ])
      expect(browserCallControlsInput(name, entry(name, false)), name).toBe(true);
  });

  it("never orders a tool outside the browser families", () => {
    expect(
      browserCallControlsInput(
        "synara_list_projects",
        entry("synara_list_projects", false, "thread:read"),
      ),
    ).toBe(false);
    expect(browserCallControlsInput("synara_browser_read", undefined)).toBe(false);
  });
});
