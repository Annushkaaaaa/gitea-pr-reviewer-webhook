import test from "node:test";
import assert from "node:assert/strict";
import { reviewPullRequest } from "../src/reviewer.js";

const config = {
  targetBranch: "develop",
  fallbackRequiredApprovals: 1,
  requestChangesMessage: "В проекте найдены feature-версии пакетов",
  codeChangedAfterApprovalMessage: "Найдены изменения в коде. Требуется повторная проверка",
  nonCodeComment: "Найдены изменения файлов конфигурации или других no-code файлов. Проверьте, ожидаемые ли это изменения",
  featurePackageComment:
    "В проекте найдены feature-версии пакетов",
  packageFixApprovalMessage:
    "Версии пакетов изменены на стабильные",
  autoApprovalMessage:
    "Блокирующих изменений не найдено",
};

const basePayload = {
  action: "synchronized",
  before: "before",
  after: "after",
  pull_request: {
    number: 1,
    base: { ref: "develop" },
    head: { sha: "after", ref: "feature/pr" },
  },
  repository: {
    name: "repo",
    owner: { login: "owner" },
  },
};

test("given actual approvals, when config/no-code file changes, then webhook leaves COMMENT without request changes", async () => {
  const { result, review } = await runScenario({
    files: [{ filename: "app.settings.json" }],
    reviews: [approvedAt("reviewer", "2026-06-21T12:00:00Z")],
    compareFiles: [{ filename: "app.settings.json" }],
  });

  assert.equal(result.event, "COMMENT");
  assert.equal(review.event, "COMMENT");
  assert.equal(review.comments.length, 1);
  assert.equal(review.comments[0].path, "app.settings.json");
});

test("given actual approvals, when csproj package version becomes feature, then webhook comments package line and REQUEST_CHANGES", async () => {
  const { result, review } = await runScenario({
    files: [{ filename: "Project.csproj" }],
    reviews: [approvedAt("reviewer", "2026-06-21T12:00:00Z")],
    compareFiles: [{ filename: "Project.csproj" }],
    rawFiles: {
      "Project.csproj@after": csproj('Version="1.2.0-feature"'),
    },
  });

  assert.equal(result.event, "REQUEST_CHANGES");
  assert.equal(review.event, "REQUEST_CHANGES");
  assert.equal(review.body, config.requestChangesMessage);
  assert.equal(review.comments[0].path, "Project.csproj");
  assert.equal(review.comments[0].body, config.featurePackageComment);
});

test("given actual approvals, when csproj package version changes from feature to develop, then webhook APPROVES", async () => {
  const { result, review } = await runScenario({
    files: [{ filename: "Project.csproj" }],
    reviews: [approvedAt("reviewer", "2026-06-21T12:00:00Z")],
    compareFiles: [{ filename: "Project.csproj" }],
    rawFiles: {
      "Project.csproj@before": csproj('Version="1.2.0-feature"'),
      "Project.csproj@after": csproj('Version="1.2.0-develop"'),
    },
  });

  assert.equal(result.event, "APPROVED");
  assert.equal(review.event, "APPROVED");
  assert.equal(review.body, config.packageFixApprovalMessage);
});

test("given actual approvals, when csproj package version changes from feature to stable semver, then webhook APPROVES", async () => {
  const { result, review } = await runScenario({
    files: [{ filename: "Project.csproj" }],
    reviews: [approvedAt("reviewer", "2026-06-21T12:00:00Z")],
    compareFiles: [{ filename: "Project.csproj" }],
    rawFiles: {
      "Project.csproj@before": csproj('Version="1.2.0-feature"'),
      "Project.csproj@after": csproj('Version="1.2.0"'),
    },
  });

  assert.equal(result.event, "APPROVED");
  assert.equal(review.event, "APPROVED");
});

test("given Gitea compare response has no files, when commit details include feature-to-stable csproj change, then webhook APPROVES", async () => {
  const { result, review } = await runScenario({
    files: [{ filename: "Project.csproj" }],
    reviews: [approvedAt("reviewer", "2026-06-21T12:00:00Z")],
    compareFiles: [],
    commitFilesBySha: {
      after: [{ filename: "Project.csproj" }],
    },
    rawFiles: {
      "Project.csproj@before": csproj('Version="1.2.0-feature"'),
      "Project.csproj@after": csproj('Version="1.2.0"'),
    },
  });

  assert.equal(result.event, "APPROVED");
  assert.equal(review.event, "APPROVED");
});


test("given actual approvals, when code file changes, then webhook REQUEST_CHANGES for repeat review", async () => {
  const { result, review } = await runScenario({
    files: [{ filename: "Program.cs" }],
    reviews: [approvedAt("reviewer", "2026-06-21T12:00:00Z")],
    compareFiles: [{ filename: "Program.cs" }],
  });

  assert.equal(result.event, "REQUEST_CHANGES");
  assert.equal(review.event, "REQUEST_CHANGES");
  assert.equal(review.body, config.codeChangedAfterApprovalMessage);
});

test("given earlier request changes, when fresh approval quorum arrives and no later changes exist, then webhook APPROVES", async () => {
  const payload = {
    ...basePayload,
    action: "reviewed",
    before: undefined,
    after: undefined,
    review: {
      state: "APPROVED",
      user: { login: "reviewer" },
      submitted_at: "2026-06-21T13:00:00Z",
      body: "",
    },
  };
  const { result, review } = await runScenario({
    payload,
    files: [{ filename: "Program.cs" }],
    reviews: [
      requestChangesAt("bot", "2026-06-21T12:00:00Z"),
      approvedAt("reviewer", "2026-06-21T13:00:00Z"),
    ],
    commits: [{ sha: "code", created: "2026-06-21T11:50:00Z" }],
  });

  assert.equal(result.event, "APPROVED");
  assert.equal(review.event, "APPROVED");
  assert.equal(review.body, config.autoApprovalMessage);
});

test("given webhook receives its own automation review event, then it skips processing to avoid loops", async () => {
  const payload = {
    ...basePayload,
    action: "reviewed",
    before: undefined,
    after: undefined,
    review: {
      state: "APPROVED",
      user: { login: "bot" },
      submitted_at: "2026-06-21T13:00:00Z",
      body: config.autoApprovalMessage,
    },
  };

  const { result, reviewsCreated } = await runScenario({
    payload,
    files: [],
    reviews: [approvedAt("bot", "2026-06-21T13:00:00Z")],
  });

  assert.equal(result.skipped, true);
  assert.equal(reviewsCreated.length, 0);
});

test("given automation approval already exists after checkpoint, when another approval event arrives, then webhook does not approve again", async () => {
  const payload = {
    ...basePayload,
    action: "reviewed",
    before: undefined,
    after: undefined,
    review: {
      state: "APPROVED",
      user: { login: "reviewer" },
      submitted_at: "2026-06-21T13:00:00Z",
      body: "",
    },
  };
  const { result, reviewsCreated } = await runScenario({
    payload,
    files: [],
    reviews: [
      approvedAt("reviewer", "2026-06-21T13:00:00Z"),
      {
        user: { login: "bot" },
        state: "APPROVED",
        submitted_at: "2026-06-21T13:00:05Z",
        body: config.autoApprovalMessage,
      },
    ],
  });

  assert.equal(result.reviewed, false);
  assert.equal(reviewsCreated.length, 0);
});

async function runScenario({
  payload = basePayload,
  files,
  reviews,
  compareFiles = [],
  commits = [],
  commitFilesBySha = {},
  rawFiles = {},
}) {
  const reviewsCreated = [];
  const gitea = {
    getPullFiles: async () => files,
    getBranchProtection: async () => ({ required_approvals: 1 }),
    getPullReviews: async () => reviews,
    compareCommits: async () => ({ files: compareFiles }),
    getPullCommits: async () => commits,
    getCommit: async (_owner, _repo, sha) => ({ files: commitFilesBySha[sha] || [] }),
    getRawFile: async (_owner, _repo, path, ref) => rawFiles[`${path}@${ref}`] || "",
    createPullReview: async (_owner, _repo, _index, review) => reviewsCreated.push(review),
    createPullComment: async () => {},
  };

  const result = await reviewPullRequest({
    gitea,
    config,
    payload,
    logger: { info() {}, warn() {} },
  });

  return { result, review: reviewsCreated.at(-1), reviewsCreated };
}

function approvedAt(user, submittedAt) {
  return { user: { login: user }, state: "APPROVED", submitted_at: submittedAt };
}

function requestChangesAt(user, submittedAt) {
  return { user: { login: user }, state: "REQUEST_CHANGES", submitted_at: submittedAt };
}

function csproj(versionAttribute) {
  return [
    '<Project Sdk="Microsoft.NET.Sdk">',
    "  <ItemGroup>",
    `    <PackageReference Include="Lib" ${versionAttribute} />`,
    "  </ItemGroup>",
    "</Project>",
  ].join("\n");
}
