import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";

export type Runtime = "hc" | "herdr";

export const DEFAULT_TIMEOUT_MS = 30_000;
// herdr read/wait commands can block; give them generous headroom over the CLI's own --timeout.
export const MAX_BUFFER = 8 * 1024 * 1024;

export interface HerdrResult {
  /** Parsed JSON object when the CLI emitted JSON, otherwise undefined. */
  json?: unknown;
  /** Raw stdout text (always present). */
  stdout: string;
  /** Raw stderr text. */
  stderr: string;
}

export class HerdrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HerdrError";
  }
}

/**
 * Resolve a binary name to an absolute path once and cache it.
 *
 * Node's execFile/spawn run an execvp-style PATH search on every call, and on
 * macOS each skipped PATH entry costs ~5 ms (with a dead $HOME entry early in
 * PATH every `hc` spawn took ~40 ms instead of ~6 ms). Resolving once turns
 * that into a single probe per process.
 */
const binCache = new Map<string, string>();

export function resolveBin(name: string): string {
  const hit = binCache.get(name);
  if (hit) return hit;
  let resolved = name;
  if (isAbsolute(name)) {
    resolved = name;
  } else if (name.includes("/") || name.includes("\\")) {
    resolved = resolve(name);
  } else {
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      if (!dir) continue;
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        resolved = candidate;
        break;
      } catch {
        /* keep scanning PATH */
      }
    }
  }
  // Cache only real answers: an unresolved bare name keeps its native PATH
  // search so a binary installed later in the session is still found.
  if (resolved !== name) binCache.set(name, resolved);
  return resolved;
}

/** Test hook: forget cached binary resolutions (e.g. after changing PATH/HC_BIN). */
export function resetBinCache(): void {
  binCache.clear();
}

export function herdrBin(): string {
  return resolveBin(process.env.HERDR_BIN ?? "herdr");
}

export function hcBin(): string {
  return resolveBin(process.env.HC_BIN ?? "hc");
}

/**
 * Run a CLI binary and parse the trailing JSON line.
 *
 * Both herdr and hc print newline-delimited JSON for most commands
 * (e.g. `{"id":...,"result":{...},"type":...}`). We parse the last JSON line
 * when possible and also return the raw stdout for non-JSON commands.
 */
export function execCli(
  spec: { bin: string; label: string; missingHint: string },
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<HerdrResult> {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise<HerdrResult>((resolve, reject) => {
    execFile(
      spec.bin,
      args,
      { timeout, maxBuffer: MAX_BUFFER, encoding: "utf8" },
      (error, stdout, stderr) => {
        const out = stdout ?? "";
        const err = stderr ?? "";

        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            reject(
              new HerdrError(
                `${spec.label} CLI not found (tried "${spec.bin}"). ${spec.missingHint}`,
              ),
            );
            return;
          }
          if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            reject(
              new HerdrError(
                `${spec.label} ${args.join(" ")} produced more than ${MAX_BUFFER} bytes of output (maxBuffer); request fewer lines or a narrower range`,
              ),
            );
            return;
          }
          if ((error as { killed?: boolean }).killed) {
            reject(
              new HerdrError(
                `${spec.label} command timed out after ${timeout}ms: ${spec.label} ${args.join(" ")}`,
              ),
            );
            return;
          }
          // Non-zero exit: surface stderr/stdout so the agent sees the real reason
          // (e.g. server not running, unknown target).
          const detail = formatCliError(err, out, error.message);
          reject(
            new HerdrError(`${spec.label} ${args.join(" ")} failed: ${detail}`),
          );
          return;
        }

        resolve({ json: tryParseJson(out), stdout: out, stderr: err });
      },
    );
  });
}

/** Pull the human-readable bit out of a CLI error payload (hc prints JSON errors). */
export function formatCliError(stderr: string, stdout: string, fallback: string): string {
  const raw = (stderr || stdout || fallback).trim();
  const parsed = tryParseJson(raw);
  if (parsed && typeof parsed === "object") {
    const info = parsed as {
      error?: { message?: string; kind?: string; hint?: string; data?: { kind?: string; hint?: string } };
      message?: string;
    };
    if (info.error) {
      const kind = info.error.data?.kind ?? info.error.kind;
      const hint = info.error.data?.hint ?? info.error.hint;
      const parts = [info.error.message ?? raw];
      if (kind) parts.push(`(${kind})`);
      if (hint) parts.push(`— ${hint}`);
      return parts.join(" ");
    }
    if (info.message) return info.message;
  }
  return raw;
}

/** Parse the last non-empty line as JSON; CLIs emit one JSON object per command. */
export function tryParseJson(stdout: string): unknown {
  const lines = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith("{") || line.startsWith("[")) {
      try {
        return JSON.parse(line);
      } catch {
        // not JSON after all; fall through
      }
    }
  }
  return undefined;
}

async function binaryExists(bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(bin, ["--version"], { timeout: 5_000 }, (error) => {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      // Any error other than ENOENT still proves a binary answered on PATH.
      resolve(code !== "ENOENT");
    });
  });
}

async function hcStatusOk(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(hcBin(), ["server", "status"], { timeout: 8_000 }, (error) => {
      resolve(!error);
    });
  });
}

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
export async function detectRuntime(deps: DetectDeps = {}): Promise<Runtime> {
  const env = deps.env ?? process.env;
  const forced = env.HERDR_MESH_RUNTIME?.trim().toLowerCase();
  if (forced) {
    if (forced === "hc" || forced === "herdr") return forced;
    throw new HerdrError(
      `unknown HERDR_MESH_RUNTIME "${forced}" (expected "hc" or "herdr")`,
    );
  }

  const hasHerdr = await (deps.hasHerdr ?? (() => binaryExists(herdrBin())))();
  if (hasHerdr) return "herdr";
  const statusOk = await (deps.hcStatusOk ?? hcStatusOk)();
  return statusOk ? "hc" : "herdr";
}

let runtimePromise: Promise<Runtime> | undefined;

export function getRuntime(): Promise<Runtime> {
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
export function resetRuntimeCache(): void {
  runtimePromise = undefined;
}
