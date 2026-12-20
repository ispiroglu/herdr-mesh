import assert from "node:assert/strict";
import test from "node:test";
import {
  QUEUE_DOC,
  claimTask,
  completeTask,
  enqueueTask,
  hcDocStore,
  listTasks,
  queueTools,
  type QueueStore,
} from "../src/tools/queue.js";
import { HcRpcError } from "../src/hc.js";
import { resetRuntimeCache } from "../src/runtime.js";

class MemoryStore implements QueueStore {
  value: unknown = null;
  version = 0;
  writes = 0;
  conflicts = 0;

  async get(_name: string): Promise<{ value: unknown; version: number }> {
    return { value: this.value, version: this.version };
  }

  async set(
    _name: string,
    value: unknown,
    version: number,
  ): Promise<{ version: number }> {
    if (this.conflicts > 0) {
      this.conflicts--;
      // Another writer moved the version forward; the CAS sees the stale one.
      this.version += 1;
      throw new HcRpcError("hc doc.set failed: conflict (conflict)", "conflict");
    }
    if (version !== this.version) {
      throw new HcRpcError("hc doc.set failed: conflict (conflict)", "conflict");
    }
    this.value = value;
    this.version += 1;
    this.writes += 1;
    return { version: this.version };
  }
}

const clock = () => {
  let tick = 0;
  return () => `2026-12-20T00:00:${String(tick++).padStart(2, "0")}.000Z`;
};

test("queue: enqueue creates tasks and deduplicates by idempotency key", async () => {
  const store = new MemoryStore();
  const now = clock();

  const first = await enqueueTask(
    store,
    { title: "port adapter", prompt: "do the port", idempotency_key: "k1" },
    now,
  );
  assert.equal(first.deduplicated, false);
  assert.equal(first.task.id, "task-0001");
  assert.equal(first.task.status, "queued");
  assert.equal(first.task.title, "port adapter");
  assert.equal(first.task.prompt, "do the port");
  assert.equal(first.task.idempotency_key, "k1");

  // Retried after a stalled wait: same key must return the original, no new write.
  const writesBefore = store.writes;
  const again = await enqueueTask(
    store,
    { title: "port adapter (retry)", idempotency_key: "k1" },
    now,
  );
  assert.equal(again.deduplicated, true);
  assert.equal(again.task.id, "task-0001");
  assert.equal(again.task.title, "port adapter");
  assert.equal(store.writes, writesBefore, "dedupe must not write the doc");

  const second = await enqueueTask(store, { title: "second" }, now);
  assert.equal(second.task.id, "task-0002");
  assert.equal(second.deduplicated, false);
});

test("queue: rejects non-empty title and malformed documents", async () => {
  const store = new MemoryStore();
  await assert.rejects(enqueueTask(store, { title: "  " }), /non-empty title/);

  store.value = { something: "else" };
  await assert.rejects(enqueueTask(store, { title: "x" }), /refusing to overwrite/);

  store.value = { tasks: "nope" };
  await assert.rejects(listTasks(store), /no tasks array/);
});

test("queue: claim is FIFO, idempotent per worker, and rejects stolen tasks", async () => {
  const store = new MemoryStore();
  const now = clock();
  await enqueueTask(store, { title: "one" }, now);
  await enqueueTask(store, { title: "two" }, now);

  const first = await claimTask(store, { worker: "t1kx" }, now);
  assert.equal(first.claimed, true);
  assert.equal(first.task?.id, "task-0001");
  assert.equal(first.task?.claimed_by, "t1kx");

  // Same worker claiming the same specific task is idempotent.
  const repeat = await claimTask(store, { worker: "t1kx", task_id: "task-0001" }, now);
  assert.equal(repeat.already_claimed, true);
  assert.equal(repeat.claimed, true);

  // Another worker cannot take it.
  await assert.rejects(
    claimTask(store, { worker: "t1ky", task_id: "task-0001" }, now),
    /cannot claim/,
  );

  const second = await claimTask(store, { worker: "t1ky" }, now);
  assert.equal(second.task?.id, "task-0002");

  const empty = await claimTask(store, { worker: "t1ky" }, now);
  assert.equal(empty.claimed, false);
  assert.equal(empty.task, null);
  assert.match(empty.reason ?? "", /no queued tasks/);

  await assert.rejects(
    claimTask(store, { worker: "t1ky", task_id: "task-9999" }, now),
    /task not found/,
  );
});

test("queue: complete records results idempotently and marks failures", async () => {
  const store = new MemoryStore();
  const now = clock();
  await enqueueTask(store, { title: "one" }, now);
  await enqueueTask(store, { title: "two" }, now);
  await claimTask(store, { worker: "t1kx" }, now);
  await claimTask(store, { worker: "t1ky" }, now);

  const done = await completeTask(
    store,
    { id: "task-0001", worker: "t1kx", result: "all green" },
    now,
  );
  assert.equal(done.already_completed, false);
  assert.equal(done.task.status, "done");
  assert.equal(done.task.result, "all green");
  assert.ok(done.task.completed_at);
  assert.equal(done.worker_mismatch, undefined);

  const writesAfter = store.writes;
  const again = await completeTask(store, { id: "task-0001", status: "failed" }, now);
  assert.equal(again.already_completed, true);
  assert.equal(again.task.status, "done", "second completion must not rewrite");
  assert.equal(store.writes, writesAfter);

  const failed = await completeTask(
    store,
    { id: "task-0002", worker: "someone-else", status: "failed", result: "x".repeat(20_500) },
    now,
  );
  assert.equal(failed.task.status, "failed");
  assert.equal(failed.worker_mismatch, true);
  assert.equal(failed.task.result?.length, 20_000);
  assert.equal(failed.task.result_truncated, true);

  await assert.rejects(completeTask(store, { id: "task-9999" }), /task not found/);
});

test("queue: list filters, bounds and summarizes", async () => {
  const store = new MemoryStore();
  const now = clock();
  await enqueueTask(store, { title: "one", prompt: "p1" }, now);
  await enqueueTask(store, { title: "two" }, now);
  await enqueueTask(store, { title: "three" }, now);
  await claimTask(store, { worker: "t1kx" }, now);
  await completeTask(store, { id: "task-0001", result: "r".repeat(500) }, now);

  const all = await listTasks(store, { limit: 2 });
  assert.equal(all.total, 3);
  assert.equal(all.returned, 2);
  assert.equal(all.truncated, true);
  assert.equal(all.tasks[0].id, "task-0001");
  assert.equal(all.tasks[0].result, undefined);
  assert.equal((all.tasks[0].result_preview as string).length, 200);
  assert.equal(all.tasks[1].id, "task-0002");

  const doneOnly = await listTasks(store, { status: "done" });
  assert.equal(doneOnly.total, 1);
  assert.equal(doneOnly.tasks[0].id, "task-0001");

  const withResults = await listTasks(store, {
    status: "done",
    include_results: true,
  });
  assert.equal((withResults.tasks[0].result as string).length, 500);

  const queued = await listTasks(store, { status: "queued" });
  assert.deepEqual(
    queued.tasks.map((task) => task.id),
    ["task-0002", "task-0003"],
  );
});

test("queue: mutations retry on doc version conflicts", async () => {
  const store = new MemoryStore();
  store.conflicts = 2;
  const result = await enqueueTask(store, { title: "retry me" });
  assert.equal(result.deduplicated, false);
  assert.equal(result.task.id, "task-0001");
  assert.equal(store.writes, 1);
  assert.equal(store.conflicts, 0);
});

test("queue: default store refuses the herdr runtime without touching the network", async () => {
  const previous = process.env.HERDR_MESH_RUNTIME;
  try {
    process.env.HERDR_MESH_RUNTIME = "herdr";
    resetRuntimeCache();
    await assert.rejects(hcDocStore.get(QUEUE_DOC), /requires the hc runtime/);
    await assert.rejects(hcDocStore.set(QUEUE_DOC, {}, 0), /requires the hc runtime/);
  } finally {
    if (previous === undefined) delete process.env.HERDR_MESH_RUNTIME;
    else process.env.HERDR_MESH_RUNTIME = previous;
    resetRuntimeCache();
  }
});

test("queue: tool surface exposes the four task tools", () => {
  const names = queueTools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "herdr_task_claim",
    "herdr_task_complete",
    "herdr_task_enqueue",
    "herdr_task_list",
  ]);
  for (const tool of queueTools) {
    assert.ok(tool.description.length > 20, `${tool.name} needs a useful description`);
    assert.ok(tool.run, `${tool.name} should be a run handler`);
  }
});
