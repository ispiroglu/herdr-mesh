import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { HerdrError, getRuntime } from "../runtime.js";
import { HcRpcError, rpcHc, runHcCli } from "../hc.js";
import { type ToolDef, type ToolResult, ok } from "./types.js";

/**
 * Task queue persisted in herdr-core's versioned document `mesh.queue`.
 *
 * The hc CLI has no `doc` subcommand, so every read/write goes through
 * `hc connect` JSON-RPC (doc.get / doc.set). doc.set is compare-and-swap on
 * the version, which gives us optimistic concurrency; mutations retry on
 * `conflict`. Idempotency keys make enqueue safe to retry after a stalled wait,
 * because a timeout never proves the previous call did not land.
 *
 * herdr-core rejects any doc above 1 MiB of serialized JSON with
 * `invalid_params` (not a conflict, so nothing retries it) - which would brick
 * every later enqueue/claim/complete. Every write therefore prunes to
 * MAX_DOC_BYTES first: oldest finished tasks go first, and a payload that still
 * doesn't fit is capped or refused before doc.set is attempted.
 */
export const QUEUE_DOC = "mesh.queue";
export const MAX_DOC_BYTES = 900 * 1024;
const MAX_ATTEMPTS = 10;
const BACKOFF_BASE_MS = 25;
const BACKOFF_MAX_MS = 500;
const MAX_TASKS = 500;
const MAX_TITLE = 500;
const MAX_TEXT = 20_000;
const MAX_KEY = 200;
const RESULT_PREVIEW = 200;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

export type TaskStatus = "queued" | "claimed" | "done" | "failed";

export interface QueueTask {
  id: string;
  title: string;
  prompt?: string;
  prompt_truncated?: boolean;
  status: TaskStatus;
  idempotency_key?: string;
  labels?: Record<string, string>;
  created_at: string;
  updated_at: string;
  claimed_by?: string;
  claimed_at?: string;
  completed_at?: string;
  result?: string;
  result_truncated?: boolean;
}

interface QueueDoc {
  schema: 1;
  tasks: QueueTask[];
  /** Highest task number ever issued; keeps pruning from reusing a published id. */
  next_id: number;
}

export interface QueueStore {
  get(name: string): Promise<{ value: unknown; version: number }>;
  set(name: string, value: unknown, version: number): Promise<{ version: number }>;
}

function isConflict(err: unknown): boolean {
  if (err instanceof HcRpcError && err.kind === "conflict") return true;
  const message = err instanceof Error ? err.message : String(err);
  return /\bconflict\b/i.test(message);
}

export { isConflict as isQueueConflict };

export const hcDocStore: QueueStore = {
  async get(name: string) {
    if ((await getRuntime()) !== "hc") {
      throw new HerdrError(
        "the task queue uses herdr-core doc.get/doc.set; it requires the hc runtime (set HERDR_MESH_RUNTIME=hc or run on herdr-core)",
      );
    }
    const result = (await rpcHc("doc.get", { name })) as {
      value: unknown;
      version: number;
    };
    return { value: result?.value ?? null, version: Number(result?.version ?? 0) };
  },
  async set(name: string, value: unknown, version: number) {
    if ((await getRuntime()) !== "hc") {
      throw new HerdrError(
        "the task queue uses herdr-core doc.get/doc.set; it requires the hc runtime (set HERDR_MESH_RUNTIME=hc or run on herdr-core)",
      );
    }
    const result = (await rpcHc("doc.set", { name, value, version })) as {
      version: number;
    };
    return { version: Number(result?.version ?? 0) };
  },
};

function maxTaskNumber(tasks: QueueTask[]): number {
  let max = 0;
  for (const task of tasks) {
    const match = /^task-(\d+)$/.exec(task.id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max;
}

function parseQueueDoc(value: unknown): QueueDoc {
  if (value === null || value === undefined) {
    return { schema: 1, tasks: [], next_id: 0 };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new HerdrError(
      `document "${QUEUE_DOC}" exists but is not a queue object; refusing to overwrite it`,
    );
  }
  const raw = (value as { tasks?: unknown }).tasks;
  if (!Array.isArray(raw)) {
    throw new HerdrError(
      `document "${QUEUE_DOC}" has no tasks array; refusing to overwrite it`,
    );
  }
  const tasks: QueueTask[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as QueueTask).id === "string" &&
      typeof (item as QueueTask).title === "string" &&
      typeof (item as QueueTask).status === "string"
    ) {
      tasks.push(item as QueueTask);
    }
  }
  const storedNext = Number((value as { next_id?: unknown }).next_id);
  const next_id = Math.max(
    Number.isFinite(storedNext) && storedNext > 0 ? Math.floor(storedNext) : 0,
    maxTaskNumber(tasks),
  );
  return { schema: 1, tasks, next_id };
}

function docWithTasks(doc: QueueDoc, tasks: QueueTask[]): QueueDoc {
  return { schema: 1, tasks, next_id: doc.next_id };
}

function docBytes(doc: QueueDoc): number {
  return Buffer.byteLength(JSON.stringify(doc), "utf8");
}

function isFinished(task: QueueTask): boolean {
  return task.status === "done" || task.status === "failed";
}

/**
 * Store `text` in `target[field]` only as far as MAX_DOC_BYTES allows, measuring
 * the real serialized size (JSON escaping included). Returns what was kept.
 */
function fitJsonStringField(
  doc: QueueDoc,
  target: QueueTask,
  field: "prompt" | "result",
  text: string,
): { text: string; truncated: boolean } {
  delete target[field];
  const base = docBytes(doc);
  target[field] = "";
  const emptyCost = docBytes(doc) - base; // key, colon, quotes, separator
  delete target[field];
  // Replacing "" with JSON.stringify(text) adds encoded(text) - 2 bytes.
  const allowedEncoded = MAX_DOC_BYTES - base - emptyCost + 2;
  const encoded = (value: string) => Buffer.byteLength(JSON.stringify(value), "utf8");
  if (allowedEncoded < 2) return { text: "", truncated: true };
  if (encoded(text) <= allowedEncoded) {
    target[field] = text;
    return { text, truncated: false };
  }
  let lo = 0;
  let hi = text.length;
  let best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (encoded(text.slice(0, mid)) <= allowedEncoded) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  let cut = text.slice(0, best);
  const code = cut.charCodeAt(cut.length - 1);
  // Never leave half of a surrogate pair at the cut.
  if (code >= 0xd800 && code <= 0xdbff) cut = cut.slice(0, -1);
  if (cut.length === 0) return { text: "", truncated: true };
  target[field] = cut;
  return { text: cut, truncated: true };
}

function overBudgetError(bytes: number, active: number): HerdrError {
  return new HerdrError(
    `mesh.queue is ${bytes} bytes with ${active} active task(s), over its ${MAX_DOC_BYTES}-byte budget ` +
      `(herdr-core rejects documents above 1 MiB of JSON); complete or drain tasks before writing more`,
  );
}

/**
 * Keep the document under MAX_DOC_BYTES before every doc.set.
 *
 * `protectId` is the task this mutation just produced (enqueued/claimed/
 * completed): its payload is the only one we may shrink here. Finished tasks
 * are pruned oldest-first; active tasks are never dropped.
 */
function enforceDocBudget(doc: QueueDoc, protectId: string | undefined): QueueDoc {
  let bytes = docBytes(doc);
  if (bytes <= MAX_DOC_BYTES) return doc;

  // 1. Drop the oldest finished tasks; they are the only ones safe to lose.
  //    Track estimated freed bytes instead of re-stringifying the entire ~1 MiB
  //    document on every splice, then verify once the estimate hits the budget.
  let estimated = bytes;
  while (estimated > MAX_DOC_BYTES) {
    const index = doc.tasks.findIndex(
      (task) => task.id !== protectId && isFinished(task),
    );
    if (index < 0) break;
    const [removed] = doc.tasks.splice(index, 1);
    estimated -= Buffer.byteLength(JSON.stringify(removed), "utf8") + 1;
    if (estimated <= MAX_DOC_BYTES) {
      bytes = docBytes(doc);
      estimated = bytes;
    }
  }
  bytes = docBytes(doc);
  if (bytes <= MAX_DOC_BYTES) return doc;

  // 2. A finished task is done being read, so its prompt is dead weight.
  estimated = bytes;
  for (const task of doc.tasks) {
    if (task.id === protectId || !isFinished(task) || task.prompt === undefined) {
      continue;
    }
    const promptBytes =
      Buffer.byteLength(JSON.stringify(task.prompt), "utf8") +
      Buffer.byteLength('"prompt":,', "utf8");
    delete task.prompt;
    estimated -= promptBytes;
    if (estimated <= MAX_DOC_BYTES) {
      bytes = docBytes(doc);
      if (bytes <= MAX_DOC_BYTES) return doc;
      estimated = bytes;
    }
  }
  bytes = docBytes(doc);
  if (bytes <= MAX_DOC_BYTES) return doc;

  // 3. Active tasks alone fill the budget. Fit this write's payload into the
  //    space that is left, or refuse cleanly - never hit the 1 MiB ceiling.
  const target = protectId
    ? doc.tasks.find((task) => task.id === protectId)
    : undefined;
  if (!target) {
    throw overBudgetError(bytes, doc.tasks.length);
  }
  const previousPrompt = target.prompt;
  const previousResult = target.result;
  const promptWasTruncated = target.prompt_truncated === true;
  const resultWasTruncated = target.result_truncated === true;
  delete target.prompt;
  delete target.result;
  delete target.prompt_truncated;
  delete target.result_truncated;
  const base = docBytes(doc);
  if (base > MAX_DOC_BYTES) {
    throw overBudgetError(
      base,
      doc.tasks.filter((task) => !isFinished(task)).length,
    );
  }
  // Only an active task still needs its prompt; a task being completed is done.
  // The truncated flag is set before fitting so the fitter leaves room for it.
  if (previousPrompt !== undefined && !isFinished(target)) {
    target.prompt_truncated = true;
    const fitted = fitJsonStringField(doc, target, "prompt", previousPrompt);
    if (!fitted.truncated && !promptWasTruncated) delete target.prompt_truncated;
  }
  if (previousResult !== undefined) {
    target.result_truncated = true;
    const fitted = fitJsonStringField(doc, target, "result", previousResult);
    if (!fitted.truncated && !resultWasTruncated) delete target.result_truncated;
  }
  return doc;
}

type Mutation<T> = { doc: QueueDoc; value: T } | { skip: T };

/**
 * Jittered exponential backoff between CAS retries. Concurrent claimers that
 * collide must spread out instead of retrying in the same 50 ms window - a
 * tight retry loop is what made 8 concurrent claims livelock (3/8 failing after
 * 5 attempts on the old one-shot transport).
 */
export function queueBackoffMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const exponential = Math.min(
    BACKOFF_MAX_MS,
    BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1),
  );
  // Half-to-full jitter.
  return Math.round(exponential * (0.5 + random() * 0.5));
}

function mutatedTaskId(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const task = (value as { task?: unknown }).task;
  if (!task || typeof task !== "object") return undefined;
  const id = (task as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

async function updateDoc<T>(
  store: QueueStore,
  mutate: (doc: QueueDoc) => Mutation<T>,
): Promise<T> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const current = await store.get(QUEUE_DOC);
    const doc = parseQueueDoc(current.value);
    const outcome = mutate(doc);
    if ("skip" in outcome) return outcome.skip;
    const fitted = enforceDocBudget(
      outcome.doc,
      mutatedTaskId(outcome.value),
    );
    try {
      await store.set(QUEUE_DOC, fitted, current.version);
      return outcome.value;
    } catch (err) {
      if (isConflict(err) && attempt < MAX_ATTEMPTS) {
        await sleep(queueBackoffMs(attempt));
        continue;
      }
      throw err;
    }
  }
  throw new HerdrError(
    `"${QUEUE_DOC}" update conflicted ${MAX_ATTEMPTS} times; retry the call`,
  );
}

function truncate(value: string, max: number): { text: string; truncated: boolean } {
  if (value.length <= max) return { text: value, truncated: false };
  let cut = value.slice(0, max);
  const code = cut.charCodeAt(cut.length - 1);
  // Never leave half of a UTF-16 surrogate pair at the cut.
  if (code >= 0xd800 && code <= 0xdbff) cut = cut.slice(0, -1);
  return { text: cut, truncated: true };
}

function newQueueTask(
  id: string,
  input: EnqueueInput,
  timestamp: string,
): QueueTask {
  const prompt = input.prompt ? truncate(input.prompt, MAX_TEXT) : undefined;
  return {
    id,
    title: truncate(input.title, MAX_TITLE).text,
    prompt: prompt?.text,
    ...(prompt?.truncated ? { prompt_truncated: true } : {}),
    status: "queued",
    idempotency_key: input.idempotency_key
      ? truncate(input.idempotency_key, MAX_KEY).text
      : undefined,
    labels: input.labels && Object.keys(input.labels).length > 0 ? input.labels : undefined,
    created_at: timestamp,
    updated_at: timestamp,
  };
}

export interface EnqueueInput {
  title: string;
  prompt?: string;
  idempotency_key?: string;
  labels?: Record<string, string>;
}

export interface EnqueueResult {
  task: QueueTask;
  deduplicated: boolean;
}

export async function enqueueTask(
  store: QueueStore,
  input: EnqueueInput,
  now: () => string = () => new Date().toISOString(),
): Promise<EnqueueResult> {
  const title = String(input.title ?? "").trim();
  if (!title) throw new HerdrError("herdr_task_enqueue needs a non-empty title");
  const key = input.idempotency_key?.trim() || undefined;
  const timestamp = now();

  return updateDoc<EnqueueResult>(store, (doc) => {
    if (key) {
      const existing = doc.tasks.find((task) => task.idempotency_key === key);
      if (existing) {
        return { skip: { task: existing, deduplicated: true } };
      }
    }
    const tasks = [...doc.tasks];
    if (tasks.length >= MAX_TASKS) {
      // Bound the doc: drop the oldest finished tasks, never active ones.
      const finished = tasks.filter((task) => isFinished(task));
      if (finished.length === 0) {
        throw new HerdrError(
          `queue is full (${MAX_TASKS} active tasks); complete tasks before enqueueing more`,
        );
      }
      const drop = new Set(finished.slice(0, tasks.length - MAX_TASKS + 1).map((t) => t.id));
      for (let i = tasks.length - 1; i >= 0; i--) {
        if (drop.has(tasks[i].id)) tasks.splice(i, 1);
      }
    }
    const nextId = Math.max(doc.next_id, maxTaskNumber(tasks)) + 1;
    const task = newQueueTask(
      `task-${String(nextId).padStart(4, "0")}`,
      { ...input, title, idempotency_key: key },
      timestamp,
    );
    tasks.push(task);
    return {
      doc: { schema: 1, tasks, next_id: nextId },
      value: { task, deduplicated: false },
    };
  });
}

export interface ClaimInput {
  worker: string;
  task_id?: string;
}

export interface ClaimResult {
  task: QueueTask | null;
  claimed: boolean;
  already_claimed?: boolean;
  reason?: string;
}

export async function claimTask(
  store: QueueStore,
  input: ClaimInput,
  now: () => string = () => new Date().toISOString(),
): Promise<ClaimResult> {
  const worker = String(input.worker ?? "").trim();
  if (!worker) throw new HerdrError("herdr_task_claim needs a worker identifier");
  const requestedId = input.task_id?.trim() || undefined;
  const timestamp = now();

  return updateDoc<ClaimResult>(store, (doc) => {
    const index = requestedId
      ? doc.tasks.findIndex((task) => task.id === requestedId)
      : doc.tasks.findIndex((task) => task.status === "queued");
    if (index < 0) {
      if (requestedId) {
        throw new HerdrError(`task not found: ${requestedId}`);
      }
      return { skip: { task: null, claimed: false, reason: "no queued tasks" } };
    }
    const task = doc.tasks[index];
    if (task.status === "claimed" && task.claimed_by === worker) {
      return { skip: { task, claimed: true, already_claimed: true } };
    }
    if (task.status !== "queued") {
      throw new HerdrError(
        `task ${task.id} is ${task.status}${task.claimed_by ? ` by ${task.claimed_by}` : ""}; cannot claim`,
      );
    }
    const claimed: QueueTask = {
      ...task,
      status: "claimed",
      claimed_by: worker,
      claimed_at: timestamp,
      updated_at: timestamp,
    };
    const tasks = [...doc.tasks];
    tasks[index] = claimed;
    return { doc: docWithTasks(doc, tasks), value: { task: claimed, claimed: true } };
  });
}

export interface CompleteInput {
  id: string;
  worker?: string;
  result?: string;
  status?: "done" | "failed";
}

export interface CompleteResult {
  task: QueueTask;
  already_completed: boolean;
  worker_mismatch?: boolean;
}

export async function completeTask(
  store: QueueStore,
  input: CompleteInput,
  now: () => string = () => new Date().toISOString(),
): Promise<CompleteResult> {
  const id = String(input.id ?? "").trim();
  if (!id) throw new HerdrError("herdr_task_complete needs a task id");
  const status = input.status ?? "done";
  const timestamp = now();

  return updateDoc<CompleteResult>(store, (doc) => {
    const index = doc.tasks.findIndex((task) => task.id === id);
    if (index < 0) throw new HerdrError(`task not found: ${id}`);
    const task = doc.tasks[index];
    const mismatch =
      input.worker !== undefined &&
      task.claimed_by !== undefined &&
      input.worker !== task.claimed_by;
    if (task.status === "done" || task.status === "failed") {
      return {
        skip: {
          task,
          already_completed: true,
          ...(mismatch ? { worker_mismatch: true } : {}),
        },
      };
    }
    const completed: QueueTask = {
      ...task,
      status,
      completed_at: timestamp,
      updated_at: timestamp,
      claimed_by: task.claimed_by ?? input.worker,
    };
    if (input.result !== undefined) {
      const bounded = truncate(String(input.result), MAX_TEXT);
      completed.result = bounded.text;
      completed.result_truncated = bounded.truncated || undefined;
    }
    const tasks = [...doc.tasks];
    tasks[index] = completed;
    return {
      doc: docWithTasks(doc, tasks),
      value: {
        task: completed,
        already_completed: false,
        ...(mismatch ? { worker_mismatch: true } : {}),
      },
    };
  });
}

export interface ListInput {
  status?: TaskStatus;
  limit?: number;
  include_results?: boolean;
}

export interface ListResult {
  total: number;
  returned: number;
  truncated: boolean;
  /** Serialized size of the stored queue doc, against doc_budget_bytes. */
  doc_bytes: number;
  doc_budget_bytes: number;
  tasks: Array<Record<string, unknown>>;
}

export async function listTasks(
  store: QueueStore,
  input: ListInput = {},
): Promise<ListResult> {
  const current = await store.get(QUEUE_DOC);
  const doc = parseQueueDoc(current.value);
  const filtered = doc.tasks
    .filter((task) => (input.status ? task.status === input.status : true))
    // ISO-8601 timestamps and fixed-width task-000N ids are already byte-ordered;
    // localeCompare just builds a collation key per comparison.
    .sort((a, b) =>
      a.created_at === b.created_at
        ? a.id < b.id
          ? -1
          : a.id > b.id
            ? 1
            : 0
        : a.created_at < b.created_at
          ? -1
          : 1,
    );
  const limit = Math.min(
    Math.max(1, Math.floor(input.limit ?? DEFAULT_LIST_LIMIT)),
    MAX_LIST_LIMIT,
  );
  const page = filtered.slice(0, limit);
  const tasks = page.map((task) => {
    const summary: Record<string, unknown> = {
      id: task.id,
      title: task.title,
      status: task.status,
      created_at: task.created_at,
      updated_at: task.updated_at,
    };
    if (task.idempotency_key) summary.idempotency_key = task.idempotency_key;
    if (task.claimed_by) summary.claimed_by = task.claimed_by;
    if (task.claimed_at) summary.claimed_at = task.claimed_at;
    if (task.completed_at) summary.completed_at = task.completed_at;
    if (task.labels) summary.labels = task.labels;
    if (task.prompt) summary.has_prompt = true;
    if (task.prompt_truncated) summary.prompt_truncated = true;
    if (input.include_results) {
      if (task.result !== undefined) summary.result = task.result;
      if (task.result_truncated) summary.result_truncated = true;
    } else if (task.result !== undefined) {
      summary.result_preview = task.result.slice(0, RESULT_PREVIEW);
    }
    return summary;
  });
  return {
    total: filtered.length,
    returned: tasks.length,
    truncated: filtered.length > tasks.length,
    doc_bytes: Buffer.byteLength(JSON.stringify(current.value ?? null), "utf8"),
    doc_budget_bytes: MAX_DOC_BYTES,
    tasks,
  };
}

/** Best-effort `hc label <worker> task=<id>`; never fails the claim. */
async function labelWorker(worker: string, label: string): Promise<string> {
  try {
    if ((await getRuntime()) !== "hc") return "skipped (not the hc runtime)";
    await runHcCli(["label", worker, label, "--json"], { timeoutMs: 10_000 });
    return "set";
  } catch (err) {
    return `skipped (${err instanceof Error ? err.message : String(err)})`;
  }
}

/** Clear the worker's task label only when it still points at this task. */
async function clearWorkerLabel(worker: string, taskId: string): Promise<string> {
  try {
    if ((await getRuntime()) !== "hc") return "skipped (not the hc runtime)";
    const info = await runHcCli(["get", worker, "--json"], { timeoutMs: 10_000 });
    const labels = (info.json as { labels?: Record<string, string> } | undefined)?.labels ?? {};
    if (labels.task !== taskId) return "skipped (label points elsewhere)";
    await runHcCli(["label", worker, "task=", "--json"], { timeoutMs: 10_000 });
    return "cleared";
  } catch (err) {
    return `skipped (${err instanceof Error ? err.message : String(err)})`;
  }
}

const taskIdSchema = z
  .string()
  .regex(/^task-\d+$/)
  .describe("Task id returned by herdr_task_enqueue/herdr_task_list (e.g. task-0001).");

export const queueTools: ToolDef[] = [
  {
    name: "herdr_task_enqueue",
    description:
      "Enqueue a task in the shared herdr-core document `mesh.queue` (doc.get/doc.set). Pass `idempotency_key` so a retried enqueue after a stalled wait returns the existing task instead of duplicating it. The doc is kept under its byte budget by pruning the oldest finished tasks first; if active tasks fill it, the enqueue is refused rather than losing work.",
    inputSchema: {
      title: z.string().min(1).max(MAX_TITLE).describe("Short task title."),
      prompt: z
        .string()
        .max(MAX_TEXT)
        .optional()
        .describe("Full instructions for whoever claims the task."),
      idempotency_key: z
        .string()
        .max(MAX_KEY)
        .optional()
        .describe("Caller-chosen key; the same key returns the original task."),
      labels: z
        .record(z.string(), z.string())
        .optional()
        .describe("Free-form labels stored with the task."),
    },
    run: async (a): Promise<ToolResult> => {
      const result = await enqueueTask(hcDocStore, {
        title: String(a.title),
        prompt: a.prompt as string | undefined,
        idempotency_key: a.idempotency_key as string | undefined,
        labels: a.labels as Record<string, string> | undefined,
      });
      return ok(JSON.stringify(result, null, 2));
    },
  },
  {
    name: "herdr_task_claim",
    description:
      "Claim a queued task from `mesh.queue`. With `task_id` claims that task; otherwise claims the oldest queued task. Re-claiming a task already held by the same worker is idempotent. On the hc runtime the worker terminal is best-effort labelled task=<id>.",
    inputSchema: {
      worker: z
        .string()
        .min(1)
        .max(128)
        .describe("Worker identifier (on hc, the terminal address or name so it can be labelled)."),
      task_id: taskIdSchema.optional().describe("Specific task to claim (default: oldest queued)."),
    },
    run: async (a): Promise<ToolResult> => {
      const worker = String(a.worker);
      const result = await claimTask(hcDocStore, {
        worker,
        task_id: a.task_id as string | undefined,
      });
      const output: Record<string, unknown> = { ...result };
      if (result.task && result.claimed && !result.already_claimed) {
        output.terminal_label = await labelWorker(worker, `task=${result.task.id}`);
      }
      return ok(JSON.stringify(output, null, 2));
    },
  },
  {
    name: "herdr_task_complete",
    description:
      "Mark a claimed (or queued) task done or failed in `mesh.queue`, recording an optional bounded result. Completing an already finished task is idempotent. On the hc runtime the worker's task label is cleared if it still points at this task.",
    inputSchema: {
      id: taskIdSchema.describe("Task id to complete."),
      worker: z.string().optional().describe("Worker reporting completion."),
      status: z
        .enum(["done", "failed"])
        .optional()
        .describe("Final status (default: done)."),
      result: z
        .string()
        .max(MAX_TEXT)
        .optional()
        .describe("Result/output summary (bounded to 20000 chars and to the queue's byte budget; result_truncated reports cuts)."),
    },
    run: async (a): Promise<ToolResult> => {
      const result = await completeTask(hcDocStore, {
        id: String(a.id),
        worker: a.worker as string | undefined,
        status: a.status as "done" | "failed" | undefined,
        result: a.result as string | undefined,
      });
      const output: Record<string, unknown> = { ...result };
      const worker = result.task.claimed_by;
      if (worker && !result.already_completed) {
        output.terminal_label = await clearWorkerLabel(worker, result.task.id);
      }
      return ok(JSON.stringify(output, null, 2));
    },
  },
  {
    name: "herdr_task_list",
    description:
      "List tasks in `mesh.queue` (oldest first), optionally filtered by status. Returns bounded summaries (prompts/results are previews unless include_results=true); report includes total/returned/truncated and doc_bytes/doc_budget_bytes so nothing is silently cut off.",
    inputSchema: {
      status: z
        .enum(["queued", "claimed", "done", "failed"])
        .optional()
        .describe("Only tasks with this status."),
      limit: z
        .number()
        .int()
        .positive()
        .max(MAX_LIST_LIMIT)
        .optional()
        .describe(`Max tasks to return (default ${DEFAULT_LIST_LIMIT}).`),
      include_results: z
        .boolean()
        .optional()
        .describe("Include full stored results instead of 200-char previews."),
    },
    run: async (a): Promise<ToolResult> => {
      const result = await listTasks(hcDocStore, {
        status: a.status as TaskStatus | undefined,
        limit: a.limit as number | undefined,
        include_results: a.include_results as boolean | undefined,
      });
      return ok(JSON.stringify(result, null, 2));
    },
  },
];
