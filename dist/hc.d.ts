import { MAX_BUFFER, HerdrError, tryParseJson, type HerdrResult } from "./runtime.js";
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
    /** Agent kind or program; mapped through mapAgentKind (agy -> antigravity). */
    kind: string;
    /** Extra arguments after the program name. */
    argv?: string[];
    cwd?: string;
    labels?: Record<string, string>;
    parent?: string;
    /** Default true: start and return at once (hc run --bg). */
    bg?: boolean;
}
/** Build `hc run` argv for starting an agent/terminal in the background. */
export declare function buildHcRunArgs(spec: HcRunSpec): string[];
export declare class HcRpcError extends HerdrError {
    readonly kind?: string | undefined;
    readonly code?: number | undefined;
    constructor(message: string, kind?: string | undefined, code?: number | undefined);
}
/**
 * Call one herdr-core JSON-RPC method over `hc connect`.
 *
 * The hc CLI exposes no `doc` subcommand; doc.get/doc.set (and anything else
 * without a CLI wrapper) go through `hc connect --json`, one request per child.
 */
export declare function rpcHc(method: string, params?: Record<string, unknown>, opts?: {
    timeoutMs?: number;
}): Promise<unknown>;
export { HerdrError, tryParseJson, MAX_BUFFER };
