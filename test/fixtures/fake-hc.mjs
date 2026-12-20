#!/usr/bin/env node
// Fake `hc` used by test/rpc.test.ts. The test copies this file to a temp dir
// as an executable named `hc` and points HC_BIN at it, so the persistent
// `hc connect --json` client is exercised against a real child process without
// needing the herdr-core daemon.
//
// Methods (all return {method, params, pid, n, id} unless noted):
//   slow        reply after 120 ms (used to prove pipelining / out-of-order)
//   hang        never reply (used to prove a per-request timeout)
//   fail        JSON-RPC error with kind=conflict + hint (CAS conflict shape)
//   notify-first emit a server notification before the real response
//   huge        emit a ~9 MiB response line (past the client's size cap)
//   die-now     exit(1) without answering
//   die-after-first  answer request 1 normally, exit(1) on any later line
// CommonJS on purpose: the test copies this to a temp file named `hc` with no
// extension (outside any package.json), where `require` works on every Node.
const readline = require("node:readline");

if (process.argv[2] !== "connect" || !process.argv.includes("--json")) {
  process.stderr.write("fake hc only implements `connect --json`\n");
  process.exit(2);
}

let count = 0;
const send = (line) => {
  process.stdout.write(line + "\n");
};
const rl = readline.createInterface({ input: process.stdin });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let request;
  try {
    request = JSON.parse(trimmed);
  } catch {
    return;
  }
  count += 1;
  const { id, method, params } = request;
  const reply = (result) =>
    send(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const fail = (message, kind, hint) =>
    send(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message, data: { kind, hint } },
      }),
    );

  if (method === "hang") return;
  if (method === "fail") {
    fail("boom", "conflict", "read doc.get and retry");
    return;
  }
  if (method === "notify-first") {
    send(JSON.stringify({ jsonrpc: "2.0", method: "event", params: { hello: 1 } }));
    reply({ method, params, pid: process.pid, n: count, id });
    return;
  }
  if (method === "huge") {
    process.stdout.write(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"blob":"`);
    process.stdout.write("x".repeat(9 * 1024 * 1024));
    process.stdout.write('"}}\n');
    return;
  }
  if (method === "huge-cross-newline") {
    const prefix = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"blob":"`;
    process.stdout.write(prefix + "x".repeat(8 * 1024 * 1024 - prefix.length - 10));
    setTimeout(() => {
      process.stdout.write("y".repeat(200) + '"}}\n');
    }, 10);
    return;
  }
  if (method === "die-now") {
    process.exit(1);
  }
  if (method === "die-after-first" && count > 1) {
    process.exit(1);
  }
  if (method === "slow") {
    setTimeout(() => reply({ method, params, pid: process.pid, n: count, id }), 120);
    return;
  }
  reply({ method, params, pid: process.pid, n: count, id });
});

rl.on("close", () => process.exit(0));
process.stdout.on("error", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
