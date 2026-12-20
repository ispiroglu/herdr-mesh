import { execFile } from "node:child_process";
export const DEFAULT_TIMEOUT_MS = 30_000;
// herdr read/wait commands can block; give them generous headroom over the CLI's own --timeout.
export const MAX_BUFFER = 8 * 1024 * 1024;
export class HerdrError extends Error {
    constructor(message) {
        super(message);
        this.name = "HerdrError";
    }
}
export function herdrBin() {
    return process.env.HERDR_BIN ?? "herdr";
}
export function hcBin() {
    return process.env.HC_BIN ?? "hc";
}
/**
 * Run a CLI binary and parse the trailing JSON line.
 *
 * Both herdr and hc print newline-delimited JSON for most commands
 * (e.g. `{"id":...,"result":{...},"type":...}`). We parse the last JSON line
 * when possible and also return the raw stdout for non-JSON commands.
 */
export function execCli(spec, args, opts = {}) {
    const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
        execFile(spec.bin, args, { timeout, maxBuffer: MAX_BUFFER, encoding: "utf8" }, (error, stdout, stderr) => {
            const out = stdout ?? "";
            const err = stderr ?? "";
            if (error) {
                const code = error.code;
                if (code === "ENOENT") {
                    reject(new HerdrError(`${spec.label} CLI not found (tried "${spec.bin}"). ${spec.missingHint}`));
                    return;
                }
                if (error.killed) {
                    reject(new HerdrError(`${spec.label} command timed out after ${timeout}ms: ${spec.label} ${args.join(" ")}`));
                    return;
                }
                // Non-zero exit: surface stderr/stdout so the agent sees the real reason
                // (e.g. server not running, unknown target).
                const detail = formatCliError(err, out, error.message);
                reject(new HerdrError(`${spec.label} ${args.join(" ")} failed: ${detail}`));
                return;
            }
            resolve({ json: tryParseJson(out), stdout: out, stderr: err });
        });
    });
}
/** Pull the human-readable bit out of a CLI error payload (hc prints JSON errors). */
export function formatCliError(stderr, stdout, fallback) {
    const raw = (stderr || stdout || fallback).trim();
    const parsed = tryParseJson(raw);
    if (parsed && typeof parsed === "object") {
        const info = parsed;
        if (info.error) {
            const kind = info.error.data?.kind ?? info.error.kind;
            const hint = info.error.data?.hint ?? info.error.hint;
            const parts = [info.error.message ?? raw];
            if (kind)
                parts.push(`(${kind})`);
            if (hint)
                parts.push(`— ${hint}`);
            return parts.join(" ");
        }
        if (info.message)
            return info.message;
    }
    return raw;
}
/** Parse the last non-empty line as JSON; CLIs emit one JSON object per command. */
export function tryParseJson(stdout) {
    const lines = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (line.startsWith("{") || line.startsWith("[")) {
            try {
                return JSON.parse(line);
            }
            catch {
                // not JSON after all; fall through
            }
        }
    }
    return undefined;
}
async function binaryExists(bin) {
    return new Promise((resolve) => {
        execFile(bin, ["--version"], { timeout: 5_000 }, (error) => {
            const code = error?.code;
            // Any error other than ENOENT still proves a binary answered on PATH.
            resolve(code !== "ENOENT");
        });
    });
}
async function hcStatusOk() {
    return new Promise((resolve) => {
        execFile(hcBin(), ["server", "status"], { timeout: 8_000 }, (error) => {
            resolve(!error);
        });
    });
}
/**
 * Pick the runtime adapter.
 *
 * `HERDR_MESH_RUNTIME=hc|herdr` wins. Otherwise auto-detect: keep herdr 0.9.5
 * when its binary exists (the original target), and fall back to hc
 * (herdr-core) when herdr is absent and `hc server status` succeeds.
 */
export async function detectRuntime(deps = {}) {
    const env = deps.env ?? process.env;
    const forced = env.HERDR_MESH_RUNTIME?.trim().toLowerCase();
    if (forced) {
        if (forced === "hc" || forced === "herdr")
            return forced;
        throw new HerdrError(`unknown HERDR_MESH_RUNTIME "${forced}" (expected "hc" or "herdr")`);
    }
    const hasHerdr = await (deps.hasHerdr ?? (() => binaryExists(herdrBin())))();
    if (hasHerdr)
        return "herdr";
    const statusOk = await (deps.hcStatusOk ?? hcStatusOk)();
    return statusOk ? "hc" : "herdr";
}
let runtimePromise;
export function getRuntime() {
    if (!runtimePromise) {
        runtimePromise = detectRuntime().catch((err) => {
            // Do not cache a failed probe; a later call can retry.
            runtimePromise = undefined;
            throw err;
        });
    }
    return runtimePromise;
}
/** Test hook: forget the cached auto-detection (e.g. after changing env). */
export function resetRuntimeCache() {
    runtimePromise = undefined;
}
//# sourceMappingURL=runtime.js.map