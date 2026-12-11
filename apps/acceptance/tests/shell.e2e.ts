import assert from "node:assert/strict";
import { test, expect } from "./fixtures";

test("cold launches the production desktop shell in an isolated home", async ({
  synara,
  electron,
}) => {
  await synara.launch();

  await expect(electron).toHaveTitle(/Synara/i);
  await expect(electron.locator("body")).toBeVisible();
  await expect(electron).toHaveURL(/^synara:\/\/app\//);
});

test("keeps isolated state out of the operator home", async ({ synara, electron }) => {
  await synara.launch();

  const paths = await electron.evaluate((electron) => ({
    appPath: electron.app.getAppPath(),
    userData: electron.app.getPath("userData"),
    home: electron.app.getPath("home"),
  }));

  assert.equal(paths.home, synara.home);
  assert.equal(paths.userData, `${synara.home}/electron-user-data`);
});
