import { readFileSync } from "node:fs";
import path from "node:path";

import { test, expect } from "./fixtures";
import { createProjectThroughUi, selectComposerModel, sendComposerMessage } from "../support/ui";

const ACP_PROVIDER_MATRIX = [
  {
    kind: "cursor",
    label: "Cursor",
    model: /^Composer 2 Ctrl \d/,
    response: /ACCEPTANCE_CURSOR_RESPONSE/,
  },
  {
    kind: "antigravity",
    label: "Antigravity",
    model: /^Composer 2 Ctrl \d/,
    response: /ACCEPTANCE_ANTIGRAVITY_RESPONSE/,
  },
  {
    kind: "grok",
    label: "Grok",
    model: /^Grok Acceptance Fast Ctrl \d/,
    response: /ACCEPTANCE_GROK_RESPONSE/,
  },
  {
    kind: "droid",
    label: "Droid",
    model: /^Composer 2 Ctrl \d/,
    response: /ACCEPTANCE_DROID_RESPONSE/,
  },
  {
    kind: "devin",
    label: "Devin",
    model: /^Devin Acceptance Ctrl \d/,
    response: /ACCEPTANCE_DEVIN_RESPONSE/,
  },
  {
    kind: "omp",
    label: "Oh My Pi",
    model: /^OMP Acceptance Fast Ctrl \d/,
    response: /ACCEPTANCE_OMP_RESPONSE/,
  },
] as const;

for (const provider of ACP_PROVIDER_MATRIX) {
  test(`runs a completed ${provider.kind} turn through its CLI and ACP protocol double`, async ({
    synara,
    screen,
  }) => {
    const workspace = synara.createGitWorkspace(`${provider.kind}-turn-project`);
    await synara.launch();
    await createProjectThroughUi(screen, workspace);
    const statuses = await synara.refreshProviders();
    const status = statuses.find((entry) => entry.provider === provider.kind);
    expect(status?.status).toBe("ready");

    await selectComposerModel(screen, provider.label, provider.model);
    await sendComposerMessage(screen, `Say hello through ${provider.kind}.`);

    await expect(
      screen.getByRole("main").getByText(provider.response, { visible: true }),
    ).toBeVisible({
      timeout: 25_000,
    });
  });
}

for (const provider of ACP_PROVIDER_MATRIX) {
  test(`preserves interleaved assistant identity around tools for ${provider.kind}`, async ({
    synara,
    screen,
  }) => {
    const workspace = synara.createGitWorkspace(`${provider.kind}-interleaved-project`);
    await synara.launch({
      env: { SYNARA_ACP_EMIT_UPSTREAM_ASSISTANT_MESSAGE_IDS: "1" },
    });
    await createProjectThroughUi(screen, workspace);
    const statuses = await synara.refreshProviders();
    expect(statuses.find((entry) => entry.provider === provider.kind)?.status).toBe("ready");

    await selectComposerModel(screen, provider.label, provider.model);
    await sendComposerMessage(screen, `Interleave text and a tool through ${provider.kind}.`);

    await expect(
      screen.getByRole("main").getByText("before tool after tool", { visible: true, exact: true }),
    ).toBeVisible({
      timeout: 25_000,
    });
    await expect(
      screen.getByRole("main").getByText("separate answer", { visible: true, exact: true }),
    ).toBeVisible({
      timeout: 25_000,
    });
  });

  test(`renders generic tool placeholders for ${provider.kind}`, async ({ synara, screen }) => {
    const workspace = synara.createGitWorkspace(`${provider.kind}-generic-tool-project`);
    await synara.launch({
      env: { SYNARA_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
    });
    await createProjectThroughUi(screen, workspace);
    const statuses = await synara.refreshProviders();
    expect(statuses.find((entry) => entry.provider === provider.kind)?.status).toBe("ready");

    await selectComposerModel(screen, provider.label, provider.model);
    await sendComposerMessage(screen, `Read through a generic tool through ${provider.kind}.`);

    await expect(screen.getByRole("button", /Read 1 line/)).toBeVisible({ timeout: 25_000 });
  });

  test(`cancels a hanging ${provider.kind} turn through the provider interrupt path`, async ({
    synara,
    screen,
  }) => {
    const workspace = synara.createGitWorkspace(`${provider.kind}-cancel-project`);
    await synara.launch({
      env: { SYNARA_ACP_HANG_PROMPT_UNTIL_CANCEL: "1" },
    });
    await createProjectThroughUi(screen, workspace);
    const statuses = await synara.refreshProviders();
    expect(statuses.find((entry) => entry.provider === provider.kind)?.status).toBe("ready");

    await selectComposerModel(screen, provider.label, provider.model);
    await sendComposerMessage(screen, `Hang forever through ${provider.kind}.`);
    await expect(
      screen.getByRole("main").getByText("waiting for cancellation", { visible: true }),
    ).toBeVisible({ timeout: 25_000 });
    await expect(screen.getByRole("button", "Stop generation")).toBeVisible({ timeout: 15_000 });
    await screen.getByRole("button", "Stop generation").click();

    await expect(
      screen
        .getByRole("main")
        .getByText(/Stopped by you after|Interrupted(?: after)?/, { visible: true }),
    ).toBeVisible({
      timeout: 25_000,
    });
    await expect(screen.getByTestId("composer-editor")).toBeEnabled({ timeout: 10_000 });
  });
}

test("applies Cursor model, reasoning, context, and fast-mode controls at the ACP wire boundary", async ({
  synara,
  screen,
}) => {
  const workspace = synara.createGitWorkspace("cursor-config-project");
  await synara.launch();
  await createProjectThroughUi(screen, workspace);
  const statuses = await synara.refreshProviders();
  expect(statuses.find((entry) => entry.provider === "cursor")?.status).toBe("ready");

  await selectComposerModel(screen, "Cursor", /^GPT-5\.4 Star/);
  await screen.getByRole("button", "Change model and reasoning").click();
  await expect(screen.getByRole("searchbox", "Search models")).toBeVisible({ timeout: 15_000 });
  const effort = screen.getByRole("slider", "Reasoning effort").last();
  await expect(effort).toBeVisible({ timeout: 10_000 });
  await effort.press("End");
  const fastMode = screen.getByRole("button", "Fast mode").last();
  await expect(fastMode).toBeVisible({ timeout: 10_000 });
  await fastMode.click();
  const contextRow = screen.getByRole("menuitem", /^Context/).last();
  await expect(contextRow).toBeVisible({ timeout: 10_000 });
  await contextRow.hover();
  const oneMContext = screen.getByRole("menuitemradio", /^1M/);
  await expect(oneMContext).toBeVisible({ timeout: 10_000 });
  await oneMContext.click();
  if (
    await screen
      .getByRole("searchbox", "Search models")
      .isVisible()
      .catch(() => false)
  ) {
    await screen.getByRole("button", "Change model and reasoning").click();
  }

  await sendComposerMessage(screen, "Say hello with configured Cursor traits.");
  await expect(
    screen
      .getByRole("main")
      .getByText(/ACCEPTANCE_CURSOR_RESPONSE/, { visible: true })
      .last(),
  ).toBeVisible({ timeout: 25_000 });

  const requests = readFileSync(path.join(synara.home, "acp-requests.ndjson"), "utf8")
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as { method?: string; params?: { configId?: string; value?: unknown } },
    );
  const configRequests = requests.filter(
    (request) => request.method === "session/set_config_option",
  );
  const hasConfig = (configId: string, value: unknown) =>
    configRequests.some(
      (request) => request.params?.configId === configId && request.params?.value === value,
    );
  expect(hasConfig("model", "gpt-5.4")).toBe(true);
  expect(hasConfig("reasoning", "extra-high")).toBe(true);
  expect(hasConfig("context", "1m")).toBe(true);
  expect(hasConfig("fast", "true")).toBe(true);
});

test("runs a completed Claude turn through the real embedded executable and Anthropic wire protocol", async ({
  synara,
  screen,
}) => {
  const workspace = synara.createGitWorkspace("claude-turn-project");
  await synara.launch();
  await createProjectThroughUi(screen, workspace);
  const statuses = await synara.refreshProviders();
  expect(statuses.find((entry) => entry.provider === "claudeAgent")?.status).toBe("ready");

  await selectComposerModel(screen, "Claude", /^Claude Sonnet 5 Star/);
  await sendComposerMessage(screen, "Say hello through Claude.");

  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_CLAUDE_RESPONSE/, { visible: true }),
  ).toBeVisible({ timeout: 30_000 });
});

test("runs a completed OpenCode turn through the real CLI server and OpenAI-compatible backend", async ({
  synara,
  screen,
}) => {
  const workspace = synara.createGitWorkspace("opencode-turn-project");
  await synara.launch();
  await createProjectThroughUi(screen, workspace);
  const statuses = await synara.refreshProviders();
  expect(statuses.find((entry) => entry.provider === "opencode")?.status).toBe("ready");

  await selectComposerModel(screen, "OpenCode", /^Acceptance Fast/);
  await sendComposerMessage(screen, "Say hello through OpenCode.");

  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_OPENCODE_RESPONSE/, { visible: true }),
  ).toBeVisible({ timeout: 30_000 });
});

test("runs a completed Pi turn through the real embedded SDK and custom OpenAI-compatible model", async ({
  synara,
  screen,
}) => {
  const workspace = synara.createGitWorkspace("pi-turn-project");
  await synara.launch();
  await createProjectThroughUi(screen, workspace);
  const statuses = await synara.refreshProviders();
  expect(statuses.find((entry) => entry.provider === "pi")?.status).toBe("ready");

  await selectComposerModel(screen, "Pi", /^Acceptance Fast/);
  await sendComposerMessage(screen, "Say hello through Pi.");

  await expect(
    screen.getByRole("main").getByText(/ACCEPTANCE_PI_RESPONSE|ACCEPTANCE_OPENCODE_RESPONSE/, {
      visible: true,
    }),
  ).toBeVisible({ timeout: 30_000 });
});
