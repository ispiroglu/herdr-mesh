import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_DOC_BYTES,
  QUEUE_DOC,
  claimTask,
  completeTask,
  enqueueTask,
  hcDocStore,
  listTasks,
  queueBackoffMs,
  queueTools,
  type QueueStore,
  type QueueTask,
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
  assert.equal(all.doc_budget_bytes, MAX_DOC_BYTES);
  assert.ok(all.doc_bytes > 0 && all.doc_bytes <= MAX_DOC_BYTES);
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

const seededAt = "2026-12-20T00:00:00.000Z";

function seedTask(
  id: string,
  status: QueueTask["status"],
  prompt?: string,
  result?: string,
): QueueTask {
  return {
    id,
    title: `${status} ${id}`,
    status,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(status !== "queued" ? { claimed_by: "seed" } : {}),
    created_at: seededAt,
    updated_at: seededAt,
  };
}

/** Grow a queue of queued tasks until only a few hundred bytes of budget remain. */
function fillQueuedDoc(seed: QueueTask[] = []): QueueTask[] {
  const tasks = [...seed];
  const size = () =>
    Buffer.byteLength(
      JSON.stringify({ schema: 1, tasks, next_id: tasks.length }),
      "utf8",
    );
  for (const chunk of [20_000, 1_000, 100, 10]) {
    for (;;) {
      const next = seedTask(
        `task-${String(tasks.length + 1).padStart(4, "0")}`,
        "queued",
        "f".repeat(chunk),
      );
      tasks.push(next);
      if (size() > MAX_DOC_BYTES - 600) {
        tasks.pop();
        break;
      }
    }
  }
  return tasks;
}

test("queue: writes prune the oldest finished tasks to stay under the byte budget", async () => {
  const store = new MemoryStore();
  const now = clock();
  const big = "p".repeat(20_000);
  const seed: QueueTask[] = [];
  for (let i = 1; i <= 50; i++) {
    seed.push(seedTask(`task-${String(i).padStart(4, "0")}`, i % 2 ? "failed" : "done", big, big));
  }
  const activeIds: string[] = [];
  for (let i = 51; i <= 60; i++) {
    const id = `task-${String(i).padStart(4, "0")}`;
    activeIds.push(id);
    seed.push(seedTask(id, "queued", big));
  }
  // A legacy doc (no next_id) that is already past the 1 MiB ceiling herdr-core enforces.
  store.value = { schema: 1, tasks: seed };
  assert.ok(
    Buffer.byteLength(JSON.stringify(store.value), "utf8") > MAX_DOC_BYTES,
    "seed doc should start over budget",
  );

  const result = await enqueueTask(store, { title: "fresh", prompt: "fresh prompt" }, now);
  assert.equal(result.task.id, "task-0061", "id comes from the highest existing id");
  assert.equal(store.writes, 1);

  const stored = store.value as { schema: 1; tasks: QueueTask[]; next_id: number };
  assert.ok(
    Buffer.byteLength(JSON.stringify(store.value), "utf8") <= MAX_DOC_BYTES,
    "the written doc must fit the byte budget",
  );
  assert.equal(stored.next_id, 61);
  assert.ok(stored.tasks.some((task) => task.id === "task-0061"));
  for (const id of activeIds) {
    const active = stored.tasks.find((task) => task.id === id);
    assert.ok(active, `active task ${id} must never be pruned`);
    assert.equal(active?.prompt, big, `active task ${id} keeps its prompt`);
  }
  // Finished tasks are dropped oldest-first, so the survivors are a newest suffix.
  const survivors = stored.tasks
    .filter((task) => task.status === "done" || task.status === "failed")
    .map((task) => Number(task.id.slice("task-".length)));
  assert.ok(survivors.length > 0 && survivors.length < 50, `unexpected survivors: ${survivors.length}`);
  assert.equal(survivors[survivors.length - 1], 50);
  assert.deepEqual(
    survivors,
    Array.from({ length: survivors.length }, (_, index) => survivors[0] + index),
    "surviving finished tasks must be the newest contiguous suffix",
  );
});

test("queue: refuses a write when active tasks alone exceed the byte budget", async () => {
  const store = new MemoryStore();
  const now = clock();
  const big = "a".repeat(20_000);
  // A legacy doc with only active tasks (nothing finished to prune) already
  // past the budget: ~50 x 20k prompts is over 1 MiB, which herdr-core rejects.
  const tasks = Array.from({ length: 50 }, (_, index) =>
    seedTask(`task-${String(index + 1).padStart(4, "0")}`, "queued", big),
  );
  store.value = { schema: 1, tasks, next_id: tasks.length };
  const before = JSON.stringify(store.value);
  assert.ok(Buffer.byteLength(before, "utf8") > MAX_DOC_BYTES);

  await assert.rejects(
    enqueueTask(store, { title: "over budget", prompt: "x" }, now),
    new RegExp(`over its ${MAX_DOC_BYTES}-byte budget`),
  );
  await assert.rejects(
    claimTask(store, { worker: "w1", task_id: "task-0001" }, now),
    new RegExp(`over its ${MAX_DOC_BYTES}-byte budget`),
  );
  assert.equal(store.writes, 0, "an over-budget doc must never be written");
  assert.equal(JSON.stringify(store.value), before);
});

test("queue: enqueue caps an oversized prompt to the remaining budget", async () => {
  const store = new MemoryStore();
  const now = clock();
  const tasks = fillQueuedDoc();
  store.value = { schema: 1, tasks, next_id: tasks.length };

  const prompt = "😀".repeat(20_000); // 4-byte code points: the cut must be byte-aware
  const result = await enqueueTask(store, { title: "capped", prompt }, now);
  assert.equal(result.task.prompt_truncated, true);
  assert.ok(result.task.prompt && result.task.prompt.length > 0, "prompt should keep a prefix");
  assert.ok(result.task.prompt!.length < prompt.length);
  assert.ok(prompt.startsWith(result.task.prompt!), "kept prompt must be a prefix");
  assert.equal(
    Buffer.from(result.task.prompt!, "utf8").toString("utf8"),
    result.task.prompt,
    "truncation must not split a surrogate pair",
  );
  assert.ok(
    Buffer.byteLength(JSON.stringify(store.value), "utf8") <= MAX_DOC_BYTES,
    "serialized doc must fit the budget",
  );
});

test("queue: complete caps its result to the remaining budget and flags truncation", async () => {
  const store = new MemoryStore();
  const now = clock();
  const target = seedTask("task-0001", "queued");
  const tasks = fillQueuedDoc([target]);
  store.value = { schema: 1, tasks, next_id: tasks.length };

  const claimed = await claimTask(store, { worker: "w1", task_id: "task-0001" }, now);
  assert.equal(claimed.claimed, true);
  const bigResult = "r".repeat(20_000);
  const done = await completeTask(
    store,
    { id: "task-0001", worker: "w1", result: bigResult },
    now,
  );
  assert.equal(done.task.status, "done");
  assert.equal(done.task.result_truncated, true);
  assert.ok(done.task.result && done.task.result.length > 0);
  assert.ok(done.task.result!.length < bigResult.length);
  assert.ok(bigResult.startsWith(done.task.result!));
  assert.ok(
    Buffer.byteLength(JSON.stringify(store.value), "utf8") <= MAX_DOC_BYTES,
    "completing must never push the doc past its budget",
  );
  const stored = store.value as { tasks: QueueTask[] };
  assert.equal(stored.tasks.length, tasks.length, "active tasks must not be pruned");
  assert.equal(
    stored.tasks.find((task) => task.id === "task-0001")?.result,
    done.task.result,
  );
});

test("queue: next_id survives claim/complete instead of being derived from pruned tasks", async () => {
  const store = new MemoryStore();
  const now = clock();
  store.value = {
    schema: 1,
    next_id: 42,
    tasks: [seedTask("task-0001", "queued")],
  };
  const enqueued = await enqueueTask(store, { title: "fresh" }, now);
  assert.equal(enqueued.task.id, "task-0043");
  await claimTask(store, { worker: "w1", task_id: "task-0043" }, now);
  await completeTask(store, { id: "task-0043", worker: "w1", result: "ok" }, now);
  assert.equal((store.value as { next_id: number }).next_id, 43);
});

test("queue: backoff is exponential, capped and jittered", () => {
  assert.equal(queueBackoffMs(1, () => 0), 13);
  assert.equal(queueBackoffMs(1, () => 1), 25);
  assert.equal(queueBackoffMs(2, () => 1), 50);
  assert.equal(queueBackoffMs(3, () => 1), 100);
  assert.equal(queueBackoffMs(4, () => 1), 200);
  assert.equal(queueBackoffMs(5, () => 1), 400);
  assert.equal(queueBackoffMs(6, () => 1), 500);
  assert.equal(queueBackoffMs(30, () => 1), 500);
  assert.equal(queueBackoffMs(30, () => 0), 250);
  assert.notEqual(queueBackoffMs(4, () => 0.1), queueBackoffMs(4, () => 0.9));
});

test("queue: CAS conflicts retry past the old five-attempt cap with backoff", async () => {
  const store = new MemoryStore();
  store.conflicts = 6; // six rejected writes: the old MAX_ATTEMPTS=5 would have failed
  const started = Date.now();
  const result = await enqueueTask(store, { title: "retry hard" });
  const elapsed = Date.now() - started;
  assert.equal(result.task.id, "task-0001");
  assert.equal(store.writes, 1);
  assert.equal(store.conflicts, 0);
  assert.ok(elapsed >= 500, `retries must back off, took ${elapsed}ms`);
});

test("queue: truncate preserves surrogate pairs and flags prompt_truncated", async () => {
  const store = new MemoryStore();
  // Put an emoji right across the 20,000 UTF-16 code unit boundary.
  const prompt = "a".repeat(19_999) + "😀tail";
  const enqueued = await enqueueTask(store, { title: "emoji prompt", prompt });
  assert.equal(enqueued.task.prompt_truncated, true);
  assert.equal(enqueued.task.prompt?.length, 19_999);
  assert.equal(
    Buffer.from(enqueued.task.prompt!, "utf8").toString("utf8"),
    enqueued.task.prompt,
  );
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
