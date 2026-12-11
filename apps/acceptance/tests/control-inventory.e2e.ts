import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { test, expect } from "./fixtures";
import { createProjectThroughUi } from "../support/ui";

const snapshotRoot = path.resolve(import.meta.dirname, "../snapshots/control-inventory");
const updateSnapshots = process.env.ACCEPTANCE_CONTROL_SNAPSHOT_UPDATE === "1";

function controlEntries(tree: string): string[] {
  const controls = new Set<string>();
  const interactiveRolePattern =
    /\b(button|switch|checkbox|radio|combobox|slider|textbox|menuitem|menuitemcheckbox|menuitemradio|option|tab|link) "((?:\\.|[^"])*)"/g;
  for (const match of tree.matchAll(interactiveRolePattern)) {
    const [, role, rawName] = match;
    const name = rawName.replace(/\\"/g, '"').replace(/\s+/g, " ").trim();
    if (name.length > 0) controls.add(`${role}: ${name}`);
  }
  return [...controls].toSorted();
}

function expectControlSnapshot(name: string, tree: string) {
  mkdirSync(snapshotRoot, { recursive: true });
  const file = path.join(snapshotRoot, `${name}.json`);
  const actual = controlEntries(tree);
  if (updateSnapshots || !existsSync(file)) {
    if (updateSnapshots) writeFileSync(file, `${JSON.stringify(actual, null, 2)}\n`);
    if (!existsSync(file)) {
      throw new Error(
        `Missing control inventory snapshot ${file}; regenerate snapshots deliberately`,
      );
    }
    return;
  }
  const expected = JSON.parse(readFileSync(file, "utf8")) as string[];
  expect({
    missing: expected.filter((entry) => !actual.includes(entry)),
    extra: actual.filter((entry) => !expected.includes(entry)),
  }).toEqual({
    missing: [],
    extra: [],
  });
}

test("inventories shell, project, composer, and thread controls", async ({ synara, screen }) => {
  const workspace = synara.createGitWorkspace("control-inventory-project");
  await synara.launch();
  await expect(screen.getByRole("button", "Home")).toBeVisible({ timeout: 15_000 });
  await expect(screen.getByRole("button", "Toggle Sidebar").first()).toBeVisible({
    timeout: 15_000,
  });
  await expect(screen.getByRole("button", "Retry")).not.toBeVisible({ timeout: 15_000 });
  await expect(screen.getByTestId("composer-editor")).toBeVisible({ timeout: 15_000 });
  await expect(screen.getByRole("slider", "Reasoning effort")).toBeVisible({ timeout: 15_000 });
  const dismissSponsor = screen.getByRole("button", "Dismiss sponsor banner");
  await expect(dismissSponsor).toBeVisible({ timeout: 15_000 });
  await dismissSponsor.click();
  await expect(dismissSponsor).not.toBeVisible({ timeout: 10_000 });
  expectControlSnapshot("signed-out-home", await screen.tree());

  await createProjectThroughUi(screen, workspace);
  await expect(screen.getByTestId("composer-editor")).toBeVisible({ timeout: 15_000 });
  expectControlSnapshot("project-thread-composer", await screen.tree());
});

test("inventories controls exposed by every settings section", async ({
  synara,
  screen,
  electron,
}) => {
  const workspace = synara.createGitWorkspace("control-inventory-settings-project");
  await synara.launch();
  await createProjectThroughUi(screen, workspace);
  await electron.keyboard.press("ControlOrMeta+K");
  await expect(screen.getByRole("combobox", "Search chats or run a command")).toBeVisible({
    timeout: 10_000,
  });
  await screen.getByRole("option", "Settings").click();
  await expect(screen.getByRole("navigation", "Settings sections")).toBeVisible({
    timeout: 10_000,
  });

  const sections = [
    "Profile",
    "Accounts",
    "General",
    "Appearance",
    "Layout",
    "Chats",
    "Notifications",
    "Keyboard shortcuts",
    "Providers",
    "Models",
    "Skills",
    "Usage",
    "Mates Beta",
    "Connectors",
    "External agents",
    "Devices",
    "Computer use Beta",
    "AppSnap",
    "Worktrees",
    "Archive",
    "Privacy",
    "Advanced",
    "About",
  ];
  let combined = "";
  for (const section of sections) {
    await screen.getByRole("button", section).click();
    await expect(screen.getByRole("navigation", "Settings sections")).toBeVisible({
      timeout: 10_000,
    });
    combined += `\n${await screen.tree()}`;
  }
  expectControlSnapshot("settings-all-sections", combined);
});

test("inventories primary application surfaces and library routes", async ({
  synara,
  screen,
  electron,
}) => {
  await synara.launch();
  let combined = "";

  for (const label of ["Inbox", "Tasks", "Code review", "Automations", "Hubs", "Mates"] as const) {
    await screen.getByRole("button", label).click();
    await expect(electron.locator("body")).toBeVisible();
    combined += `\n${await screen.tree()}`;
  }
  for (const route of ["/plugins", "/canvas"] as const) {
    await electron.activeWindow().evaluate((target) => {
      window.location.hash = target;
    }, route);
    await expect(electron.locator("body")).toBeVisible();
    combined += `\n${await screen.tree()}`;
  }
  expectControlSnapshot("primary-and-library-surfaces", combined);
});
