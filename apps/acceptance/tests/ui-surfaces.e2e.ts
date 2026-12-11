import { test, expect } from "./fixtures";
import { createProjectThroughUi, sendComposerMessage } from "../support/ui";

async function launchProject(
  synara: {
    createGitWorkspace: (name: string) => string;
    launch: () => Promise<void>;
  },
  screen: Parameters<typeof createProjectThroughUi>[0],
  name: string,
) {
  const workspace = synara.createGitWorkspace(name);
  await synara.launch();
  await createProjectThroughUi(screen, workspace);
  return workspace;
}

test("navigates every primary shell surface through the real router", async ({
  synara,
  screen,
  electron,
}) => {
  await synara.launch();

  const destinations = [
    ["Inbox", /#\/inbox/],
    ["Tasks", /#\/tasks/],
    ["Code review", /#\/pull-requests/],
    ["Automations", /#\/automations/],
    ["Hubs", /#\/hubs/],
    ["Mates", /#\/mates/],
    ["Home", /#\/(?:[?]|[0-9a-f-]{36})/],
  ] as const;

  for (const [label, url] of destinations) {
    await screen.getByRole("button", label).click();
    await expect(electron).toHaveURL(url, { timeout: 10_000 });
    await expect(electron.locator("body")).toBeVisible();
  }
});

test("toggles the left sidebar, environment panel, and right sidebar", async ({
  synara,
  screen,
}) => {
  await launchProject(synara, screen, "panels-project");

  await expect(screen.getByText("Projects", { visible: true })).toBeVisible();
  await screen.getByRole("button", "Toggle thread sidebar").click();
  await screen.getByRole("button", "Toggle thread sidebar").click();
  await expect(screen.getByText("Projects", { visible: true })).toBeVisible({ timeout: 5_000 });

  await expect(screen.getByText("Environment", { visible: true })).toBeVisible();
  await screen.getByRole("button", "Toggle environment panel").click();
  await screen.getByRole("button", "Toggle environment panel").click();
  await expect(screen.getByText("Environment", { visible: true })).toBeVisible({ timeout: 5_000 });

  await screen.getByRole("button", "Toggle right sidebar").click();
  await expect(screen.getByRole("main").first()).toBeVisible();
});

test("exercises composer project, branch, temporary-chat, worktree, and access controls", async ({
  synara,
  screen,
  electron,
}) => {
  await launchProject(synara, screen, "composer-controls-project");

  await expect(screen.getByTestId("project-picker-trigger")).toBeVisible();
  await expect(screen.getByRole("combobox").last()).toBeVisible();

  const worktree = screen.getByRole("checkbox", "Worktree");
  await expect(worktree).toBeVisible();
  await worktree.click();
  await expect(worktree).toBeChecked();
  await worktree.click();
  await expect(worktree).not.toBeChecked();

  await screen.getByRole("button", "Temporary chat").click();
  await expect(screen.getByRole("button", "Temporary chat")).toBeVisible();

  await screen.getByRole("button", "Full access").click();
  await expect(screen.getByRole("menuitemradio", /Ask for approval|Approve for me/)).toBeVisible({
    timeout: 10_000,
  });
  await screen
    .getByRole("menuitemradio", /Ask for approval|Approve for me/)
    .first()
    .click();
  await expect(screen.getByRole("button", /approval|Approve/)).toBeVisible({ timeout: 10_000 });

  await screen.getByRole("button", "Composer extras").click();
  for (const text of ["Files and folders", "Plan mode", "Debug mode"]) {
    await expect(screen.getByText(text, { visible: true, exact: true })).toBeVisible({
      timeout: 10_000,
    });
  }
  await electron.keyboard.press("Escape");
});

test("opens, searches, and chooses models and reasoning through the picker", async ({
  synara,
  screen,
}) => {
  await launchProject(synara, screen, "model-controls-project");
  await synara.refreshProviders();

  await screen.getByRole("button", "Change model and reasoning").click();
  const search = screen.getByRole("searchbox", "Search models");
  await expect(search).toBeVisible();
  await search.fill("astra mini");
  const mini = screen.getByRole("menuitem", /Astra Mini/);
  await expect(mini).toBeVisible({ timeout: 15_000 });
  await mini.click();
  await expect(screen.getByRole("button", /Astra Mini/)).toBeVisible({ timeout: 10_000 });

  await expect(screen.getByRole("slider", "Reasoning effort").last()).toBeVisible();
  await expect(screen.getByRole("slider", "Reasoning effort").last()).toBeVisible();
});

test("uses thread find controls and restores the composer", async ({
  synara,
  screen,
  electron,
}) => {
  await launchProject(synara, screen, "find-project");
  await sendComposerMessage(screen, "FIND FIXTURE: create a thread.");

  await electron.keyboard.press("ControlOrMeta+F");
  const find = screen.getByLabel("Find in thread");
  await expect(find).toBeVisible();
  await find.fill("nothing-matches-this");
  await expect(screen.getByRole("button", "Previous match (Shift+Enter)")).toBeDisabled();
  await expect(screen.getByRole("button", "Next match (Enter)")).toBeDisabled();
  await screen.getByRole("button", "Close find (Esc)").click();
  await expect(screen.getByTestId("composer-editor")).toBeVisible();
});

test("exposes project management, sorting, terminal-thread, review, and pinning controls", async ({
  synara,
  screen,
  electron,
}) => {
  await launchProject(synara, screen, "project-actions-project");

  for (const name of [
    "Collapse all projects except the active project",
    "Sort projects",
    "Add project",
    "Pin project-actions-project",
    "Open code review for project-actions-project",
    "Create new terminal thread in project-actions-project",
    "Create new thread in project-actions-project",
    "Sort chats",
    "Open new chat home",
  ]) {
    await expect(screen.getByRole("button", name)).toBeVisible();
  }

  await screen.getByRole("button", "Sort projects").click();
  await expect(screen.getByRole("menu")).toBeVisible({ timeout: 10_000 });
  await electron.keyboard.press("Escape");
});

test("exposes environment, editor, local-server, and change-management surfaces", async ({
  synara,
  screen,
}) => {
  await launchProject(synara, screen, "environment-project");
  await sendComposerMessage(screen, "Open the environment surface.");
  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_CODEX_RESPONSE/, { visible: true }),
  ).toBeVisible({ timeout: 20_000 });
  await screen.getByRole("button", "Toggle environment panel").click();

  for (const text of ["Environment", "Changes", "Local Servers", "Editor"]) {
    await expect(screen.getByText(text, { visible: true })).toBeVisible();
  }
  await expect(
    screen.getByRole("button", /Open in Cursor|Open in Terminal|Open terminal/),
  ).toBeVisible();
  await expect(screen.getByText(/Commit|Push|No changes/, { visible: true }).first()).toBeVisible();
});
