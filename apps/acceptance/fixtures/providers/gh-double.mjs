#!/usr/bin/env node
// Stateful-enough GitHub CLI acceptance double. It implements the executable
// boundary Synara actually uses (`gh` subprocesses) with deterministic empty
// repository/inbox state and a call log. It is deliberately conservative:
// unknown commands succeed with empty output rather than improvising effects.
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const home = process.env.HOME ?? process.cwd();
const statePath = path.join(home, "gh-double-state.json");
const logPath = path.join(home, "gh-double-calls.jsonl");
const now = new Date().toISOString();
const readState = () => {
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return {
      nextPrNumber: 102,
      pullRequests: [
        {
          number: 101,
          title: "Acceptance seeded pull request",
          headRefName: "acceptance-seeded-branch",
          url: "https://github.com/example-org/sample-repo/pull/101",
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
  }
};
const writeState = (state) => fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
const record = (kind, extra = {}) => {
  try {
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({ at: now, kind, args, cwd: process.cwd(), ...extra })}\n`,
    );
  } catch {}
};

record("call");

if (args.includes("--version") || args[0] === "--version") {
  console.log("gh version 2.78.0-acceptance");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "status") {
  console.log("github.com");
  console.log("  ✓ Logged in to github.com as acceptance-user");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "token") {
  console.log("acceptance-github-token");
  process.exit(0);
}

if (args[0] === "api" && args[1] === "user") {
  console.log(JSON.stringify({ login: "acceptance-user", id: 1, type: "User" }));
  process.exit(0);
}

if (args[0] === "api" && args[1] === "graphql") {
  const queryArg = args.find((arg) => arg.startsWith("query=")) ?? "";
  if (queryArg.includes("reviewThreads")) {
    console.log(
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      }),
    );
    process.exit(0);
  }
  if (queryArg.includes("stackEntry") && queryArg.includes("entries(first")) {
    console.log(
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              stackEntry: null,
              stack: null,
            },
          },
        },
      }),
    );
    process.exit(0);
  }
  const state = readState();
  const nodes = state.pullRequests.map((pr) => ({
    __typename: "PullRequest",
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state: "OPEN",
    stateReason: null,
    isDraft: false,
    additions: 12,
    deletions: 2,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    closedAt: null,
    mergedAt: null,
    headRefName: pr.headRefName,
    baseRefName: "main",
    reviewDecision: null,
    mergeable: "MERGEABLE",
    author: {
      __typename: "User",
      login: "acceptance-user",
      avatarUrl: null,
      url: null,
      name: null,
    },
    reviewRequests: { nodes: [] },
    labels: { nodes: [] },
    assignees: { nodes: [] },
    comments: { totalCount: 0 },
  }));
  console.log(
    JSON.stringify({
      data: {
        viewer: { login: "acceptance-user" },
        rateLimit: {
          cost: 5,
          remaining: 4990,
          resetAt: new Date(Date.now() + 3600_000).toISOString(),
        },
        repository: {
          pullRequests: { totalCount: nodes.length, nodes },
          issues: { totalCount: 0, nodes: [] },
        },
        mine: { issueCount: nodes.length, nodes },
        reviewRequested: {
          issueCount: nodes.length,
          nodes: nodes.map((pr) => ({ number: pr.number })),
        },
      },
    }),
  );
  process.exit(0);
}

if (args[0] === "repo" && args[1] === "view") {
  const jqIndex = args.indexOf("--jq");
  if (jqIndex >= 0 && args[jqIndex + 1]?.includes("defaultBranchRef")) {
    console.log("main");
  } else {
    console.log(
      JSON.stringify({
        nameWithOwner: "example-org/sample-repo",
        url: "https://github.com/example-org/sample-repo",
        sshUrl: "git@github.com:example-org/sample-repo.git",
        defaultBranchRef: { name: "main" },
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        deleteBranchOnMerge: false,
      }),
    );
  }
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "list") {
  const state = readState();
  const summaries = state.pullRequests.map((pr) => ({
    number: pr.number,
    title: pr.title,
    url: pr.url,
    baseRefName: "main",
    headRefName: pr.headRefName,
    state: "OPEN",
    mergedAt: null,
    isDraft: false,
    mergeable: "MERGEABLE",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    isCrossRepository: false,
    headRepository: { nameWithOwner: "example-org/sample-repo" },
    headRepositoryOwner: { login: "example-org" },
    updatedAt: pr.updatedAt,
  }));
  console.log(JSON.stringify(summaries));
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "create") {
  const state = readState();
  const number = state.nextPrNumber++;
  const titleIndex = args.indexOf("--title");
  const headIndex = args.indexOf("--head");
  const title = titleIndex >= 0 ? args[titleIndex + 1] : "Acceptance pull request";
  const headRefName = headIndex >= 0 ? args[headIndex + 1] : "acceptance-branch";
  const pr = {
    number,
    title,
    headRefName,
    url: `https://github.com/example-org/sample-repo/pull/${number}`,
    createdAt: now,
    updatedAt: now,
  };
  state.pullRequests.push(pr);
  writeState(state);
  record("pr-create", { number, title, headRefName });
  console.log(pr.url);
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "view") {
  const state = readState();
  const reference = args[2];
  const pr = state.pullRequests.find(
    (candidate) =>
      String(candidate.number) === String(reference) ||
      candidate.url === reference ||
      candidate.headRefName === reference,
  ) ??
    state.pullRequests[0] ?? {
      number: 101,
      title: "Acceptance pull request",
      headRefName: "acceptance-branch",
      url: "https://github.com/example-org/sample-repo/pull/101",
      updatedAt: now,
    };
  console.log(
    JSON.stringify({
      number: pr.number,
      title: pr.title,
      url: pr.url,
      baseRefName: "main",
      headRefName: pr.headRefName,
      state: "OPEN",
      mergedAt: null,
      isDraft: false,
      mergeable: "MERGEABLE",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      isCrossRepository: false,
      headRepository: { nameWithOwner: "example-org/sample-repo" },
      headRepositoryOwner: { login: "example-org" },
      author: { login: "acceptance-user", avatarUrl: null, url: null, name: null },
      createdAt: pr.createdAt ?? now,
      updatedAt: pr.updatedAt,
      closedAt: null,
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      reviewRequests: [],
      reviews: [],
      comments: [],
      labels: [],
      maintainerCanModify: true,
      body: "Acceptance pull request body.",
      commits: [
        {
          oid: "0123456789abcdef0123456789abcdef01234567",
          messageHeadline: "Acceptance seeded change",
          messageBody: "",
          committedDate: pr.updatedAt,
          authors: [
            { name: "Acceptance User", email: "acceptance@example.com", login: "acceptance-user" },
          ],
        },
      ],
      headRefOid: "0123456789abcdef0123456789abcdef01234567",
      statusCheckRollup: [],
    }),
  );
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "diff") {
  console.log(
    [
      "diff --git a/README.md b/README.md",
      "index 3b18e51..9b74e7a 100644",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1,2 @@",
      " # sample",
      "+Acceptance seeded change",
      "",
    ].join("\n"),
  );
  process.exit(0);
}
if (
  args[0] === "pr" &&
  ["comment", "checkout", "update-branch", "merge", "close", "reopen", "ready"].includes(args[1])
) {
  record(`pr-${args[1]}`);
  process.exit(0);
}
if (args[0] === "issue" && args[1] === "list") {
  console.log("[]");
  process.exit(0);
}
if (args[0] === "issue" && ["comment", "view", "create", "close"].includes(args[1])) {
  record(`issue-${args[1]}`);
  if (args[1] === "view") console.log("{}");
  process.exit(0);
}
if (args[0] === "api") {
  record("api-generic");
  console.log("{}");
  process.exit(0);
}

record("unsupported");
process.exit(0);
