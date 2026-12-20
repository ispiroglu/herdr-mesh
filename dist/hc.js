import { spawn } from "node:child_process";
import { DEFAULT_TIMEOUT_MS, MAX_BUFFER, HerdrError, execCli, formatCliError, hcBin, tryParseJson, } from "./runtime.js";
/**
 * herdr-core 0.1.23 (`hc`) knows terminals, not agents/panes/tabs/workspaces.
 * Upstream mesh (herdr 0.9.5) says `agy`; herdr-core detects the same program
 * as `antigravity`. Everything else passes through unchanged.
 */
const HC_AGENT_KIND_MAP = {
    agy: "antigravity",
};
export function mapAgentKind(kind) {
    return HC_AGENT_KIND_MAP[kind] ?? kind;
}
export function runHcCli(args, opts = {}) {
    return execCli({
        bin: hcBin(),
        label: "hc",
        missingHint: "Install herdr-core or set HC_BIN to its path.",
    }, args, opts);
}
/** ms from herdr's `--timeout` become whole seconds for hc's `--timeout`. */
export function msToHcSeconds(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value <= 0)
        return "1";
    return String(Math.max(1, Math.ceil(value / 1000)));
}
/** Strip `--flag value` / bare flags into a small lookup while keeping positionals. */
function parseFlags(rest, valueFlags, boolFlags = new Set()) {
    const opts = {};
    const pos = [];
    for (let i = 0; i < rest.length; i++) {
        const token = rest[i];
        if (valueFlags.has(token)) {
            const value = rest[i + 1];
            if (value === undefined) {
                throw new HerdrError(`hc runtime adapter: ${token} needs a value`);
            }
            (opts[token] ??= []).push(value);
            i++;
        }
        else if (boolFlags.has(token)) {
            (opts[token] ??= []).push("true");
        }
        else if (token.startsWith("--")) {
            // Unknown flags are recorded so callers can reject them explicitly.
            opts[token] = ["true"];
        }
        else {
            pos.push(token);
        }
    }
    return { opts, pos };
}
function first(opts, flag) {
    return opts[flag]?.[0];
}
/**
 * Translate an upstream herdr 0.9.5 CLI argv into an hc (herdr-core) argv.
 *
 * herdr's agent/pane vocabulary maps onto terminals (`hc ls|get|read|send|wait`).
 * Commands with no herdr-core equivalent throw a HerdrError naming the gap
 * instead of guessing at semantics.
 */
export function translateHerdrToHc(argv) {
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
                const { opts } = parseFlags(rest.slice(1), new Set(["--source", "--lines", "--format"]));
                // hc has no `--source`; its read is screen + N lines of history.
                const lines = first(opts, "--lines") ?? "200";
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
                const { opts } = parseFlags(rest.slice(2), new Set(["--until", "--timeout"]), new Set(["--wait"]));
                // `--until` has no hc equivalent: hc's wait ends when the turn started
                // by the send ends, and reports the actual status word.
                const out = ["send", target, text];
                if (opts["--wait"])
                    out.push("--wait");
                const timeout = first(opts, "--timeout");
                if (timeout !== undefined)
                    out.push("--timeout", msToHcSeconds(timeout));
                out.push("--json");
                return out;
            }
            case "wait": {
                const target = String(rest[0]);
                const { opts } = parseFlags(rest.slice(1), new Set(["--until", "--timeout"]));
                const out = ["wait", target];
                const timeout = first(opts, "--timeout");
                if (timeout !== undefined)
                    out.push("--timeout", msToHcSeconds(timeout));
                out.push("--json");
                return out;
            }
            case "start":
                throw new HerdrError("hc runtime adapter: use herdr_agent_start, which maps agent start to `hc run --bg --name ... --cwd ...`");
            case "rename":
            case "focus":
                throw new HerdrError(`hc runtime adapter: \`agent ${sub}\` is not supported by herdr-core (terminals have labels and names fixed at run; no UI focus)`);
            default:
                throw new HerdrError(`hc runtime adapter: unsupported command \`agent ${sub ?? ""}\``);
        }
    }
    if (group === "pane") {
        switch (sub) {
            case "list": {
                const { opts } = parseFlags(rest, new Set(["--workspace"]));
                if (opts["--workspace"]) {
                    throw new HerdrError("hc runtime adapter: herdr-core has no workspaces; drop the `workspace` filter");
                }
                return ["ls", "--json"];
            }
            case "get":
                return ["get", String(rest[0]), "--json"];
            case "read": {
                const target = String(rest[0]);
                const { opts } = parseFlags(rest.slice(1), new Set(["--source", "--lines", "--format"]));
                const lines = first(opts, "--lines") ?? "200";
                return ["read", target, "--lines", lines];
            }
            case "wait-output": {
                const target = String(rest[0]);
                const { opts } = parseFlags(rest.slice(1), new Set(["--match", "--regex", "--source", "--lines", "--timeout"]), new Set(["--raw"]));
                if (opts["--regex"]) {
                    throw new HerdrError("hc runtime adapter: `pane wait-output --regex` is not supported; `hc wait --output` matches plain text only");
                }
                const match = first(opts, "--match");
                if (match === undefined) {
                    throw new HerdrError("hc runtime adapter: `pane wait-output` needs a match string");
                }
                const out = ["wait", target, "--output", match];
                const timeout = first(opts, "--timeout");
                if (timeout !== undefined)
                    out.push("--timeout", msToHcSeconds(timeout));
                out.push("--json");
                return out;
            }
            case "split":
                throw new HerdrError("hc runtime adapter: herdr-core has no pane split; start a new terminal with herdr_agent_start (`hc run`)");
            case "run": {
                const target = String(rest[0]);
                const command = String(rest[1]);
                return ["send", target, command, "--json"];
            }
            case "send-text":
                throw new HerdrError("hc runtime adapter: herdr-core has no text-without-Enter send (`hc send` always pastes and submits); use herdr_relay or herdr_handoff");
            case "send-keys": {
                const target = String(rest[0]);
                const keys = rest.slice(1);
                return ["keys", target, ...keys, "--json"];
            }
            case "close":
                return ["kill", String(rest[0]), "--json"];
            case "rename":
                throw new HerdrError("hc runtime adapter: `pane rename` is not supported; hc labels are set at run or with `hc label k=v`");
            default:
                throw new HerdrError(`hc runtime adapter: unsupported command \`pane ${sub ?? ""}\``);
        }
    }
    if (group === "tab" || group === "workspace" || group === "session") {
        throw new HerdrError(`hc runtime adapter: \`${group} ${sub ?? ""}\` has no herdr-core equivalent (herdr-core models terminals with parent/children and labels)`);
    }
    if (group === "integration") {
        throw new HerdrError("hc runtime adapter: `integration` status is a herdr 0.9.5 concept; herdr-core detects agents from foreground argv and OSC 7501 status");
    }
    throw new HerdrError(`hc runtime adapter: unsupported herdr command \`${argv.join(" ")}\``);
}
/** Build `hc run` argv for starting an agent/terminal in the background. */
export function buildHcRunArgs(spec) {
    const args = ["run"];
    if (spec.bg !== false)
        args.push("--bg");
    if (spec.name)
        args.push("--name", spec.name);
    if (spec.cwd)
        args.push("--cwd", spec.cwd);
    for (const [key, value] of Object.entries(spec.labels ?? {})) {
        args.push("--label", `${key}=${value}`);
    }
    if (spec.parent)
        args.push("--parent", spec.parent);
    args.push("--json", mapAgentKind(spec.kind), ...(spec.argv ?? []));
    return args;
}
export class HcRpcError extends HerdrError {
    kind;
    code;
    constructor(message, kind, code) {
        super(message);
        this.kind = kind;
        this.code = code;
        this.name = "HcRpcError";
    }
}
/**
 * Call one herdr-core JSON-RPC method over `hc connect`.
 *
 * The hc CLI exposes no `doc` subcommand; doc.get/doc.set (and anything else
 * without a CLI wrapper) go through `hc connect --json`, one request per child.
 */
export function rpcHc(method, params = {}, opts = {}) {
    const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const bin = hcBin();
    return new Promise((resolve, reject) => {
        const child = spawn(bin, ["connect", "--json"], {
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let settled = false;
        let buffer = "";
        const timer = setTimeout(() => {
            finish(new HerdrError(`hc connect ${method} timed out after ${timeout}ms`));
        }, timeout);
        function finish(error, value) {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            try {
                child.kill();
            }
            catch {
                /* already gone */
            }
            if (error)
                reject(error);
            else
                resolve(value);
        }
        function handleLine(line) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("{"))
                return;
            let message;
            try {
                message = JSON.parse(trimmed);
            }
            catch {
                return;
            }
            if (message.id !== 1)
                return; // server notification
            if (message.error) {
                const kind = message.error.data?.kind;
                const hint = message.error.data?.hint;
                const parts = [message.error.message ?? "unknown error"];
                if (kind)
                    parts.push(`(${kind})`);
                if (hint)
                    parts.push(`— ${hint}`);
                finish(new HcRpcError(`hc ${method} failed: ${parts.join(" ")}`, kind, message.error.code));
                return;
            }
            finish(undefined, message.result);
        }
        child.on("error", (error) => {
            if (error.code === "ENOENT") {
                finish(new HerdrError(`hc CLI not found (tried "${bin}"). Install herdr-core or set HC_BIN to its path.`));
                return;
            }
            finish(new HerdrError(`hc connect failed: ${error.message}`));
        });
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
            stdout += chunk;
            buffer += chunk;
            let newline = buffer.indexOf("\n");
            while (newline >= 0) {
                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                handleLine(line);
                newline = buffer.indexOf("\n");
            }
        });
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => {
            stderr += chunk;
        });
        child.on("close", () => {
            if (settled)
                return;
            if (buffer.trim())
                handleLine(buffer);
            if (settled)
                return;
            const detail = formatCliError(stderr, stdout, "no response");
            finish(new HerdrError(`hc connect ${method} failed: ${detail}`));
        });
        try {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
            child.stdin.end();
        }
        catch (error) {
            finish(new HerdrError(`hc connect write failed: ${error instanceof Error ? error.message : String(error)}`));
        }
    });
}
export { HerdrError, tryParseJson, MAX_BUFFER };
//# sourceMappingURL=hc.js.map