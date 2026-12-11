import { defineConfig } from "e2e";
import { electron } from "@e2e-dev/electron";

export default defineConfig({
  projectId: "synara-acceptance",
  tests: ["tests/**/*.e2e.ts"],
  timeout: 180_000,
  launchTimeout: 120_000,
  actionTimeout: 20_000,
  assertionTimeout: 15_000,
  workers: 1,
  fullyParallel: true,
  output: ".e2e",
  trace: "retain-on-failure",
  targets: [
    {
      name: "electron",
      engine: electron({
        cwd: "../desktop",
        env: {
          SYNARA_DESKTOP_FLAVOR: "development",
          SYNARA_SOURCE_DESKTOP_BUILD_MARKER: "synara-source-desktop-build-v2",
          SYNARA_NO_BROWSER: "1",
          SYNARA_ACCOUNT_ISSUER: "",
        },
      }),
      app: {
        appPath: "../desktop",
        launchArguments: ["--no-update-check", "--disable-background-timer-throttling"],
      },
    },
  ],
});
