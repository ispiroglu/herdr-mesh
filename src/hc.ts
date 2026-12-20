import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_BUFFER,
  HerdrError,
  execCli,
  hcBin,
  tryParseJson,
  type HerdrResult,
} from "./runtime.js";

/**
 * herdr-core has no literal-text-without-Enter send: `hc send` always pastes
 * and submits. Shared so tools can refuse up front, before resolving a pane.
 */
export const HC_SEND_TEXT_UNSUPPORTED =
  "hc runtime adapter: herdr-core has no text-without-Enter send (`hc send` always pastes and submits); use herdr_relay or herdr_handoff";

/**
 * herdr-core 0.1.23 (`hc`) knows terminals, not agents/panes/tabs/workspaces.
 * Upstream mesh (herdr 0.9.5) says `agy`; herdr-core detects the same program
 * as `antigravity`. Everything else passes through unchanged.
 */
const HC_AGENT_KIND_MAP: Record<string, string> = {
  agy: "antigravity",
};

export function mapAgentKind(kind: string): string {
  return HC_AGENT_KIND_MAP[kind] ?? kind;
}

export function runHcCli(
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<HerdrResult> {
  return execCli(
    {
      bin: hcBin(),
      label: "hc",
      missingHint: "Install herdr-core or set HC_BIN to its path.",
    },
    args,
    opts,
  );
}

/** ms from herdr's `--timeout` become whole seconds for hc's `--timeout`. */
export function msToHcSeconds(ms: unknown): string {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "1";
  return String(Math.max(1, Math.ceil(value / 1000)));
}

/** Strip `--flag value` / bare flags into a small lookup while keeping positionals. */
function parseFlags(
  rest: string[],
  valueFlags: Set<string>,
  boolFlags: Set<string> = new Set(),
): { opts: Record<string, string[]>; pos: string[] } {
  const opts: Record<string, string[]> = {};
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (valueFlags.has(token)) {
      const value = rest[i + 1];
      if (value === undefined) {
        throw new HerdrError(`hc runtime adapter: ${token} needs a value`);
      }
      (opts[token] ??= []).push(value);
      i++;
    } else if (boolFlags.has(token)) {
      (opts[token] ??= []).push("true");
    } else if (token.startsWith("--")) {
      // Unknown flags are recorded so callers can reject them explicitly.
      opts[token] = ["true"];
    } else {
      pos.push(token);
    }
  }
  return { opts, pos };
}

function first(opts: Record<string, string[]>, flag: string): string | undefined {
  return opts[flag]?.[0];
}

/**
 * Translate an upstream herdr 0.9.5 CLI argv into an hc (herdr-core) argv.
 *
 * herdr's agent/pane vocabulary maps onto terminals (`hc ls|get|read|send|wait`).
 * Commands with no herdr-core equivalent throw a HerdrError naming the gap
 * instead of guessing at semantics.
 */
export function translateHerdrToHc(argv: string[]): string[] {
  const [group, sub, ...rest] = argv;

  if (group === "agent") {
    switch (sub) {
      case "list":
        return ["ls", "--json"];
      case "get": {
        return ["get", String(rest[0]), "--json"];
      }
      case "read": {
        const target = String(rest[0]);
        const { opts } = parseFlags(
          rest.slice(1),
          new Set(["--source", "--lines", "--format"]),
        );
        // hc has no `--source`; its read is screen + N lines of history.
        // Default to 0 (screen-only, matching `hc read --help`) so omitted
        // `--lines` does not scroll full-screen TUI apps.
        const lines = first(opts, "--lines") ?? "0";
        return ["read", target, "--lines", lines];
      }
      case "send-keys": {
        const target = String(rest[0]);
        const keys = rest.slice(1);
        return ["keys", target, ...keys, "--json"];
      }
      case "prompt": {
        const target = String(rest[0]);
        const text = String(rest[1]);
        const { opts } = parseFlags(
          rest.slice(2),
          new Set(["--until", "--timeout"]),
          new Set(["--wait"]),
        );
        // `--until` has no hc equivalent: hc's wait ends when the turn started
        // by the send ends, and reports the actual status word.
        const out = ["send", target, text];
        if (opts["--wait"]) out.push("--wait");
        const timeout = first(opts, "--timeout");
        if (timeout !== undefined) out.push("--timeout", msToHcSeconds(timeout));
        out.push("--json");
        return out;
      }
      case "wait": {
        const target = String(rest[0]);
        const { opts } = parseFlags(
          rest.slice(1),
          new Set(["--until", "--timeout"]),
        );
        const out = ["wait", target];
        const timeout = first(opts, "--timeout");
        if (timeout !== undefined) out.push("--timeout", msToHcSeconds(timeout));
        out.push("--json");
        return out;
      }
      case "start":
        throw new HerdrError(
          "hc runtime adapter: use herdr_agent_start, which maps agent start to `hc run --bg --name ... --cwd ...`",
        );
      case "rename":
      case "focus":
        throw new HerdrError(
          `hc runtime adapter: \`agent ${sub}\` is not supported by herdr-core (terminals have labels and names fixed at run; no UI focus)`,
        );
      default:
        throw new HerdrError(
          `hc runtime adapter: unsupported command \`agent ${sub ?? ""}\``,
        );
    }
  }

  if (group === "pane") {
    switch (sub) {
      case "list": {
        const { opts } = parseFlags(rest, new Set(["--workspace"]));
        if (opts["--workspace"]) {
          throw new HerdrError(
            "hc runtime adapter: herdr-core has no workspaces; drop the `workspace` filter",
          );
        }
        return ["ls", "--json"];
      }
      case "get":
        return ["get", String(rest[0]), "--json"];
      case "read": {
        const target = String(rest[0]);
        const { opts } = parseFlags(
          rest.slice(1),
          new Set(["--source", "--lines", "--format"]),
        );
        const lines = first(opts, "--lines") ?? "0";
        return ["read", target, "--lines", lines];
      }
      case "wait-output": {
        const target = String(rest[0]);
        const { opts } = parseFlags(
          rest.slice(1),
          new Set(["--match", "--regex", "--source", "--lines", "--timeout"]),
          new Set(["--raw"]),
        );
        if (opts["--regex"]) {
          throw new HerdrError(
            "hc runtime adapter: `pane wait-output --regex` is not supported; `hc wait --output` matches plain text only",
          );
        }
        const match = first(opts, "--match");
        if (match === undefined) {
          throw new HerdrError(
            "hc runtime adapter: `pane wait-output` needs a match string",
          );
        }
        const out = ["wait", target, "--output", match];
        const timeout = first(opts, "--timeout");
        if (timeout !== undefined) out.push("--timeout", msToHcSeconds(timeout));
        out.push("--json");
        return out;
      }
      case "split":
        throw new HerdrError(
          "hc runtime adapter: herdr-core has no pane split; start a new terminal with herdr_agent_start (`hc run`)",
        );
      case "run": {
        const target = String(rest[0]);
        const command = String(rest[1]);
        return ["send", target, command, "--json"];
      }
      case "send-text":
        throw new HerdrError(HC_SEND_TEXT_UNSUPPORTED);
      case "send-keys": {
        const target = String(rest[0]);
        const keys = rest.slice(1);
        return ["keys", target, ...keys, "--json"];
      }
      case "close":
        return ["kill", String(rest[0]), "--json"];
      case "rename":
        throw new HerdrError(
          "hc runtime adapter: `pane rename` is not supported; hc labels are set at run or with `hc label k=v`",
        );
      default:
        throw new HerdrError(
          `hc runtime adapter: unsupported command \`pane ${sub ?? ""}\``,
        );
    }
  }

  if (group === "tab" || group === "workspace" || group === "session") {
    throw new HerdrError(
      `hc runtime adapter: \`${group} ${sub ?? ""}\` has no herdr-core equivalent (herdr-core models terminals with parent/children and labels)`,
    );
  }
  if (group === "integration") {
    throw new HerdrError(
      "hc runtime adapter: `integration` status is a herdr 0.9.5 concept; herdr-core detects agents from foreground argv and OSC 7501 status",
    );
  }

  throw new HerdrError(
    `hc runtime adapter: unsupported herdr command \`${argv.join(" ")}\``,
  );
}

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
export function buildHcRunArgs(spec: HcRunSpec): string[] {
  const target = spec.template?.trim() || spec.kind?.trim();
  if (!target) {
    throw new HerdrError("hc runtime adapter: `hc run` needs a `kind` or `template`");
  }
  const args = ["run"];
  if (spec.bg !== false) args.push("--bg");
  if (spec.name) args.push("--name", spec.name);
  if (spec.cwd) args.push("--cwd", spec.cwd);
  for (const [key, value] of Object.entries(spec.labels ?? {})) {
    args.push("--label", `${key}=${value}`);
  }
  if (spec.parent) args.push("--parent", spec.parent);
  args.push("--json", target, ...(spec.argv ?? []));
  return args;
}

export class HcRpcError extends HerdrError {
  constructor(
    message: string,
    public readonly kind?: string,
    public readonly code?: number,
  ) {
    super(message);
    this.name = "HcRpcError";
  }
}

interface JsonRpcResponse {
  id?: number | string | null;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: { kind?: string; hint?: string };
  };
}

/**
 * Cap on a single JSON-RPC response line from `hc connect`.
 *
 * spawn has no `maxBuffer` like execFile, and one shared connection carries
 * every response: without a cap a wedged/hostile child could grow this process
 * until the OS kills it and takes every mesh tool in the session with it.
 * herdr-core itself caps documents at 1 MiB, so real responses are far below.
 */
export const MAX_RPC_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_RPC_STDERR_BYTES = 4 * 1024;

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface HcConnection {
  bin: string;
  child: ChildProcessWithoutNullStreams;
  pending: Map<number, PendingRpc>;
  nextId: number;
  /** Unconsumed tail of the stdout line currently being received. */
  tail: string;
  /** UTF-8 byte count of `tail`, tracked incrementally so the cap is O(1). */
  tailBytes: number;
  /** Last few KiB of stderr, quoted when the child dies without answering. */
  stderr: string;
  closed: boolean;
}

let connection: HcConnection | undefined;
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Exit handlers must be synchronous; killing the child here stops an orphaned
  // `hc connect` from outliving the MCP server.
  process.once("exit", () => {
    const conn = connection;
    connection = undefined;
    if (!conn || conn.closed) return;
    conn.closed = true;
    try {
      conn.child.kill();
    } catch {
      /* already gone */
    }
  });
}

function teardownConnection(conn: HcConnection, error: Error): void {
  if (conn.closed) return;
  conn.closed = true;
  if (connection === conn) connection = undefined;
  const pending = [...conn.pending.values()];
  conn.pending.clear();
  for (const request of pending) {
    clearTimeout(request.timer);
    request.reject(error);
  }
  try {
    conn.child.kill();
  } catch {
    /* already gone */
  }
}

function handleResponseLine(conn: HcConnection, rawLine: string): void {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("{")) return;
  let message: JsonRpcResponse;
  try {
    message = JSON.parse(trimmed) as JsonRpcResponse;
  } catch {
    return;
  }
  // Server notifications (no numeric id) are not responses to our requests.
  if (typeof message.id !== "number") return;
  const request = conn.pending.get(message.id);
  if (!request) return; // already timed out, or a response we gave up on
  conn.pending.delete(message.id);
  clearTimeout(request.timer);
  if (message.error) {
    const kind = message.error.data?.kind;
    const hint = message.error.data?.hint;
    const parts = [message.error.message ?? "unknown error"];
    if (kind) parts.push(`(${kind})`);
    if (hint) parts.push(`— ${hint}`);
    request.reject(
      new HcRpcError(
        `hc ${request.method} failed: ${parts.join(" ")}`,
        kind,
        message.error.code,
      ),
    );
    return;
  }
  request.resolve(message.result);
}

function handleStdoutChunk(conn: HcConnection, chunk: string): void {
  if (conn.closed) return;
  let start = 0;
  for (;;) {
    const newline = chunk.indexOf("\n", start);
    if (newline < 0) break;
    const segment = chunk.slice(start, newline);
    const segmentBytes =
      segment.length > MAX_RPC_RESPONSE_BYTES / 4
        ? Buffer.byteLength(segment, "utf8")
        : segment.length * 3;
    if (conn.tailBytes + segmentBytes > MAX_RPC_RESPONSE_BYTES) {
      const actualBytes = conn.tailBytes + Buffer.byteLength(segment, "utf8");
      if (actualBytes > MAX_RPC_RESPONSE_BYTES) {
        teardownConnection(
          conn,
          new HerdrError(
            `hc connect response exceeded ${MAX_RPC_RESPONSE_BYTES} bytes; connection closed`,
          ),
        );
        return;
      }
    }
    const line = conn.tail.length === 0 ? segment : conn.tail + segment;
    conn.tail = "";
    conn.tailBytes = 0;
    start = newline + 1;
    handleResponseLine(conn, line);
    if (conn.closed) return;
  }
  if (start >= chunk.length) return;
  const remainder = chunk.slice(start);
  conn.tail += remainder;
  conn.tailBytes += Buffer.byteLength(remainder, "utf8");
  if (conn.tailBytes > MAX_RPC_RESPONSE_BYTES) {
    teardownConnection(
      conn,
      new HerdrError(
        `hc connect response exceeded ${MAX_RPC_RESPONSE_BYTES} bytes; connection closed`,
      ),
    );
  }
}

function getConnection(): HcConnection {
  const bin = hcBin();
  if (connection && !connection.closed && connection.bin === bin) return connection;
  if (connection) {
    // HC_BIN changed between calls (tests, or a re-exec): drop the old child.
    teardownConnection(connection, new HerdrError("hc connect replaced"));
  }
  installExitHook();
  const child = spawn(bin, ["connect", "--json"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const conn: HcConnection = {
    bin,
    child,
    pending: new Map(),
    nextId: 1,
    tail: "",
    tailBytes: 0,
    stderr: "",
    closed: false,
  };
  connection = conn;

  child.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      teardownConnection(
        conn,
        new HerdrError(
          `hc CLI not found (tried "${bin}"). Install herdr-core or set HC_BIN to its path.`,
        ),
      );
      return;
    }
    teardownConnection(conn, new HerdrError(`hc connect failed: ${error.message}`));
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => handleStdoutChunk(conn, chunk));

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    conn.stderr = (conn.stderr + chunk).slice(-MAX_RPC_STDERR_BYTES);
  });

  // Writing to a child that just died must not raise an unhandled stream error;
  // the teardown rejects in-flight requests and the next call respawns.
  child.stdin.on("error", (error: Error) => {
    teardownConnection(conn, new HerdrError(`hc connect write failed: ${error.message}`));
  });

  child.on("close", () => {
    const detail = conn.stderr.trim();
    teardownConnection(
      conn,
      new HerdrError(`hc connect closed${detail ? `: ${detail}` : " without answering"}`),
    );
  });

  // The idle child must not pin this process open (tests, one-shot CLIs): an
  // in-flight request keeps the event loop alive through its own timer. The
  // stdio pipes are separate handles, so unref them too.
  const unref = (handle: unknown) => {
    try {
      (handle as { unref?: () => void }).unref?.();
    } catch {
      /* not an unref-able handle */
    }
  };
  child.unref();
  unref(child.stdin);
  unref(child.stdout);
  unref(child.stderr);

  return conn;
}

/** Close the shared `hc connect` child, e.g. when the MCP transport closes. */
export function disposeRpcConnection(): void {
  const conn = connection;
  if (!conn) return;
  connection = undefined;
  teardownConnection(conn, new HerdrError("hc connect closed"));
}

/** Test hook: drop the shared connection (same as dispose, rejects in-flight). */
export function resetRpcConnection(): void {
  disposeRpcConnection();
}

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
export function rpcHc(
  method: string,
  params: Record<string, unknown> = {},
  opts: { timeoutMs?: number } = {},
): Promise<unknown> {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise<unknown>((resolve, reject) => {
    const conn = getConnection();
    const id = conn.nextId++;
    const timer = setTimeout(() => {
      if (conn.pending.delete(id)) {
        reject(new HerdrError(`hc connect ${method} timed out after ${timeout}ms`));
      }
    }, timeout);
    conn.pending.set(id, { method, resolve, reject, timer });
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    try {
      conn.child.stdin.write(line, (error) => {
        if (!error) return;
        if (conn.pending.delete(id)) {
          clearTimeout(timer);
          reject(new HerdrError(`hc connect write failed: ${error.message}`));
        }
      });
    } catch (error) {
      conn.pending.delete(id);
      clearTimeout(timer);
      reject(
        new HerdrError(
          `hc connect write failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
  });
}

export { HerdrError, tryParseJson, MAX_BUFFER };
