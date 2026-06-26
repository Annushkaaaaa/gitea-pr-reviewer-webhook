import test from "node:test";
import assert from "node:assert/strict";
import {
  findFeaturePackageLines,
  findFeaturePackageLinesInContent,
  firstAddedLine,
  hasFeatureToAllowedPackageVersionChange,
  isConfigLikeFile,
  isCsFile,
  isCsprojFile,
  isNonCodeFile,
} from "../src/diff.js";

test("classifies .cs as code and .csproj as special package file", () => {
  assert.equal(isCsFile("src/App.cs"), true);
  assert.equal(isNonCodeFile("src/App.cs"), false);
  assert.equal(isCsprojFile("src/App.csproj"), true);
  assert.equal(isNonCodeFile("src/App.csproj"), false);
});

test("classifies config-like files but excludes .cs files containing config", () => {
  assert.equal(isConfigLikeFile("appsettings.json"), true);
  assert.equal(isConfigLikeFile("deploy/config.yaml"), true);
  assert.equal(isConfigLikeFile("Dockerfile"), true);
  assert.equal(isConfigLikeFile("src/ConfigService.cs"), false);
});

test("finds first added line in unified diff", () => {
  const patch = [
    "@@ -10,2 +10,3 @@",
    " unchanged",
    "+added",
    " unchanged again",
  ].join("\n");

  assert.equal(firstAddedLine(patch), 11);
});

test("detects feature package versions in csproj patches", () => {
  const patch = [
    "@@ -1,2 +1,3 @@",
    ' <PackageReference Include="Stable" Version="1.2.3" />',
    '+<PackageReference Include="Lib" Version="1.2.3-feature-abc" />',
    "+<Version>2.0.0-feature-x</Version>",
  ].join("\n");

  assert.deepEqual(
    findFeaturePackageLines(patch).map((item) => item.line),
    [2, 3],
  );
});

test("detects feature package version changed to develop or stable", () => {
  const developPatch = [
    "@@ -1,1 +1,1 @@",
    '-<PackageReference Include="Lib" Version="1.2.3-feature-abc" />',
    '+<PackageReference Include="Lib" Version="1.2.3-develop" />',
  ].join("\n");

  const stablePatch = [
    "@@ -1,1 +1,1 @@",
    "-<Version>1.2.3-feature-abc</Version>",
    "+<Version>1.22.2</Version>",
  ].join("\n");

  assert.equal(hasFeatureToAllowedPackageVersionChange(developPatch), true);
  assert.equal(hasFeatureToAllowedPackageVersionChange(stablePatch), true);
});

import { analyzeFiles } from "../src/reviewer.js";

test("analyzeFiles comments non-code files even when Gitea omits patch", () => {
  const result = analyzeFiles([{ filename: "appsettings.json" }], {
    nonCodeComment: "non-code",
    featurePackageComment: "feature",
  });

  assert.equal(result.comments.length, 1);
  assert.equal(result.comments[0].path, "appsettings.json");
  assert.equal(result.comments[0].new_position, 1);
});

import { analyzeApprovals, analyzeChangedFiles } from "../src/reviewer.js";

test("approvals after latest request changes create a fresh checkpoint", async () => {
  const reviews = [
    { user: { login: "a" }, state: "APPROVED", submitted_at: "2026-06-21T10:00:00Z" },
    { user: { login: "b" }, state: "REQUEST_CHANGES", submitted_at: "2026-06-21T11:00:00Z" },
    { user: { login: "c" }, state: "APPROVED", submitted_at: "2026-06-21T12:00:00Z" },
  ];
  const gitea = { getPullReviews: async () => reviews };

  const state = await analyzeApprovals(gitea, "owner", "repo", 1, 1);

  assert.equal(state.hasRequiredApprovals, true);
  assert.equal(state.approvedAt.toISOString(), "2026-06-21T12:00:00.000Z");
  assert.equal(state.latestRequestChangesAt.toISOString(), "2026-06-21T11:00:00.000Z");
});

test("approvals before latest request changes do not count", async () => {
  const reviews = [
    { user: { login: "a" }, state: "APPROVED", submitted_at: "2026-06-21T10:00:00Z" },
    { user: { login: "b" }, state: "REJECTED", submitted_at: "2026-06-21T11:00:00Z" },
  ];
  const gitea = { getPullReviews: async () => reviews };

  const state = await analyzeApprovals(gitea, "owner", "repo", 1, 1);

  assert.equal(state.hasRequiredApprovals, false);
  assert.equal(state.approvedAt, null);
});

test("post-approval changed file analysis requests changes for new code only", () => {
  const result = analyzeChangedFiles([{ filename: "Program.cs", patch: "@@ -1,1 +1,1 @@\n+Console.WriteLine(1);" }]);

  assert.equal(result.hasCodeChanges, true);
  assert.equal(result.comments.length, 1);
  assert.equal(result.comments[0].path, "Program.cs");
});


test("detects feature package versions in raw csproj content", () => {
  const content = [
    "<Project>",
    "  <ItemGroup>",
    "    <PackageReference Include=\"Lib\" VersionOverride=\"1.2.3-feature-pr\" />",
    "  </ItemGroup>",
    "</Project>",
  ].join("\n");

  const lines = findFeaturePackageLinesInContent(content);

  assert.equal(lines.length, 1);
  assert.equal(lines[0].line, 3);
});

test("detects feature package version attributes in csproj patches", () => {
  const patch = [
    "@@ -1,1 +1,1 @@",
    "+<PackageReference Include=\"Lib\" VersionOverride=\"1.2.3-feature-pr\" />",
  ].join("\n");

  const lines = findFeaturePackageLines(patch);

  assert.equal(lines.length, 1);
  assert.equal(lines[0].line, 1);
});


test("comment reviews do not clear previous approvals", async () => {
  const reviews = [
    { user: { login: "bot" }, state: "REQUEST_CHANGES", submitted_at: "2026-06-21T11:00:00Z" },
    { user: { login: "bot" }, state: "APPROVED", submitted_at: "2026-06-21T12:00:00Z" },
    { user: { login: "bot" }, state: "COMMENT", submitted_at: "2026-06-21T13:00:00Z" },
  ];
  const gitea = { getPullReviews: async () => reviews };

  const state = await analyzeApprovals(gitea, "owner", "repo", 1, 1);

  assert.equal(state.hasRequiredApprovals, true);
  assert.equal(state.approvedAt.toISOString(), "2026-06-21T12:00:00.000Z");
});
