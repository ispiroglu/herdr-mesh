import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  createWorktree,
  listWorktrees,
  parseWorktreePorcelain,
  removeWorktree,
  worktreeTools,
} from "../src/tools/worktree.js";
import { resetBinCache, resetRuntimeCache } from "../src/runtime.js";

const exec = promisify(execFile);

async function makeRepo(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "mesh-wt-")));
  await exec("git", ["init", "-q", "-b", "main", dir]);
  await writeFile(path.join(dir, "README.md"), "hello\n");
  await exec("git", ["-C", dir, "add", "."]);
  await exec("git", [
    "-C",
    dir,
    "-c",
    "user.name=mesh-test",
    "-c",
    "user.email=mesh-test@example.com",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  return dir;
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await exec("git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

test("worktree: parse git worktree list --porcelain", () => {
  const parsed = parseWorktreePorcelain(
    [
      "worktree /repo",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
      "worktree /repo/.worktrees/wt1",
      "HEAD def456",
      "branch refs/heads/wt1",
      "",
      "worktree /repo/.worktrees/detached",
      "HEAD 789abc",
      "detached",
      "locked reason here",
      "",
    ].join("\n"),
  );
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], {
    path: "/repo",
    head: "abc123",
    branch: "main",
  });
  assert.equal(parsed[1].branch, "wt1");
  assert.equal(parsed[2].detached, true);
  assert.equal(parsed[2].locked, true);
});

test("worktree: create, list, and safely remove", async () => {
  const repo = await makeRepo();
  try {
    const created = await createWorktree({ repo, name: "wt1" });
    const tree = String(created.worktree);
    assert.equal(tree, path.join(repo, ".worktrees", "wt1"));
    assert.equal(created.branch, "wt1");
    assert.equal(created.base, "HEAD");
    assert.equal(created.attached_existing_branch, false);
    assert.ok(await exists(tree), "worktree directory should exist");
    assert.ok(await branchExists(repo, "wt1"), "branch should exist");

    const { stdout: head } = await exec("git", [
      "-C",
      tree,
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]);
    assert.equal(head.trim(), "wt1");

    const listed = await listWorktrees(repo);
    assert.equal(listed.repo, repo);
    assert.equal(listed.total, 2);
    const entries = listed.worktrees as Array<{ path: string; main?: boolean; branch?: string }>;
    assert.equal(entries[0].main, true);
    assert.equal(entries[1].path, tree);
    assert.equal(entries[1].branch, "wt1");

    const removed = await removeWorktree({ repo, name: "wt1" });
    assert.equal(removed.removed, tree);
    assert.equal(removed.branch, "wt1");
    assert.equal(await exists(tree), false, "worktree directory should be gone");
    assert.ok(await branchExists(repo, "wt1"), "branch must be kept (no branch deletion)");
    assert.equal((await listWorktrees(repo)).total, 1);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("worktree: optional branch/base and attaching an existing branch", async () => {
  const repo = await makeRepo();
  try {
    await exec("git", ["-C", repo, "branch", "spare", "main"]);
    const attached = await createWorktree({ repo, name: "wt-spare", branch: "spare" });
    assert.equal(attached.branch, "spare");
    assert.equal(attached.attached_existing_branch, true);
    assert.equal(attached.base, undefined);
    assert.ok(await exists(String(attached.worktree)));

    const fresh = await createWorktree({
      repo,
      name: "wt-base",
      branch: "feature/base",
      base: "main",
    });
    assert.equal(fresh.branch, "feature/base");
    assert.equal(fresh.base, "main");
    assert.equal(fresh.attached_existing_branch, false);

    await assert.rejects(
      createWorktree({ repo, name: "wt-dupe", branch: "spare", base: "main" }),
      /already exists; base can only be used/,
    );
    await assert.rejects(createWorktree({ repo, name: "wt-base" }), /already exists/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("worktree: refuses dirty trees unless clean, and never force-deletes", async () => {
  const repo = await makeRepo();
  try {
    const created = await createWorktree({ repo, name: "dirty" });
    const tree = String(created.worktree);
    await writeFile(path.join(tree, "dirty.txt"), "uncommitted\n");

    await assert.rejects(
      removeWorktree({ repo, name: "dirty" }),
      /refusing to remove dirty worktree[\s\S]*dirty\.txt/,
    );
    assert.ok(await exists(tree), "dirty worktree must survive");

    // Even with clean=true, git itself refuses because --force is never passed.
    await assert.rejects(
      removeWorktree({ repo, name: "dirty", clean: true }),
      /never passes --force/,
    );
    assert.ok(await exists(tree), "dirty worktree must survive clean=true too");
    assert.equal((await listWorktrees(repo)).total, 2);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("worktree: refuses main worktree and unknown paths; prunes missing dirs", async () => {
  const repo = await makeRepo();
  try {
    await assert.rejects(removeWorktree({ repo, path: repo }), /main worktree/);
    await assert.rejects(
      removeWorktree({ repo, path: path.join(repo, ".worktrees", "nope") }),
      /not a registered worktree/,
    );
    await assert.rejects(removeWorktree({ repo }), /needs `name` or `path`/);

    const created = await createWorktree({ repo, name: "gone" });
    const tree = String(created.worktree);
    await rm(tree, { recursive: true, force: true });
    const pruned = await removeWorktree({ repo, name: "gone" });
    assert.equal(pruned.pruned, true);
    assert.equal((await listWorktrees(repo)).total, 1);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("worktree: spawn prereqs are checked before git side effects", async () => {
  const repo = await makeRepo();
  const previous = process.env.HERDR_MESH_RUNTIME;
  try {
    process.env.HERDR_MESH_RUNTIME = "herdr";
    resetRuntimeCache();
    await assert.rejects(
      createWorktree({ repo, name: "spawn-wt", spawn_kind: "pi" }),
      /requires the hc runtime/,
    );
    assert.equal(
      await exists(path.join(repo, ".worktrees", "spawn-wt")),
      false,
      "no worktree should be created when spawn prerequisites fail",
    );
    assert.equal(await branchExists(repo, "spawn-wt"), false);

    process.env.HERDR_MESH_RUNTIME = "hc";
    resetRuntimeCache();
    await assert.rejects(
      createWorktree({
        repo,
        name: "spawn-wt",
        spawn_kind: "pi",
        spawn_name: "BadName",
      }),
      /terminal name "BadName" is invalid/,
    );
    assert.equal(await exists(path.join(repo, ".worktrees", "spawn-wt")), false);

    // spawn_template alone triggers the same pre-git validation.
    process.env.HERDR_MESH_RUNTIME = "herdr";
    resetRuntimeCache();
    await assert.rejects(
      createWorktree({ repo, name: "tpl-wt", spawn_template: "agy-helium" }),
      /requires the hc runtime/,
    );
    assert.equal(await exists(path.join(repo, ".worktrees", "tpl-wt")), false);

    process.env.HERDR_MESH_RUNTIME = "hc";
    resetRuntimeCache();
    await assert.rejects(
      createWorktree({
        repo,
        name: "tpl-wt",
        spawn_template: "agy-helium",
        spawn_name: "BadName",
      }),
      /terminal name "BadName" is invalid/,
    );
    assert.equal(await exists(path.join(repo, ".worktrees", "tpl-wt")), false);
  } finally {
    if (previous === undefined) delete process.env.HERDR_MESH_RUNTIME;
    else process.env.HERDR_MESH_RUNTIME = previous;
    resetRuntimeCache();
    await rm(repo, { recursive: true, force: true });
  }
});

test("worktree: spawn_template invokes hc run with template name and task args", async () => {
  const repo = await makeRepo();
  const binDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "mesh-wt-hc-")));
  const argvLog = path.join(binDir, "argv.json");
  const fakeHc = path.join(binDir, "hc");
  await writeFile(
    fakeHc,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ address: "t9zz", name: "tpl-worker", state: "live" }) + "\\n");
`,
  );
  await exec("chmod", ["755", fakeHc]);

  const previousRuntime = process.env.HERDR_MESH_RUNTIME;
  const previousHcBin = process.env.HC_BIN;
  try {
    process.env.HERDR_MESH_RUNTIME = "hc";
    process.env.HC_BIN = fakeHc;
    resetRuntimeCache();
    resetBinCache();

    const created = await createWorktree({
      repo,
      name: "tpl-wt",
      spawn_template: "agy-helium",
      spawn_name: "tpl-worker",
      spawn_args: ["Inspect src/hc.ts"],
    });
    const tree = String(created.worktree);
    assert.deepEqual(created.spawned, {
      name: "tpl-worker",
      template: "agy-helium",
      address: "t9zz",
      state: "live",
      labels: { worktree: "tpl-wt", branch: "tpl-wt" },
    });

    const recorded = JSON.parse(await (await import("node:fs/promises")).readFile(argvLog, "utf8")) as string[];
    assert.deepEqual(recorded, [
      "run",
      "--bg",
      "--name",
      "tpl-worker",
      "--cwd",
      tree,
      "--label",
      "worktree=tpl-wt",
      "--label",
      "branch=tpl-wt",
      "--json",
      "agy-helium",
      "Inspect src/hc.ts",
    ]);
  } finally {
    if (previousRuntime === undefined) delete process.env.HERDR_MESH_RUNTIME;
    else process.env.HERDR_MESH_RUNTIME = previousRuntime;
    if (previousHcBin === undefined) delete process.env.HC_BIN;
    else process.env.HC_BIN = previousHcBin;
    resetRuntimeCache();
    resetBinCache();
    await rm(repo, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  }
});

test("worktree: tool surface exposes create/list/remove", () => {
  const names = worktreeTools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "herdr_worktree_create",
    "herdr_worktree_list",
    "herdr_worktree_remove",
  ]);
  for (const tool of worktreeTools) {
    assert.ok(tool.run, `${tool.name} should be a run handler`);
    assert.ok(tool.description.length > 40, `${tool.name} needs a useful description`);
  }
  const remove = worktreeTools.find((tool) => tool.name === "herdr_worktree_remove");
  assert.match(remove?.description ?? "", /never passes `--force`/);
  assert.match(remove?.description ?? "", /Refuses dirty trees/);
});
