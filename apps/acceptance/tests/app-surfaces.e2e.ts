import { test, expect } from "./fixtures";
import { createProjectThroughUi } from "../support/ui";

test("creates, completes, and reloads a durable task through the Tasks surface", async ({
  synara,
  screen,
  electron,
}) => {
  await synara.launch();
  await screen.getByRole("button", "Tasks").click();
  await expect(screen.getByRole("heading", "Tasks")).toBeVisible({ timeout: 10_000 });

  const input = screen.getByLabel("New task");
  await expect(input).toBeVisible();
  await input.fill("Acceptance durable task");
  await electron.keyboard.press("Enter");
  await expect(screen.getByText("Acceptance durable task", { visible: true })).toBeVisible({
    timeout: 10_000,
  });

  const complete = screen.getByRole("button", /Mark as done: Acceptance durable task/);
  await expect(complete).toBeVisible({ timeout: 10_000 });
  await complete.click();
  await expect(screen.getByRole("button", /Mark as not done: Acceptance durable task/)).toBeVisible(
    {
      timeout: 10_000,
    },
  );

  await electron.activeWindow().reload();
  await expect(screen.getByRole("button", "Tasks")).toBeVisible({ timeout: 20_000 });
  await screen.getByRole("button", "Tasks").click();
  await expect(screen.getByText("Acceptance durable task", { visible: true })).toBeVisible({
    timeout: 20_000,
  });
});

test("opens the automation composer, selects a project, and validates its creation controls", async ({
  synara,
  screen,
}) => {
  const workspace = synara.createGitWorkspace("automation-project");
  await synara.launch();
  const projectName = await createProjectThroughUi(screen, workspace);

  await screen.getByRole("button", "Automations").click();
  await expect(screen.getByText(/Pick an automation in the panel/, { visible: true })).toBeVisible({
    timeout: 10_000,
  });
  await screen.getByRole("button", "New automation").click();

  await expect(screen.getByRole("dialog")).toBeVisible({ timeout: 10_000 });
  await screen.getByLabel("Automation title").fill("Acceptance automation");
  await screen
    .getByLabel("Automation prompt")
    .fill("Every hour, report the deterministic acceptance state.");
  await expect(screen.getByRole("button", "Use template")).toBeVisible();
  await expect(screen.getByRole("button", "Run mode")).toBeVisible();

  await screen.getByRole("button", "Home").click();
  await screen.getByRole("menuitemradio", projectName).click();
  await expect(screen.getByRole("button", projectName)).toBeVisible({ timeout: 10_000 });
  await expect(screen.getByRole("button", "Create")).toBeDisabled();
  await screen.getByRole("checkbox", /Auto fallback may use local checkout/).click();
  const create = screen.getByRole("button", "Create");
  await expect(create).toBeEnabled({ timeout: 10_000 });
  await create.click();
  await expect(screen.getByText("Acceptance automation", { visible: true })).toBeVisible({
    timeout: 15_000,
  });
});

test("visits inbox, code-review, hubs, and mates surfaces without corrupting navigation", async ({
  synara,
  screen,
  electron,
}) => {
  await synara.launch();

  const destinations = [
    ["Inbox", /#\/inbox/],
    ["Code review", /#\/pull-requests/],
    ["Hubs", /#\/hubs/],
    ["Mates", /#\/mates/],
  ] as const;

  for (const [label, url] of destinations) {
    await screen.getByRole("button", label).click();
    await expect(electron).toHaveURL(url, { timeout: 10_000 });
    await expect(electron.locator("body")).toBeVisible();
  }

  await expect(screen.getByRole("button", "Home")).toBeVisible();
});
test("visits plugin and canvas library routes without corrupting the shell", async ({
  synara,
  screen,
  electron,
}) => {
  await synara.launch();

  for (const route of ["/plugins", "/canvas"] as const) {
    await electron.activeWindow().evaluate((target) => {
      window.location.hash = target;
    }, route);
    await expect(electron).toHaveURL(new RegExp(`#${route}/?$`), { timeout: 10_000 });
    await expect(electron.locator("body")).toBeVisible();
  }
  await expect(screen.getByRole("button", "Home")).toBeVisible();
});
