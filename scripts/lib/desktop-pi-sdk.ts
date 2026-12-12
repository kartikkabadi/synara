// Stage the in-process SDK as shared ESM chunks. The npm CLI instead ships the
// pinned packages and resolves the same imports through its own package.json.
import { copyFile, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "rolldown";

export async function stageDesktopPiSdk(stageAppDir: string) {
  const dir = join(stageAppDir, "apps/server/pi");
  const agent = "@earendil-works/pi-coding-agent";
  const ai = "@earendil-works/pi-ai";
  const agentRoot = join(stageAppDir, "node_modules", agent);
  const { output } = await build({
    // Resolve pi-ai from the agent itself so even a nested installation shares
    // one credential store implementation and provider registry.
    cwd: await realpath(agentRoot),
    platform: "node",
    input: {
      "pi-coding-agent": agent,
      "pi-ai": ai,
      "pi-ai/compat": `${ai}/compat`,
    },
    external: [
      // Shared with the rest of the server.
      "undici",
      "yaml",
      "ws",
      // Only reached by other providers, extensions or optional image processing.
      "@google/genai",
      "@aws-sdk/client-bedrock-runtime",
      "@smithy/node-http-handler",
      /^jiti(?:\/|$)/u,
      "quickjs-wasi",
      "@silvia-odwyer/photon-node",
    ],
    output: {
      dir,
      format: "esm",
      minify: true,
      comments: { legal: true },
    },
  });
  // Keep the notices that would otherwise be left behind in node_modules.
  const roots = new Set<string>();
  for (const chunk of output) {
    if (chunk.type !== "chunk") continue;
    for (const id of chunk.moduleIds) {
      const root = id.match(/^(.+[/\\]node_modules[/\\](?:@[^/\\]+[/\\])?[^/\\]+)[/\\]/u)?.[1];
      if (root) roots.add(root);
    }
  }
  const notices: string[] = [];
  for (const root of roots) {
    const { name, version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    for (const file of await readdir(root)) {
      if (/^(?:licen[cs]e|notice|copying)(?:[.-].*)?$/iu.test(file)) {
        notices.push(name + "@" + version + "\n" + (await readFile(join(root, file), "utf8")));
      }
    }
  }
  await writeFile(join(dir, "THIRD-PARTY-NOTICES.txt"), notices.toSorted().join("\n\n"));

  // Pi reads its own manifest and themes relative to the JS module.
  await copyFile(join(agentRoot, "package.json"), join(dir, "package.json"));
  const themes = "dist/modes/interactive/theme";
  await mkdir(join(dir, themes), { recursive: true });
  for (const theme of ["light.json", "dark.json"]) {
    await copyFile(join(agentRoot, themes, theme), join(dir, themes, theme));
  }
  return {
    imports: { "#synara-pi/*": "./apps/server/pi/*.js" },
    packages: new Set([agent, ai]),
  };
}
