import { MAX_BUFFER, HerdrError, tryParseJson, type HerdrResult } from "./runtime.js";
/**
 * herdr-core has no literal-text-without-Enter send: `hc send` always pastes
 * and submits. Shared so tools can refuse up front, before resolving a pane.
 */
export declare const HC_SEND_TEXT_UNSUPPORTED = "hc runtime adapter: herdr-core has no text-without-Enter send (`hc send` always pastes and submits); use herdr_relay or herdr_handoff";
export declare function mapAgentKind(kind: string): string;
export declare function runHcCli(args: string[], opts?: {
    timeoutMs?: number;
}): Promise<HerdrResult>;
/** ms from herdr's `--timeout` become whole seconds for hc's `--timeout`. */
export declare function msToHcSeconds(ms: unknown): string;
/**
 * Translate an upstream herdr 0.9.5 CLI argv into an hc (herdr-core) argv.
 *
 * herdr's agent/pane vocabulary maps onto terminals (`hc ls|get|read|send|wait`).
 * Commands with no herdr-core equivalent throw a HerdrError naming the gap
 * instead of guessing at semantics.
 */
export declare function translateHerdrToHc(argv: string[]): string[];
export interface HcRunSpec {
    /** Terminal name (hc: 1-32 chars of a-z 0-9 - _ .). */
    name?: string;
    /**
     * Agent kind or executable to run on PATH (e.g. `pi`, `agy`, `claude`).
     * Passed through verbatim — NOT `mapAgentKind`, because `antigravity` is
     * only what `hc ls`/`hc get` reports as the detected kind.
     */
    kind?: string;
    /**
     * Optional hc template name (e.g. `agy-helium`, `pi-deepseek`).
     * Takes precedence over `kind`; initial task goes in `argv`.
     */
    template?: string;
    /** Extra arguments after the program name (or task string(s) for a template). */
    argv?: string[];
    cwd?: string;
    labels?: Record<string, string>;
    parent?: string;
    /** Default true: start and return at once (hc run --bg). */
    bg?: boolean;
}
/** Build `hc run` argv for starting an agent, program, or template in the background. */
export declare function buildHcRunArgs(spec: HcRunSpec): string[];
export declare class HcRpcError extends HerdrError {
    readonly kind?: string | undefined;
    readonly code?: number | undefined;
    constructor(message: string, kind?: string | undefined, code?: number | undefined);
}
/**
 * Cap on a single JSON-RPC response line from `hc connect`.
 *
 * spawn has no `maxBuffer` like execFile, and one shared connection carries
 * every response: without a cap a wedged/hostile child could grow this process
 * until the OS kills it and takes every mesh tool in the session with it.
 * herdr-core itself caps documents at 1 MiB, so real responses are far below.
 */
export declare const MAX_RPC_RESPONSE_BYTES: number;
/** Close the shared `hc connect` child, e.g. when the MCP transport closes. */
export declare function disposeRpcConnection(): void;
/** Test hook: drop the shared connection (same as dispose, rejects in-flight). */
export declare function resetRpcConnection(): void;
/**
 * Call one herdr-core JSON-RPC method over the shared `hc connect --json` child.
 *
 * The hc CLI exposes no `doc` subcommand; doc.get/doc.set (and anything else
 * without a CLI wrapper) go through `hc connect --json`. That channel is a full
 * pipelined JSON-RPC stream, so one child per process serves every request:
 * a persistent call costs ~0.1 ms instead of ~50 ms for a fresh spawn (plus
 * the get->set window that used to make concurrent queue writers collide is
 * milliseconds wide instead of ~50 ms).
 *
 * The child is respawned lazily after a crash/EOF, every request carries its
 * own timeout so one stuck call cannot wedge the others, and the connection is
 * torn down on process exit.
 */
export declare function rpcHc(method: string, params?: Record<string, unknown>, opts?: {
    timeoutMs?: number;
}): Promise<unknown>;
export { HerdrError, tryParseJson, MAX_BUFFER };
