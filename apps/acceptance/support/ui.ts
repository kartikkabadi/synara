import { expect } from "e2e";
import type { Screen } from "@e2e-dev/core";
import path from "node:path";

export async function createProjectThroughUi(
  screen: Screen,
  workspacePath: string,
): Promise<string> {
  const projectName = path.basename(workspacePath);
  await screen.getByRole("button", "Add project").click();
  await expect(screen.getByRole("dialog", "Create project")).toBeVisible();
  await screen.getByLabel("Project folder path").fill(workspacePath);
  const autocompleteOption = screen.getByRole("option").first();
  await expect(autocompleteOption)
    .toBeVisible({ timeout: 20_000 })
    .catch(() => undefined);
  await screen.getByLabel("Project folder path").press("Escape");
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (!(await autocompleteOption.isVisible().catch(() => false))) break;
    await screen.getByLabel("Project folder path").press("Escape");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const createButton = screen.getByRole("button", "Create project", { exact: true });
  await expect(createButton).toBeVisible({ timeout: 30_000 });
  await expect(createButton).toBeEnabled({ timeout: 30_000 });
  await createButton.click();
  await expect(screen.getByRole("dialog", "Create project")).not.toBeVisible({ timeout: 15_000 });
  await expect(screen.getByRole("button", projectName)).toBeVisible();
  return projectName;
}

export async function selectComposerModel(
  screen: Screen,
  providerLabel: string,
  modelName: RegExp,
): Promise<void> {
  await screen.getByRole("button", "Change model and reasoning").click();
  const search = screen.getByRole("searchbox", "Search models");
  await expect(search).toBeVisible();
  await screen.getByRole("tab", providerLabel).click();
  const model = screen.getByRole("menuitem", modelName);
  await expect(model).toBeVisible({ timeout: 15_000 });
  await model.click();
  const loadingModels = screen.getByText("Loading models", { visible: true });
  if (await loadingModels.isVisible().catch(() => false)) {
    await expect(loadingModels).not.toBeVisible({ timeout: 15_000 });
  }
  if (await search.isVisible().catch(() => false)) {
    await screen.getByRole("button", "Change model and reasoning").click();
  }
}

export async function sendComposerMessage(screen: Screen, prompt: string): Promise<void> {
  await screen.getByTestId("composer-editor").click();
  await screen.getByTestId("composer-editor").fill(prompt);
  await expect(screen.getByRole("button", "Send message")).toBeEnabled();
  await screen.getByRole("button", "Send message").click();
}
