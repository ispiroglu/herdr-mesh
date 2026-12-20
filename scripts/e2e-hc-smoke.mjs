#!/usr/bin/env node
/**
 * Live end-to-end orchestration smoke for herdr-mesh on the herdr-core (`hc`) runtime.
 *
 * Starts dist/index.js over MCP stdio and walks a full T3 Code-style worker
 * lifecycle against the running hc daemon, using only a throwaway scratch git
 * repo (/tmp/mesh-e2e-<ts>) and one throwaway worker terminal it spawns itself:
 *
 *   enqueue (+ idempotency key) -> worktree_create w/ spawn -> claim (task=<id> label)
 *   -> handoff (real agent task) -> complete (result saved, label cleared)
 *   -> worktree_remove (dirty refusal first, then clean commit + unforced removal)
 *
 * Everything it creates is torn down in `finally`: the worker terminal is
 * closed, the scratch repo is deleted, and `mesh.queue` is restored to its
 * pre-run state when no other writer touched it during the run.
 *
 * Usage:
 *   npm run build && node scripts/e2e-hc-smoke.mjs
 *   E2E_AGENT=pi node scripts/e2e-hc-smoke.mjs          # worker kind (default pi)
 *   E2E_SPAWN_ARGS="--provider x --model y" node scripts/e2e-hc-smoke.mjs
 *
 * Requires: a live hc daemon (`hc server status` exit 0), git, and a worker
 * agent that answers a one-line prompt (pi by default; its provider/model args
 * are reused from `hc templates` so the detached worker boots like a normal one).
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdir, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.join(here, "..", "dist", "index.js");

const QUEUE_DOC = "mesh.queue";
const WORKER_KIND = process.env.E2E_AGENT ?? "pi";
const HANDOFF_TIMEOUT_MS = Number(process.env.E2E_HANDOFF_TIMEOUT_MS ?? 120_000);

const startedAt = Date.now();
const rid = startedAt.toString(36);
const scratchRoot = `/tmp/mesh-e2e-${startedAt}`;
const worktreeName = `wt-${rid}`;
const branchName = `e2e-branch-${rid}`;
const workerName = `e2e-${rid}`;
const idempotencyKey = `e2e-${rid}`;
const markerName = "MARKER.txt";
const markerToken = `e2e-marker-${rid}`;
const replyToken = `HANDOFF-OK-${rid.toUpperCase()}`;

function pass(message) {
  console.log(`PASS ${message}`);
}

function note(message) {
  console.log(`note ${message}`);
}

function textOf(result) {
  return (result?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function jsonOf(result) {
  const text = textOf(result).trim();
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function call(client, name, args = {}, timeout = 60_000) {
  const result = await client.callTool({ name, arguments: args }, undefined, {
    timeout,
  });
  return { ...result, text: textOf(result), json: jsonOf(result) };
}

/** Call a tool that must succeed and return its parsed JSON body. */
async function callOk(client, name, args = {}, timeout) {
  const result = await call(client, name, args, timeout);
  if (result.isError) {
    throw new Error(`${name} ${JSON.stringify(args)} failed: ${result.text}`);
  }
  if (result.json === undefined) {
    throw new Error(
      `${name} ${JSON.stringify(args)} returned no JSON: ${result.text.slice(0, 400)}`,
    );
  }
  return result.json;
}

/** Call a tool that must be refused; returns the error text. */
async function callErr(client, name, args = {}, timeout) {
  const result = await call(client, name, args, timeout);
  assert.equal(
    result.isError === true,
    true,
    `${name} ${JSON.stringify(args)} should have failed but returned: ${result.text.slice(0, 400)}`,
  );
  return result.text;
}

async function hc(args, timeout = 30_000) {
  const { stdout } = await execFileAsync("hc", args, {
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    encoding: "utf8",
  });
  return stdout;
}

async function git(args, cwd) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    encoding: "utf8",
  });
  return stdout;
}

async function gitOk(args, cwd) {
  try {
    await git(args, cwd);
    return true;
  } catch {
    return false;
  }
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * One herdr-core JSON-RPC call over `hc connect`. Used only for the queue
 * document snapshot/restore, which the MCP tool surface intentionally does not
 * expose (a queue tool that deletes tasks is not something agents should have).
 */
function hcRpc(method, params = {}, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const child = spawn("hc", ["connect", "--json"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => finish(new Error(`hc ${method} timed out`)), timeoutMs);

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      if (error) reject(error);
      else resolve(value);
    }

    function handleLine(line) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (message.id !== 1) return;
      if (message.error) {
        finish(
          new Error(
            `hc ${method} failed: ${message.error.message ?? "unknown error"} (${message.error.data?.kind ?? "no kind"})`,
          ),
        );
        return;
      }
      finish(undefined, message.result);
    }

    child.on("error", (error) => finish(new Error(`hc connect failed: ${error.message}`)));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", () => {
      if (settled) return;
      if (buffer.trim()) handleLine(buffer);
      if (settled) return;
      finish(new Error(`hc connect ${method} closed without a response: ${stderr.trim()}`));
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
    child.stdin.end();
  });
}

/** Live terminals as seen by the daemon, so we can prove nothing leaked. */
async function liveTerminals() {
  try {
    const listed = JSON.parse((await hc(["ls", "--json"])).trim());
    return new Map((listed.terminals ?? []).map((t) => [t.address, t]));
  } catch {
    return new Map();
  }
}

/**
 * Worker args: reuse the machine's own `hc templates` entry for this agent so a
 * detached worker boots with the provider/model that works here, unless the
 * caller pinned E2E_SPAWN_ARGS.
 */
async function spawnArgsFor(kind) {
  if (process.env.E2E_SPAWN_ARGS !== undefined) {
    return process.env.E2E_SPAWN_ARGS.split(/\s+/).filter(Boolean);
  }
  try {
    const raw = (await hc(["templates", "--json"])).trim().split("\n").pop();
    const templates = JSON.parse(raw).templates ?? [];
    for (const template of templates) {
      const words = String(template.command ?? "").split(/\s+/).filter(Boolean);
      if (words[0] === kind) return words.slice(1);
    }
  } catch {
    /* fall back to a bare program name */
  }
  return [];
}

async function makeScratchRepo(dir) {
  await execFileAsync("git", ["init", "-q", "-b", "main", dir]);
  await git(["-c", "user.name=mesh-e2e", "-c", "user.email=mesh-e2e@example.com",
    "commit", "-q", "--allow-empty", "-m", "init"], dir);
  return realpath(dir);
}

/** Wait until the spawned agent is live and sitting at an idle prompt. */
async function waitForWorkerIdle(client, target, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await callOk(client, "herdr_agent_get", { target });
    const status = last?.status?.state;
    if (last?.state === "live" && status && status !== "working") return last;
    await sleep(1000);
  }
  throw new Error(
    `worker "${target}" never reached an idle prompt within ${timeoutMs}ms (last status: ${JSON.stringify(last?.status)})`,
  );
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

async function main() {
  const client = new Client(
    { name: "herdr-mesh-e2e-smoke", version: "0.2.0" },
    { capabilities: {} },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    cwd: scratchRoot,
    stderr: "inherit",
    // herdr-core reads HC_TERMINAL_ID as "this process lives in terminal X":
    // new terminals would become X's children (die_with_parent) and hc would
    // type notes about them into X. A smoke test must never type into the
    // human's or the EA's terminal, so the server runs with no terminal context.
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        ([key, value]) =>
          value !== undefined && key !== "HC_TERMINAL_ID" && key !== "HC_SCOPE",
      ),
    ),
  });

  let repo;
  let treePath;
  let workerAddress;
  let workerClosed = false;
  let repoRemoved = false;
  const createdTaskIds = [];
  let queueSnapshot = { value: null, version: 0 };
  let baselineTerminals = new Map();

  try {
    // The MCP server is started with cwd = the scratch repo so the worktree
    // tools' default repo path is exercised too; spawn needs the dir to exist.
    await mkdir(scratchRoot, { recursive: true });
    await client.connect(transport);

    // ---- 0. preflight -----------------------------------------------------
    baselineTerminals = await liveTerminals();
    queueSnapshot = await hcRpc("doc.get", { name: QUEUE_DOC });
    const snapshotTaskIds = ((queueSnapshot.value ?? { tasks: [] }).tasks ?? []).map(
      (task) => task.id,
    );
    note(
      `queue snapshot: version ${queueSnapshot.version}, ${snapshotTaskIds.length} pre-existing task(s)`,
    );

    const listed = await client.listTools();
    const names = new Set(listed.tools.map((tool) => tool.name));
    for (const required of [
      "herdr_task_enqueue",
      "herdr_task_claim",
      "herdr_task_complete",
      "herdr_task_list",
      "herdr_worktree_create",
      "herdr_worktree_remove",
      "herdr_handoff",
      "herdr_pane_close",
    ]) {
      assert.ok(names.has(required), `missing tool ${required}`);
    }
    pass(`listTools (${listed.tools.length} tools)`);

    repo = await makeScratchRepo(scratchRoot);
    pass(`scratch git repo ${repo} on branch main`);

    // ---- (a) enqueue + idempotency key -----------------------------------
    const enqueued = await callOk(client, "herdr_task_enqueue", {
      title: `e2e ${rid}: handoff smoke`,
      prompt: `Write ${markerToken} into ./${markerName} and reply ${replyToken}.`,
      idempotency_key: idempotencyKey,
      labels: { suite: "e2e-hc-smoke", run: rid },
    });
    const taskId = enqueued.task.id;
    createdTaskIds.push(taskId);
    assert.equal(enqueued.deduplicated, false, "first enqueue must not deduplicate");
    assert.equal(enqueued.task.status, "queued");
    assert.equal(enqueued.task.idempotency_key, idempotencyKey);
    pass(`herdr_task_enqueue -> ${taskId} (queued)`);

    const reEnqueued = await callOk(client, "herdr_task_enqueue", {
      title: "e2e duplicate (must be ignored)",
      idempotency_key: idempotencyKey,
    });
    assert.equal(reEnqueued.deduplicated, true, "retry with the same key must dedupe");
    assert.equal(reEnqueued.task.id, taskId, "idempotent retry must return the same task");
    assert.equal(
      reEnqueued.task.title,
      enqueued.task.title,
      "idempotent retry must not rewrite the stored task",
    );
    assert.equal(reEnqueued.task.status, "queued");
    pass(`herdr_task_enqueue retry deduplicated -> ${taskId}`);

    const queuedList = await callOk(client, "herdr_task_list", { status: "queued", limit: 100 });
    const listedTask = queuedList.tasks.find((task) => task.id === taskId);
    assert.ok(listedTask, `task ${taskId} missing from herdr_task_list`);
    assert.equal(listedTask.idempotency_key, idempotencyKey);
    assert.equal(listedTask.labels?.run, rid);
    assert.equal(listedTask.has_prompt, true);
    pass(`herdr_task_list shows ${taskId} (total queued: ${queuedList.total})`);

    // ---- (b) worktree_create with a spawned worker ------------------------
    const spawnArgs = await spawnArgsFor(WORKER_KIND);
    note(`worker kind ${WORKER_KIND}${spawnArgs.length ? ` args ${spawnArgs.join(" ")}` : ""}`);

    const created = await callOk(
      client,
      "herdr_worktree_create",
      {
        repo,
        name: worktreeName,
        branch: branchName,
        spawn_kind: WORKER_KIND,
        spawn_name: workerName,
        ...(spawnArgs.length ? { spawn_args: spawnArgs } : {}),
      },
      150_000,
    );
    treePath = created.worktree;
    assert.equal(created.repo, repo);
    assert.equal(treePath, path.join(repo, ".worktrees", worktreeName));
    assert.equal(created.branch, branchName);
    assert.equal(created.attached_existing_branch, false);
    assert.ok(await exists(treePath), `worktree dir missing: ${treePath}`);
    assert.equal(
      (await git(["rev-parse", "--abbrev-ref", "HEAD"], treePath)).trim(),
      branchName,
      "worktree must be checked out on the new branch",
    );
    assert.ok(
      await gitOk(["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], repo),
      "branch was not created in the repo",
    );
    pass(`herdr_worktree_create -> ${treePath} on ${branchName}`);

    const treeList = await callOk(client, "herdr_worktree_list", { repo });
    const entry = treeList.worktrees.find((worktree) => worktree.path === treePath);
    assert.ok(entry, "new worktree missing from herdr_worktree_list");
    assert.equal(entry.branch, branchName);
    assert.ok(
      treeList.worktrees.some((worktree) => worktree.main === true && worktree.path === repo),
      "main worktree not flagged",
    );
    pass(`herdr_worktree_list sees ${worktreeName} on ${branchName} (${treeList.total} total)`);

    workerAddress = created.spawned?.address;
    assert.ok(workerAddress, `herdr_worktree_create returned no spawn address: ${JSON.stringify(created)}`);
    assert.equal(created.spawned.labels.worktree, worktreeName);
    assert.equal(created.spawned.labels.branch, branchName);

    const workerInfo = await waitForWorkerIdle(client, workerAddress);
    assert.equal(workerInfo.address, workerAddress);
    assert.equal(workerInfo.name, workerName);
    assert.equal(workerInfo.labels?.worktree, worktreeName, "worker is missing the worktree label");
    assert.equal(workerInfo.labels?.branch, branchName, "worker is missing the branch label");
    assert.equal(
      await realpath(workerInfo.cwd),
      await realpath(treePath),
      "worker is not running inside the new worktree",
    );
    pass(
      `hc worker ${workerAddress}/${workerName} live in worktree with labels ` +
        `worktree=${worktreeName} branch=${branchName} (status ${workerInfo.status?.state})`,
    );

    // ---- (c) claim + task=<id> label -------------------------------------
    const claimed = await callOk(client, "herdr_task_claim", {
      worker: workerAddress,
      task_id: taskId,
    });
    assert.equal(claimed.claimed, true);
    assert.equal(claimed.task.id, taskId);
    assert.equal(claimed.task.status, "claimed");
    assert.equal(claimed.task.claimed_by, workerAddress);
    assert.equal(claimed.terminal_label, "set", `terminal label not set: ${claimed.terminal_label}`);
    pass(`herdr_task_claim -> ${taskId} claimed_by ${workerAddress} (label ${claimed.terminal_label})`);

    const labelled = await callOk(client, "herdr_agent_get", { target: workerAddress });
    assert.equal(
      labelled.labels?.task,
      taskId,
      `worker terminal is missing label task=${taskId}: ${JSON.stringify(labelled.labels)}`,
    );
    pass(`worker terminal labelled task=${taskId}`);

    const claimedList = await callOk(client, "herdr_task_list", { status: "claimed", limit: 100 });
    const claimedEntry = claimedList.tasks.find((task) => task.id === taskId);
    assert.ok(claimedEntry, `task ${taskId} missing from the claimed list`);
    assert.equal(claimedEntry.claimed_by, workerAddress);
    assert.ok(claimedEntry.claimed_at, "claimed_at missing");
    pass(`herdr_task_list shows ${taskId} claimed by ${workerAddress}`);

    const reClaim = await callOk(client, "herdr_task_claim", {
      worker: workerAddress,
      task_id: taskId,
    });
    assert.equal(reClaim.claimed, true);
    assert.equal(reClaim.already_claimed, true, "re-claim by the same worker must be idempotent");
    pass(`herdr_task_claim retry is idempotent for ${workerAddress}`);

    // ---- (d) herdr_handoff: a real agent task, waited and read back ------
    const message =
      `Do exactly this, nothing else: create a file named ${markerName} in your ` +
      `current working directory whose entire content is the single line ` +
      `${markerToken} (a trailing newline is fine). Then reply with the single ` +
      `line ${replyToken}.`;
    // The MCP client times requests out at 60s by default; the handoff waits on
    // a real agent turn, so give the request headroom over the wait itself.
    const handoff = await call(
      client,
      "herdr_handoff",
      {
        target: workerAddress,
        message,
        read_lines: 200,
        timeout_ms: HANDOFF_TIMEOUT_MS,
      },
      HANDOFF_TIMEOUT_MS + 90_000,
    );
    assert.equal(handoff.isError === true, false, `herdr_handoff failed: ${handoff.text}`);
    const handoffText = handoff.text;
    assert.match(
      handoffText,
      /^# Handoff to /,
      `unexpected herdr_handoff shape: ${handoffText.slice(0, 200)}`,
    );
    assert.ok(
      !/wait did not complete/.test(handoffText),
      `handoff wait did not complete: ${handoffText.slice(0, 300)}`,
    );

    const markerPath = path.join(treePath, markerName);
    assert.ok(
      await exists(markerPath),
      `worker did not create ${markerName} in the worktree; handoff output:\n${handoffText.slice(-1500)}`,
    );
    const markerContent = (await readFile(markerPath, "utf8")).trim();
    assert.equal(markerContent, markerToken, `unexpected ${markerName} content: ${markerContent}`);
    // The sent message is echoed in the transcript, so the reply token must
    // appear at least twice: once in the prompt, once in the agent's answer.
    const replyHits = countOccurrences(handoffText, replyToken);
    assert.ok(
      replyHits >= 2,
      `expected the reply token ${replyToken} in the transcript at least twice (prompt + reply), saw ${replyHits}; handoff tail:\n${handoffText.slice(-1500)}`,
    );
    pass(
      `herdr_handoff: worker wrote ${markerName} (${markerContent}) and replied ${replyToken} ` +
        `(${handoffText.length} chars read back)`,
    );

    // ---- (e) complete: result saved, label cleared ------------------------
    const resultSummary = `handoff ok: wrote ${markerName}=${markerToken} and replied ${replyToken}`;
    const completed = await callOk(client, "herdr_task_complete", {
      id: taskId,
      worker: workerAddress,
      result: resultSummary,
    });
    assert.equal(completed.already_completed, false);
    assert.equal(completed.task.status, "done");
    assert.equal(completed.task.result, resultSummary);
    assert.equal(completed.task.result_truncated ?? false, false);
    assert.equal(completed.task.claimed_by, workerAddress);
    assert.ok(completed.task.completed_at, "completed_at missing");
    assert.equal(
      completed.terminal_label,
      "cleared",
      `task label not cleared: ${completed.terminal_label}`,
    );
    pass(`herdr_task_complete -> ${taskId} done (result saved, label ${completed.terminal_label})`);

    const doneList = await callOk(client, "herdr_task_list", {
      status: "done",
      limit: 100,
      include_results: true,
    });
    const doneTask = doneList.tasks.find((task) => task.id === taskId);
    assert.ok(doneTask, `completed task ${taskId} missing from herdr_task_list`);
    assert.equal(doneTask.result, resultSummary);
    assert.equal(doneTask.claimed_by, workerAddress);
    assert.ok(doneTask.completed_at);
    pass(`herdr_task_list shows ${taskId} done with the stored result`);

    const unlabelled = await callOk(client, "herdr_agent_get", { target: workerAddress });
    assert.equal(
      unlabelled.labels?.task,
      undefined,
      `task label still present after complete: ${JSON.stringify(unlabelled.labels)}`,
    );
    pass(`worker terminal task label cleared (labels: ${Object.keys(unlabelled.labels ?? {}).join(",")})`);

    const reComplete = await callOk(client, "herdr_task_complete", {
      id: taskId,
      worker: workerAddress,
      result: "second completion must be ignored",
    });
    assert.equal(reComplete.already_completed, true, "second complete must be a no-op");
    assert.equal(reComplete.task.result, resultSummary, "idempotent complete must keep the first result");
    pass(`herdr_task_complete retry is idempotent for ${taskId}`);

    // ---- close the worker before touching its worktree -------------------
    const closed = await call(client, "herdr_pane_close", { pane_id: workerAddress });
    assert.equal(closed.isError === true, false, `herdr_pane_close failed: ${closed.text}`);
    workerClosed = true;
    let stillLive = true;
    for (let attempt = 0; attempt < 10 && stillLive; attempt++) {
      await sleep(500);
      stillLive = (await liveTerminals()).has(workerAddress);
    }
    assert.equal(stillLive, false, `worker ${workerAddress} is still live after herdr_pane_close`);
    pass(`herdr_pane_close killed the throwaway worker ${workerAddress}`);
    // herdr_pane_close only ends the program; `hc rm` drops the finished record
    // so a throwaway worker leaves no trace at all in the daemon.
    await hc(["rm", workerAddress, "--json"], 20_000).catch(() => {});

    // ---- (f) worktree_remove: dirty refusal -> commit -> clean removal ----
    const dirtyRefusal = await callErr(client, "herdr_worktree_remove", {
      repo,
      name: worktreeName,
    });
    assert.match(dirtyRefusal, /refusing to remove dirty worktree/);
    assert.match(dirtyRefusal, new RegExp(markerName), "dirty evidence must name the untracked file");
    assert.ok(await exists(treePath), "worktree was removed despite the dirty refusal");
    pass(`herdr_worktree_remove refused the dirty worktree (${dirtyRefusal.split("\n")[0].slice(0, 90)}…)`);

    const forcedRefusal = await callErr(client, "herdr_worktree_remove", {
      repo,
      name: worktreeName,
      clean: true,
    });
    assert.match(
      forcedRefusal,
      /never passes --force/,
      `clean=true must still be refused by git (no --force): ${forcedRefusal}`,
    );
    assert.ok(await exists(treePath), "worktree was removed despite clean=true on a dirty tree");
    pass("herdr_worktree_remove clean=true still refused on a dirty tree (git guard, no --force)");

    await git(["add", "-A"], treePath);
    await git(
      [
        "-c",
        "user.name=mesh-e2e",
        "-c",
        "user.email=mesh-e2e@example.com",
        "commit",
        "-q",
        "-m",
        `e2e: worker marker from ${taskId}`,
      ],
      treePath,
    );
    assert.equal(
      (await git(["status", "--porcelain"], treePath)).trim(),
      "",
      "worktree is still dirty after committing the marker",
    );

    const removed = await callOk(client, "herdr_worktree_remove", {
      repo,
      name: worktreeName,
    });
    assert.equal(removed.removed, treePath);
    assert.equal(removed.branch, branchName);
    assert.equal(removed.pruned ?? false, false);
    assert.equal(await exists(treePath), false, `worktree dir still exists: ${treePath}`);
    assert.ok(
      await gitOk(["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], repo),
      "branch was deleted; tools must never delete branches",
    );
    const afterRemove = await callOk(client, "herdr_worktree_list", { repo });
    assert.equal(
      afterRemove.worktrees.some((worktree) => worktree.path === treePath),
      false,
      "removed worktree still listed",
    );
    assert.equal(afterRemove.total, 1, `expected only the main worktree: ${JSON.stringify(afterRemove)}`);
    pass(`herdr_worktree_remove removed ${worktreeName} without --force; branch ${branchName} kept`);
  } finally {
    // ---- (g) cleanup: worker terminal, scratch repo, mesh.queue ----------
    try {
      if (workerAddress) {
        if (!workerClosed) {
          await call(client, "herdr_pane_close", { pane_id: workerAddress }, 20_000).catch(() => {});
          if ((await liveTerminals()).has(workerAddress)) {
            // Still live: fall back to the raw hc kill the tool wraps.
            await hc(["kill", workerAddress, "--json"], 20_000).catch(() => {});
          }
        }
        // Drop the finished terminal record too; best effort, only works once dead.
        await hc(["rm", workerAddress, "--json"], 20_000).catch(() => {});
      }
    } catch (err) {
      note(`worker cleanup: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Queue cleanup runs while the MCP client is still open so it can use the
    // queue tools themselves; it must run *before* closing the transport.
    try {
      const current = await hcRpc("doc.get", { name: QUEUE_DOC });
      const currentTasks = (current.value ?? { tasks: [] }).tasks ?? [];
      const ours = currentTasks.filter((task) => createdTaskIds.includes(task.id));
      for (const task of ours) {
        if (task.status === "queued" || task.status === "claimed") {
          // An aborted run must not leave a claimable task behind for a real worker.
          await call(client, "herdr_task_complete", {
            id: task.id,
            status: "failed",
            result: "e2e smoke cleanup: run aborted before completion",
          }).catch(() => {});
        }
      }

      const snapshotTasks = (queueSnapshot.value ?? { tasks: [] }).tasks ?? [];
      const snapshotIds = snapshotTasks.map((task) => task.id);
      const currentIds = currentTasks.map((task) => task.id);
      const oursSet = new Set(createdTaskIds);
      const touchedOnlyByUs =
        currentIds.every((id) => oursSet.has(id) || snapshotIds.includes(id)) &&
        snapshotIds.every((id) => currentIds.includes(id));

      if (!touchedOnlyByUs) {
        note(
          `mesh.queue left in place: another writer changed it during the run (tasks now: ${currentIds.join(", ") || "none"})`,
        );
      } else {
        const alreadyPristine =
          JSON.stringify(current.value ?? null) ===
          JSON.stringify(queueSnapshot.value ?? null);
        if (alreadyPristine) {
          pass("mesh.queue unchanged by the run");
        } else {
          await hcRpc("doc.set", {
            name: QUEUE_DOC,
            value: queueSnapshot.value ?? null,
            version: current.version,
          });
          const after = await hcRpc("doc.get", { name: QUEUE_DOC });
          assert.deepEqual(
            after.value ?? null,
            queueSnapshot.value ?? null,
            "mesh.queue was not restored to its pre-run value",
          );
          // hc's doc version only moves forward, so "pristine" means the value is
          // back to what it was before the run (null), not the old version number.
          pass(
            `mesh.queue content restored to its pre-run state (value ${JSON.stringify(after.value ?? null)}, version ${after.version})`,
          );
        }
      }
    } catch (err) {
      note(`queue cleanup: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      await client.close();
    } catch {
      /* transport already gone */
    }

    if (await exists(scratchRoot)) {
      await rm(scratchRoot, { recursive: true, force: true });
      repoRemoved = !(await exists(scratchRoot));
      if (repoRemoved) {
        pass(`removed scratch repo ${scratchRoot}`);
      } else {
        console.error(`CLEANUP FAILED: ${scratchRoot} still exists`);
        process.exitCode = 1;
      }
    }

    const finalTerminals = await liveTerminals();
    const appeared = [...finalTerminals.entries()].filter(
      ([address]) => !baselineTerminals.has(address),
    );
    const ours = appeared.filter(
      ([, terminal]) =>
        terminal.name === workerName || String(terminal.name ?? "").startsWith("e2e-"),
    );
    if (ours.length > 0) {
      console.error(
        `CLEANUP FAILED: own terminals left behind: ${ours.map(([address, t]) => `${address}/${t.name}`).join(", ")}`,
      );
      process.exitCode = 1;
    } else {
      const other = appeared.map(([address, terminal]) => `${address}/${terminal.name ?? "-"}`);
      pass(
        `no terminals leaked by the run (${finalTerminals.size} live; ` +
          `worker ${workerAddress ?? "n/a"} gone${other.length ? `; unrelated new: ${other.join(", ")}` : ""})`,
      );
    }
  }

  if (!process.exitCode) console.log("e2e-hc-smoke: ok");
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
