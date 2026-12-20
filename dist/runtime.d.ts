export type Runtime = "hc" | "herdr";
export declare const DEFAULT_TIMEOUT_MS = 30000;
export declare const MAX_BUFFER: number;
export interface HerdrResult {
    /** Parsed JSON object when the CLI emitted JSON, otherwise undefined. */
    json?: unknown;
    /** Raw stdout text (always present). */
    stdout: string;
    /** Raw stderr text. */
    stderr: string;
}
export declare class HerdrError extends Error {
    constructor(message: string);
}
export declare function resolveBin(name: string): string;
/** Test hook: forget cached binary resolutions (e.g. after changing PATH/HC_BIN). */
export declare function resetBinCache(): void;
export declare function herdrBin(): string;
export declare function hcBin(): string;
/**
 * Run a CLI binary and parse the trailing JSON line.
 *
 * Both herdr and hc print newline-delimited JSON for most commands
 * (e.g. `{"id":...,"result":{...},"type":...}`). We parse the last JSON line
 * when possible and also return the raw stdout for non-JSON commands.
 */
export declare function execCli(spec: {
    bin: string;
    label: string;
    missingHint: string;
}, args: string[], opts?: {
    timeoutMs?: number;
}): Promise<HerdrResult>;
/** Pull the human-readable bit out of a CLI error payload (hc prints JSON errors). */
export declare function formatCliError(stderr: string, stdout: string, fallback: string): string;
/** Parse the last non-empty line as JSON; CLIs emit one JSON object per command. */
export declare function tryParseJson(stdout: string): unknown;
export interface DetectDeps {
    env?: NodeJS.ProcessEnv;
    hasHerdr?: () => Promise<boolean>;
    hcStatusOk?: () => Promise<boolean>;
}
/**
 * Pick the runtime adapter.
 *
 * `HERDR_MESH_RUNTIME=hc|herdr` wins. Otherwise auto-detect: keep herdr 0.9.5
 * when its binary exists (the original target), and fall back to hc
 * (herdr-core) when herdr is absent and `hc server status` succeeds.
 */
export declare function detectRuntime(deps?: DetectDeps): Promise<Runtime>;
export declare function getRuntime(): Promise<Runtime>;
/** Test hook: forget the cached auto-detection (e.g. after changing env). */
export declare function resetRuntimeCache(): void;
