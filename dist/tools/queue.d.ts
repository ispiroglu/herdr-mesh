import { type ToolDef } from "./types.js";
/**
 * Task queue persisted in herdr-core's versioned document `mesh.queue`.
 *
 * The hc CLI has no `doc` subcommand, so every read/write goes through
 * `hc connect` JSON-RPC (doc.get / doc.set). doc.set is compare-and-swap on
 * the version, which gives us optimistic concurrency; mutations retry on
 * `conflict`. Idempotency keys make enqueue safe to retry after a stalled wait,
 * because a timeout never proves the previous call did not land.
 */
export declare const QUEUE_DOC = "mesh.queue";
export type TaskStatus = "queued" | "claimed" | "done" | "failed";
export interface QueueTask {
    id: string;
    title: string;
    prompt?: string;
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
export interface QueueStore {
    get(name: string): Promise<{
        value: unknown;
        version: number;
    }>;
    set(name: string, value: unknown, version: number): Promise<{
        version: number;
    }>;
}
declare function isConflict(err: unknown): boolean;
export { isConflict as isQueueConflict };
export declare const hcDocStore: QueueStore;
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
export declare function enqueueTask(store: QueueStore, input: EnqueueInput, now?: () => string): Promise<EnqueueResult>;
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
export declare function claimTask(store: QueueStore, input: ClaimInput, now?: () => string): Promise<ClaimResult>;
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
export declare function completeTask(store: QueueStore, input: CompleteInput, now?: () => string): Promise<CompleteResult>;
export interface ListInput {
    status?: TaskStatus;
    limit?: number;
    include_results?: boolean;
}
export interface ListResult {
    total: number;
    returned: number;
    truncated: boolean;
    tasks: Array<Record<string, unknown>>;
}
export declare function listTasks(store: QueueStore, input?: ListInput): Promise<ListResult>;
export declare const queueTools: ToolDef[];
