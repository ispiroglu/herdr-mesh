import assert from "node:assert/strict";
import test from "node:test";
import { copyFile, chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HcRpcError,
  MAX_RPC_RESPONSE_BYTES,
  disposeRpcConnection,
  rpcHc,
} from "../src/hc.js";
import { resetBinCache } from "../src/runtime.js";
import { isQueueConflict } from "../src/tools/queue.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-hc.mjs", import.meta.url));
const previousHcBin = process.env.HC_BIN;

interface EchoResult {
  method: string;
  params: Record<string, unknown>;
  pid: number;
  n: number;
  id: number;
}

let fakeHc: string;
let workDir: string;

test.before(async () => {
  workDir = await mkdtemp(join(tmpdir(), "mesh-fake-hc-"));
  fakeHc = join(workDir, "hc");
  await copyFile(fixture, fakeHc);
  await chmod(fakeHc, 0o755);
});

test.after(async () => {
  disposeRpcConnection();
  if (previousHcBin === undefined) delete process.env.HC_BIN;
  else process.env.HC_BIN = previousHcBin;
  resetBinCache();
  await rm(workDir, { recursive: true, force: true });
});

test.beforeEach(() => {
  disposeRpcConnection();
  process.env.HC_BIN = fakeHc;
  resetBinCache();
});

function echo(method = "echo", params: Record<string, unknown> = {}): Promise<EchoResult> {
  return rpcHc(method, params) as Promise<EchoResult>;
}

test("rpc: one persistent child serves sequential and pipelined requests", async () => {
  const first = await echo("echo", { a: 1 });
  const second = await echo("echo", { a: 2 });
  assert.equal(first.pid, second.pid, "sequential calls must reuse the child");
  assert.equal(first.id, 1);
  assert.equal(second.id, 2);
  assert.deepEqual(second.params, { a: 2 });

  // Pipelining: a slow request sent first must not block a fast one sent
  // second, and responses are matched by id on the same child.
  const order: string[] = [];
  const slow = echo("slow").then((result) => {
    order.push("slow");
    return result;
  });
  const fast = echo("echo").then((result) => {
    order.push("fast");
    return result;
  });
  const [slowResult, fastResult] = await Promise.all([slow, fast]);
  assert.deepEqual(order, ["fast", "slow"]);
  assert.equal(slowResult.pid, first.pid);
  assert.equal(fastResult.pid, first.pid);

  // A burst of concurrent calls shares the one child and gets distinct ids.
  const burst = await Promise.all(
    Array.from({ length: 5 }, (_, i) => echo("echo", { i })),
  );
  assert.equal(new Set(burst.map((result) => result.pid)).size, 1);
  assert.equal(new Set(burst.map((result) => result.id)).size, 5);
});

test("rpc: maps JSON-RPC errors to HcRpcError with kind and hint", async () => {
  await assert.rejects(rpcHc("fail"), (err: unknown) => {
    assert.ok(err instanceof HcRpcError);
    assert.equal(err.kind, "conflict");
    assert.equal(
      err.message,
      "hc fail failed: boom (conflict) — read doc.get and retry",
    );
    assert.equal(isQueueConflict(err), true);
    return true;
  });
  // An error response does not poison the connection.
  const after = await echo();
  assert.equal(after.method, "echo");
});

test("rpc: ignores server notifications before a response", async () => {
  const result = await echo("notify-first", { x: 1 });
  assert.equal(result.params.x, 1);
  assert.equal(result.method, "notify-first");
});

test("rpc: reconnects after the child dies mid-flight", async () => {
  const before = await echo();
  const slow = echo("slow");
  const dying = rpcHc("die-now");
  await assert.rejects(dying, /hc connect (closed|write failed)/);
  await assert.rejects(slow, /hc connect (closed|write failed)/);

  const after = await echo();
  assert.notEqual(
    after.pid,
    before.pid,
    "the next call must spawn a fresh child after a crash",
  );
  assert.equal(after.method, "echo");
});

test("rpc: a crashed child is replaced transparently", async () => {
  const first = await echo("die-after-first");
  assert.equal(first.method, "die-after-first");
  await assert.rejects(echo("die-after-first"), /hc connect (closed|write failed)/);
  const second = await echo("die-after-first");
  assert.notEqual(second.pid, first.pid);
  assert.equal(second.method, "die-after-first");
});

test("rpc: caps a single response line and tears the connection down", async () => {
  await assert.rejects(
    rpcHc("huge"),
    new RegExp(`hc connect response exceeded ${MAX_RPC_RESPONSE_BYTES} bytes`),
  );
  // The oversized child was killed; the next call is served by a fresh one.
  const after = await echo();
  assert.ok(after.pid > 0);
});

test("rpc: caps a line whose final newline chunk pushes it over the byte limit", async () => {
  await assert.rejects(
    rpcHc("huge-cross-newline"),
    new RegExp(`hc connect response exceeded ${MAX_RPC_RESPONSE_BYTES} bytes`),
  );
  const after = await echo();
  assert.ok(after.pid > 0);
});

test("rpc: a timed-out request does not wedge the shared connection", async () => {
  const before = await echo();
  await assert.rejects(
    rpcHc("hang", {}, { timeoutMs: 50 }),
    /hc connect hang timed out after 50ms/,
  );
  const after = await echo();
  assert.equal(after.pid, before.pid, "timeout must not kill the shared child");
});

test("rpc: disposeRpcConnection rejects in-flight work and allows a fresh child", async () => {
  const slow = echo("slow");
  disposeRpcConnection();
  await assert.rejects(slow, /hc connect closed/);
  const after = await echo();
  assert.equal(after.method, "echo");
});

test("rpc: missing HC_BIN surfaces the not-found hint", async () => {
  process.env.HC_BIN = "/definitely/not/here/hc";
  resetBinCache();
  await assert.rejects(rpcHc("echo"), /hc CLI not found \(tried "\/definitely\/not\/here\/hc"\)/);
});
