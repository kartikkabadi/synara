import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { test, expect } from "./fixtures";
import { createProjectThroughUi, sendComposerMessage } from "../support/ui";

async function launchCodexWorkspace(
  synara: {
    createGitWorkspace: (name: string) => string;
    launch: () => Promise<void>;
    refreshProviders: () => Promise<ReadonlyArray<Record<string, unknown>>>;
  },
  screen: Parameters<typeof createProjectThroughUi>[0],
  name: string,
): Promise<string> {
  const workspace = synara.createGitWorkspace(name);
  await synara.launch();
  await createProjectThroughUi(screen, workspace);
  const statuses = await synara.refreshProviders();
  expect(statuses.find((entry) => entry.provider === "codex")?.status).toBe("ready");
  return workspace;
}

async function requireCommandApproval(
  screen: Parameters<typeof createProjectThroughUi>[0],
): Promise<void> {
  await screen.getByRole("button", "Full access").click();
  await screen.getByRole("menuitemradio", /^Ask for approval/).click();
  await expect(screen.getByRole("button", "Ask for approval")).toBeVisible({ timeout: 10_000 });
  await screen.getByRole("button", "New thread in this workspace").click();
  await expect(screen.getByTestId("composer-editor")).toBeVisible({ timeout: 10_000 });
}

test("projects provider command and file-change work into the transcript and workspace", async ({
  synara,
  screen,
}) => {
  const workspace = await launchCodexWorkspace(synara, screen, "codex-work-project");

  await sendComposerMessage(screen, "COMMAND FIXTURE FILE FIXTURE: do deterministic work.");

  const workedFor = screen.getByRole("button", /Worked for/);
  await expect(workedFor).toBeVisible({ timeout: 20_000 });
  await workedFor.click();
  await screen.getByRole("button", /Ran 1 command/).click();
  await expect(
    screen.getByRole("main").getByText(/printf acceptance-command/, { visible: true }),
  ).toBeVisible({
    timeout: 20_000,
  });
  await expect(screen.getByRole("button", /^Edited fixture-created\.txt/)).toBeVisible({
    timeout: 20_000,
  });
  const createdPath = path.join(workspace, "fixture-created.txt");
  expect(existsSync(createdPath)).toBe(true);
  expect(readFileSync(createdPath, "utf8")).toContain("created by the codex acceptance double");
});

test("renders model reasoning as transcript work", async ({ synara, screen }) => {
  await launchCodexWorkspace(synara, screen, "codex-reasoning-project");

  await sendComposerMessage(screen, "REASONING FIXTURE: explain the deterministic path.");

  await expect(
    screen.getByRole("main").getByText(/Reasoning through the deterministic acceptance path/, {
      visible: true,
    }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_CODEX_RESPONSE/, { visible: true }),
  ).toBeVisible({
    timeout: 20_000,
  });
});

test("surfaces a deterministic provider failure without corrupting the composer", async ({
  synara,
  screen,
}) => {
  await launchCodexWorkspace(synara, screen, "codex-failure-project");

  await sendComposerMessage(screen, "FAIL FIXTURE: fail this turn.");

  await expect(
    screen.getByRole("alert").getByText(/provider error.*Deterministic provider failure/i, {
      visible: true,
    }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(screen.getByTestId("composer-editor")).toBeVisible();
});

test("surfaces provider usage-limit failures distinctly", async ({ synara, screen }) => {
  await launchCodexWorkspace(synara, screen, "codex-usage-limit-project");

  await sendComposerMessage(screen, "USAGE LIMIT FIXTURE: hit the account limit.");

  await expect(
    screen
      .getByRole("main")
      .getByText(/usage limit reached; resets in 30 minutes/i, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });
});

test("cancels a hanging provider turn through the real interrupt path", async ({
  synara,
  screen,
}) => {
  await launchCodexWorkspace(synara, screen, "codex-interrupt-project");

  await sendComposerMessage(screen, "HANG FIXTURE: wait forever.");
  await expect(screen.getByRole("button", "Stop generation")).toBeVisible({ timeout: 10_000 });
  await screen.getByRole("button", "Stop generation").click();

  await expect(
    screen.getByRole("main").getByText(/Stopped by you after/, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(screen.getByRole("button", "Resume task")).toBeVisible({ timeout: 20_000 });
});

test("accepts a command approval and continues the same provider turn", async ({
  synara,
  screen,
}) => {
  await launchCodexWorkspace(synara, screen, "codex-approval-project");

  await requireCommandApproval(screen);
  await sendComposerMessage(screen, "APPROVAL FIXTURE: run a governed command.");
  await expect(screen.getByText(/Approve this command\?/, { visible: true })).toBeVisible({
    timeout: 20_000,
  });
  await screen.getByRole("button", /Approve once/).click();

  await expect(
    screen
      .getByRole("main")
      .getByText(/Approval accepted and command completed/, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });
});

test("declines a command approval and preserves the refusal outcome", async ({
  synara,
  screen,
}) => {
  await launchCodexWorkspace(synara, screen, "codex-decline-project");

  await requireCommandApproval(screen);
  await sendComposerMessage(screen, "APPROVAL FIXTURE: run a governed command.");
  await expect(screen.getByText(/Approve this command\?/, { visible: true })).toBeVisible({
    timeout: 20_000,
  });
  await screen.getByRole("button", /Decline/).click();

  await expect(
    screen
      .getByRole("main")
      .getByText(/Approval declined by acceptance fixture/, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });
});
