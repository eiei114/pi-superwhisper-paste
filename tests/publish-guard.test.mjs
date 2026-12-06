import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { formatResult, scanWorkflowsDir } from "../scripts/check-no-npm-token.mjs";

async function withTempWorkflows(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-publish-guard-"));
  const workflowsDir = path.join(root, ".github", "workflows");
  await mkdir(workflowsDir, { recursive: true });
  try {
    return await run(workflowsDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("publish guard passes when workflow files contain no npm token references", async () => {
  await withTempWorkflows(async (workflowsDir) => {
    await writeFile(
      path.join(workflowsDir, "publish.yml"),
      [
        "name: Publish",
        "jobs:",
        "  publish:",
        "    steps:",
        "      - run: npm publish --provenance --access public",
        "",
      ].join("\n"),
      "utf8",
    );

    const result = await scanWorkflowsDir(workflowsDir);
    assert.equal(result.ok, true);
    assert.equal(result.scannedFiles, 1);
    assert.deepEqual(result.matches, []);
    assert.match(formatResult(result), /publish:guard ok/);
  });
});

test("publish guard fails when a workflow file contains NPM_TOKEN", async () => {
  await withTempWorkflows(async (workflowsDir) => {
    await writeFile(
      path.join(workflowsDir, "publish.yml"),
      "env:\n  NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n",
      "utf8",
    );

    const result = await scanWorkflowsDir(workflowsDir);
    assert.equal(result.ok, false);
    assert.equal(result.scannedFiles, 1);
    assert.equal(result.matches[0].name, "publish.yml");
    assert.equal(result.matches[0].pattern, "secrets.NPM_TOKEN");
    assert.match(formatResult(result), /publish:guard failed/);
    assert.match(formatResult(result), /publish\.yml/);
    assert.match(formatResult(result), /secrets\.NPM_TOKEN/);
  });
});

test("publish guard fails when a workflow file contains NODE_AUTH_TOKEN", async () => {
  await withTempWorkflows(async (workflowsDir) => {
    await writeFile(
      path.join(workflowsDir, "ci.yaml"),
      "run: npm publish\n" + "env:\n  NODE_AUTH_TOKEN: something\n",
      "utf8",
    );

    const result = await scanWorkflowsDir(workflowsDir);
    assert.equal(result.ok, false);
    assert.equal(result.matches[0].name, "ci.yaml");
    assert.equal(result.matches[0].pattern, "NODE_AUTH_TOKEN");
  });
});

test("publish guard ignores non-workflow files", async () => {
  await withTempWorkflows(async (workflowsDir) => {
    await writeFile(path.join(workflowsDir, "notes.txt"), "NPM_TOKEN=abc\n", "utf8");
    await writeFile(path.join(workflowsDir, "ci.yml"), "name: CI\n", "utf8");

    const result = await scanWorkflowsDir(workflowsDir);
    assert.equal(result.ok, true);
    assert.equal(result.scannedFiles, 1);
  });
});
