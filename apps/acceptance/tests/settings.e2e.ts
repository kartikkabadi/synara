import { test, expect } from "./fixtures";
import { createProjectThroughUi } from "../support/ui";

async function openSettings(
  screen: Parameters<typeof createProjectThroughUi>[0],
  electron: { keyboard: { press: (key: string) => Promise<void> } },
) {
  await electron.keyboard.press("ControlOrMeta+K");
  await expect(screen.getByRole("combobox", "Search chats or run a command")).toBeVisible({
    timeout: 10_000,
  });
  await screen.getByRole("option", "Settings").click();
  await expect(screen.getByRole("navigation", "Settings sections")).toBeVisible({
    timeout: 10_000,
  });
}

test("opens settings through the command palette and visits every settings section", async ({
  synara,
  screen,
  electron,
}) => {
  const workspace = synara.createGitWorkspace("settings-navigation-project");
  await synara.launch();
  await createProjectThroughUi(screen, workspace);
  await openSettings(screen, electron);

  const sections = [
    ["Profile", /^Activity$/],
    ["Accounts", /^Accounts/],
    ["General", /^General/],
    ["Appearance", /^Appearance/],
    ["Layout", /^Layout/],
    ["Chats", /^Chats/],
    ["Notifications", /^Notifications/],
    ["Keyboard shortcuts", /^Keyboard shortcuts/],
    ["Providers", /^Providers/],
    ["Models", /^Models/],
    ["Skills", /^Skills/],
    ["Usage", /^Usage$/],
    ["Mates Beta", /^Mates Beta/],
    ["Connectors", /^Connectors/],
    ["External agents", /^External agents/],
    ["Devices", /^Devices/],
    ["Computer use Beta", /^Computer use/],
    ["AppSnap", /^AppSnap/],
    ["Worktrees", /^Worktrees/],
    ["Archive", /^Archive/],
    ["Privacy", /^Privacy/],
    ["Advanced", /^Advanced/],
    ["About", /^About/],
  ] as const;

  for (const [buttonName, heading] of sections) {
    await screen.getByRole("button", buttonName).click();
    await expect(screen.getByRole("main").getByRole("heading", heading).first()).toBeVisible({
      timeout: 10_000,
    });
  }
});

test("exercises representative general and appearance controls without leaving the isolated home", async ({
  synara,
  screen,
  electron,
}) => {
  const workspace = synara.createGitWorkspace("settings-controls-project");
  await synara.launch();
  await createProjectThroughUi(screen, workspace);
  await openSettings(screen, electron);

  await expect(screen.getByRole("combobox", "Agent and account")).toBeVisible();
  await expect(screen.getByRole("combobox", "Default thread mode")).toBeVisible();
  await expect(screen.getByRole("combobox", "Timestamp format")).toBeVisible();

  const stayAwake = screen.getByRole("switch", "Stay awake for remote access");
  await expect(stayAwake).toBeVisible();
  await stayAwake.click();
  await expect(stayAwake).toBeChecked();
  await stayAwake.click();
  await expect(stayAwake).not.toBeChecked();

  await screen.getByRole("button", "Appearance").click();
  await expect(screen.getByRole("main").getByRole("heading", "Appearance")).toBeVisible();
  await expect(screen.getByText("Typography and spacing", { visible: true })).toBeVisible();
  await expect(screen.getByText(/Base font size/, { visible: true })).toBeVisible();
  await expect(screen.getByText(/UI density/, { visible: true })).toBeVisible();
  await expect(screen.getByRole("switch", "Use system UI font")).toBeChecked();
  await screen.getByRole("radio", "Compact").click();
  await expect(screen.getByRole("radio", "Compact")).toBeChecked();
  await screen.getByRole("radio", "Comfortable").click();
  await expect(screen.getByRole("radio", "Comfortable")).toBeChecked();
  await expect(screen.getByRole("spinbutton", "Base font size in pixels")).toHaveValue("13");
  await expect(screen.getByRole("spinbutton", "Terminal font size in pixels")).toHaveValue("12");
  await expect(screen.getByRole("combobox", "Terminal font family")).toBeVisible();

  await screen.getByRole("button", "Chats").click();
  await expect(screen.getByRole("radiogroup", "Follow-up behavior")).toBeVisible();
  await screen.getByRole("radio", "Steer").click();
  await expect(screen.getByRole("radio", "Steer")).toBeChecked();
  await screen.getByRole("radio", "Queue").click();
  await expect(screen.getByRole("radio", "Queue")).toBeChecked();
  await expect(screen.getByRole("radiogroup", "Side chat expiry")).toBeVisible();
  await expect(screen.getByRole("combobox", "Max title words")).toBeVisible();

  await screen.getByRole("button", "Notifications").click();
  const activityToasts = screen.getByRole("switch", "Activity toast notifications");
  await expect(activityToasts).toBeVisible();
  await activityToasts.click();
  await expect(activityToasts).not.toBeChecked();
  await activityToasts.click();
  await expect(activityToasts).toBeChecked();
  await expect(screen.getByRole("switch", "Desktop activity notifications")).toBeVisible();

  await screen.getByRole("button", "Privacy").click();
  const analytics = screen.getByRole("switch", "Share product analytics");
  await expect(analytics).toBeVisible({ timeout: 10_000 });
  await analytics.click();
  await expect(analytics).toBeChecked();
  await analytics.click();
  await expect(analytics).not.toBeChecked();
});
