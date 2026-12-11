import { test, expect } from "./fixtures";
import { createProjectThroughUi, sendComposerMessage } from "../support/ui";

test("creates a real local git project through the desktop UI", async ({ synara, screen }) => {
  const workspace = synara.createGitWorkspace("acceptance-project");
  await synara.launch();

  await createProjectThroughUi(screen, workspace);

  await expect(screen.getByRole("button", "acceptance-project")).toBeVisible();
});

test("runs a completed Codex turn through the real adapter and transcript", async ({
  synara,
  screen,
}) => {
  const workspace = synara.createGitWorkspace("codex-turn-project");
  synara.finishCodexTurns();
  await synara.launch();
  await createProjectThroughUi(screen, workspace);

  await sendComposerMessage(screen, "Say hello from the acceptance fixture.");

  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_CODEX_RESPONSE/, { visible: true }),
  ).toBeVisible({
    timeout: 20_000,
  });
});
