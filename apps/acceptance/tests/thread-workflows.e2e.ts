import { readFileSync } from "node:fs";
import path from "node:path";

import { test, expect } from "./fixtures";
import { createProjectThroughUi, selectComposerModel, sendComposerMessage } from "../support/ui";

async function launchCodexProject(
  synara: {
    createGitWorkspace: (name: string) => string;
    launch: (options?: { settings?: Record<string, unknown> }) => Promise<void>;
    refreshProviders: () => Promise<ReadonlyArray<Record<string, unknown>>>;
  },
  screen: Parameters<typeof createProjectThroughUi>[0],
  name: string,
  settings?: Record<string, unknown>,
) {
  const workspace = synara.createGitWorkspace(name);
  await synara.launch({ settings });
  await createProjectThroughUi(screen, workspace);
  const statuses = await synara.refreshProviders();
  expect(statuses.find((entry) => entry.provider === "codex")?.status).toBe("ready");
  return workspace;
}

test("reloads the desktop renderer and rehydrates a completed thread transcript", async ({
  synara,
  screen,
  electron,
}) => {
  await launchCodexProject(synara, screen, "thread-rehydrate-project");

  await sendComposerMessage(screen, "Rehydrate this completed transcript.");
  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_CODEX_RESPONSE/, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });

  await electron.activeWindow().reload();
  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_CODEX_RESPONSE/, { visible: true }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(screen.getByTestId("composer-editor")).toBeVisible({ timeout: 20_000 });
});

test("steers a running Codex turn when follow-up behavior is steer", async ({
  synara,
  screen,
  electron,
}) => {
  await launchCodexProject(synara, screen, "thread-steer-project");
  await electron.activeWindow().evaluate(() => {
    window.localStorage.setItem(
      "synara:app-settings:v1",
      JSON.stringify({ followUpBehavior: "steer" }),
    );
  });
  await electron.activeWindow().reload();
  await expect(screen.getByTestId("composer-editor")).toBeVisible({ timeout: 20_000 });

  await sendComposerMessage(screen, "HANG FIXTURE: wait forever.");
  await expect(screen.getByRole("button", "Stop generation")).toBeVisible({ timeout: 10_000 });
  await screen.getByTestId("composer-editor").fill("Steer toward the deterministic finish.");
  await electron.keyboard.press("Enter");

  await expect(
    screen.getByRole("main").getByText(/Steering conversation|— steered/, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });
});

test("runs the Codex compact slash command through the provider protocol", async ({
  synara,
  screen,
}) => {
  await launchCodexProject(synara, screen, "thread-compact-project");

  await sendComposerMessage(screen, "Create enough context to compact.");
  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_CODEX_RESPONSE/, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });
  await sendComposerMessage(screen, "/compact");

  await expect(
    screen.getByRole("main").getByText(/Compacting context|Context compacted|context compaction/i, {
      visible: true,
    }),
  ).toBeVisible({ timeout: 20_000 });
});

test("switches Codex models across turns and preserves the selected model at the protocol boundary", async ({
  synara,
  screen,
}) => {
  const workspace = synara.createGitWorkspace("codex-model-switch-project");
  await synara.launch();
  await createProjectThroughUi(screen, workspace);
  await synara.refreshProviders();

  await selectComposerModel(screen, "Codex", /Astra Mini/);
  await sendComposerMessage(screen, "Say hello with Astra Mini.");
  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_ASTRA_MINI_RESPONSE/, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });

  await selectComposerModel(screen, "Codex", /Astra(?! Mini)/);
  await sendComposerMessage(screen, "Say hello with full Astra.");
  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_ASTRA_FULL_RESPONSE/, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });

  const readTurnStarts = () =>
    readFileSync(path.join(synara.home, "codex-double-events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            kind?: string;
            inputText?: string;
            model?: string;
            effort?: string;
            serviceTier?: string;
          },
      )
      .filter((entry) => entry.kind === "turn-start");
  let starts = readTurnStarts();
  const mini = starts.find((entry) => entry.inputText?.includes("Astra Mini"));
  const full = starts.find((entry) => entry.inputText?.includes("full Astra"));
  expect(mini?.model).toBe("gpt-6-astra-mini");
  expect([undefined, "low"]).toContain(mini?.effort);
  expect(full?.model).toBe("gpt-6-astra");
  expect([undefined, "medium"]).toContain(full?.effort);

  await screen.getByRole("button", "Change model and reasoning").click();
  const effort = screen.getByRole("slider", "Reasoning effort").last();
  await expect(effort).toBeVisible({ timeout: 10_000 });
  await effort.press("End");
  const fastMode = screen.getByRole("button", "Fast mode");
  await expect(fastMode).toBeVisible({ timeout: 10_000 });
  await fastMode.click();
  await screen.getByRole("button", "Change model and reasoning").click();
  await sendComposerMessage(screen, "Say hello with maximum Astra reasoning.");
  await expect(
    screen
      .getByRole("main")
      .getByText(/ACCEPTANCE_CODEX_RESPONSE/, { visible: true })
      .first(),
  ).toBeVisible({ timeout: 20_000 });
  starts = readTurnStarts();
  const maximum = starts.find((entry) => entry.inputText?.includes("maximum Astra reasoning"));
  expect(maximum?.model).toBe("gpt-6-astra");
  expect(maximum?.effort).toBe("xhigh");
  expect(maximum?.serviceTier).toBe("fast");
});

test("maps composer plan and debug modes to Codex collaboration mode at the protocol boundary", async ({
  synara,
  screen,
}) => {
  const workspace = synara.createGitWorkspace("codex-interaction-mode-project");
  await synara.launch();
  await createProjectThroughUi(screen, workspace);

  await screen.getByRole("button", "Composer extras").click();
  await expect(screen.getByText("Plan mode", { visible: true })).toBeVisible({ timeout: 10_000 });
  await screen.getByText("Plan mode", { visible: true, exact: true }).click();
  await sendComposerMessage(screen, "Plan the acceptance fixture.");
  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_PLAN_MODE_RESPONSE/, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });

  await screen.getByRole("button", "Composer extras").click();
  await expect(screen.getByText("Debug mode", { visible: true, exact: true })).toBeVisible({
    timeout: 10_000,
  });
  await screen.getByText("Debug mode", { visible: true, exact: true }).click();
  await sendComposerMessage(screen, "Debug the acceptance fixture.");
  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_DEBUG_MODE_RESPONSE/, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });

  const starts = readFileSync(path.join(synara.home, "codex-double-events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as { kind?: string; inputText?: string; collaborationMode?: string },
    )
    .filter((entry) => entry.kind === "turn-start");
  expect(
    starts.find((entry) => entry.inputText?.includes("Plan the acceptance"))?.collaborationMode,
  ).toBe("plan");
  expect(
    starts.find((entry) => entry.inputText?.includes("Debug the acceptance"))?.collaborationMode,
  ).toBe("default");
});
test("recovers the Codex provider process after a deterministic crash", async ({
  synara,
  screen,
}) => {
  const workspace = synara.createGitWorkspace("codex-crash-recovery-project");
  await synara.launch();
  await createProjectThroughUi(screen, workspace);

  await sendComposerMessage(screen, "CRASH FIXTURE: terminate the provider process.");
  await expect(
    screen.getByRole("main").getByText(/Interrupted after/, { visible: true }),
  ).toBeVisible({
    timeout: 25_000,
  });

  await sendComposerMessage(screen, "Say hello after the crash.");
  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_CODEX_RECOVERY_RESPONSE/, { visible: true }),
  ).toBeVisible({ timeout: 25_000 });
});
