import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { test, expect } from "./fixtures";
import { createProjectThroughUi } from "../support/ui";

test("loads the code-review inbox through a deterministic GitHub CLI boundary", async ({
  synara,
  screen,
}) => {
  const workspace = synara.createGitWorkspace("github-inbox-project");
  execFileSync(
    "git",
    ["remote", "add", "origin", "https://github.com/example-org/sample-repo.git"],
    {
      cwd: workspace,
    },
  );
  await synara.launch();
  await createProjectThroughUi(screen, workspace);

  await expect(screen.getByTestId("composer-editor")).toBeVisible({ timeout: 15_000 });
  await screen.getByRole("button", /^Code review/).click();
  await expect(screen.getByLabel("Search pull requests and issues")).toBeVisible({
    timeout: 15_000,
  });
  await expect(screen.getByText(/Acceptance seeded pull request/, { visible: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(screen.getByRole("radiogroup", "Kind")).toBeVisible();
  await expect(screen.getByRole("button", /Filter/)).toBeVisible();

  await screen.getByLabel("Search pull requests and issues").fill("missing-pull-request");
  await expect(
    screen.getByText(/No pull requests and issues found/, { visible: true }),
  ).toBeVisible({
    timeout: 10_000,
  });
  await screen.getByLabel("Search pull requests and issues").fill("");
  await screen.getByText(/Acceptance seeded pull request/, { visible: true }).click();
  await expect(screen.getByRole("heading", "Acceptance seeded pull request")).toBeVisible({
    timeout: 15_000,
  });
  await expect(screen.getByRole("region", "Item details")).toBeVisible();
  await expect(screen.getByRole("button", "Merge", { exact: true })).toBeVisible();
  await screen.getByRole("button", "More actions").click();
  await expect(screen.getByRole("menuitemradio", "Squash")).toBeVisible({ timeout: 10_000 });
  await expect(screen.getByRole("menuitem", "Close pull request")).toBeVisible();

  const ghLogPath = path.join(synara.home, "gh-double-calls.jsonl");
  expect(existsSync(ghLogPath)).toBe(true);
  const calls = readFileSync(ghLogPath, "utf8");
  expect(calls).toContain('"api","graphql"');
});
