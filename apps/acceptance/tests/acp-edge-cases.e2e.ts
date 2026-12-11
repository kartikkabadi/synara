import { test, expect } from "./fixtures";
import { createProjectThroughUi, selectComposerModel, sendComposerMessage } from "../support/ui";

async function launchCursorProject(
  synara: {
    createGitWorkspace: (name: string) => string;
    launch: (options?: { env?: Record<string, string> }) => Promise<void>;
    refreshProviders: () => Promise<ReadonlyArray<Record<string, unknown>>>;
  },
  screen: Parameters<typeof createProjectThroughUi>[0],
  name: string,
  env: Record<string, string> = {},
) {
  const workspace = synara.createGitWorkspace(name);
  await synara.launch({ env });
  await createProjectThroughUi(screen, workspace);
  const statuses = await synara.refreshProviders();
  expect(statuses.find((entry) => entry.provider === "cursor")?.status).toBe("ready");
  await selectComposerModel(screen, "Cursor", /^Composer 2 Ctrl/);
  return workspace;
}

test("handles private ACP reasoning and terminal tool work", async ({ synara, screen }) => {
  await launchCursorProject(synara, screen, "acp-reasoning-project", {
    SYNARA_ACP_EMIT_REASONING_THEN_TOOL_CALL: "1",
  });

  await sendComposerMessage(screen, "Reason through a tool call.");

  await expect(
    screen.getByRole("main").getByText(/reasoned tool completed/, { visible: true }),
  ).toBeVisible({
    timeout: 20_000,
  });
  await screen.getByRole("button", /Worked for/).click();
  await expect(
    screen
      .getByRole("main")
      .getByText(/echo.*hello|hello/, { visible: true })
      .first(),
  ).toBeVisible({
    timeout: 20_000,
  });
  await expect(
    screen.getByRole("main").getByText(/thinking before tool/, { visible: true }),
  ).not.toBeVisible();
});

test("preserves interleaved ACP assistant message identity around tool calls", async ({
  synara,
  screen,
}) => {
  await launchCursorProject(synara, screen, "acp-interleaved-project", {
    SYNARA_ACP_EMIT_UPSTREAM_ASSISTANT_MESSAGE_IDS: "1",
  });

  await sendComposerMessage(screen, "Interleave assistant text and a tool call.");

  await expect(screen.getByRole("main").getByText(/before tool/, { visible: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(screen.getByRole("main").getByText(/after tool/, { visible: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(
    screen.getByRole("main").getByText(/separate answer/, { visible: true }),
  ).toBeVisible({
    timeout: 20_000,
  });
});

test("renders generic ACP tool placeholders in the transcript", async ({ synara, screen }) => {
  await launchCursorProject(synara, screen, "acp-generic-tool-project", {
    SYNARA_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1",
  });

  await sendComposerMessage(screen, "Read a file through a generic tool.");

  await expect(screen.getByRole("button", /Read 1 line/)).toBeVisible({ timeout: 20_000 });
});

test("accepts an ACP permission request and completes the provider turn", async ({
  synara,
  screen,
}) => {
  await launchCursorProject(synara, screen, "acp-approval-project", {
    SYNARA_ACP_EMIT_TOOL_CALLS: "1",
  });

  await screen.getByRole("button", "Full access").click();
  await screen.getByRole("menuitemradio", /^Ask/).click();
  await sendComposerMessage(screen, "Run a command that needs permission.");

  await expect(screen.getByText(/Approve this command\?/, { visible: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(screen.getByText(/cat server\/package\.json/, { visible: true })).toBeVisible();
  await screen.getByRole("button", /Allow once|Approve once/).click();
  await expect(
    screen.getByRole("main").getByText(/hello from mock/, { visible: true }),
  ).toBeVisible({
    timeout: 20_000,
  });
});

test("renders a provider user-input question and answers it through the UI", async ({
  synara,
  screen,
}) => {
  await launchCursorProject(synara, screen, "acp-question-project", {
    SYNARA_ACP_EMIT_ASK_QUESTION: "1",
  });

  await sendComposerMessage(screen, "Ask me a scoped question.");

  await expect(screen.getByText(/Which scope\?/, { visible: true })).toBeVisible({
    timeout: 20_000,
  });
  const workspaceAnswer = screen.getByRole("button", /Workspace/).first();
  await expect(workspaceAnswer).toBeVisible();
  await workspaceAnswer.click();
  await expect(screen.getByText(/Which scope\?/, { visible: true })).not.toBeVisible({
    timeout: 20_000,
  });
  await expect(screen.getByTestId("composer-editor")).toBeEnabled({ timeout: 10_000 });
});
test("reloads and rehydrates a completed ACP provider transcript", async ({
  synara,
  screen,
  electron,
}) => {
  await launchCursorProject(synara, screen, "acp-reload-project");
  await sendComposerMessage(screen, "Say hello before reload.");

  await expect(
    screen
      .getByRole("main")
      .getByText(/ACCEPTANCE_CURSOR_RESPONSE/, { visible: true })
      .last(),
  ).toBeVisible({ timeout: 20_000 });
  await electron.activeWindow().reload();
  await expect(
    screen
      .getByRole("main")
      .getByText(/ACCEPTANCE_CURSOR_RESPONSE/, { visible: true })
      .last(),
  ).toBeVisible({ timeout: 20_000 });
  await expect(screen.getByTestId("composer-editor")).toBeVisible({ timeout: 10_000 });
});
