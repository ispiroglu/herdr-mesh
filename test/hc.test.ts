import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHcRunArgs,
  mapAgentKind,
  msToHcSeconds,
  translateHerdrToHc,
} from "../src/hc.js";
import {
  HerdrError,
  detectRuntime,
  getRuntime,
  resetBinCache,
  resetRuntimeCache,
} from "../src/runtime.js";
import { extractPaneId } from "../src/tools/types.js";
import { agentTools } from "../src/tools/agent.js";
import { compositeTools } from "../src/tools/composite.js";

test("hc translation: agents map onto terminals", async (t) => {
  await t.test("agent list -> hc ls --json", () => {
    assert.deepEqual(translateHerdrToHc(["agent", "list"]), ["ls", "--json"]);
  });

  await t.test("agent get -> hc get --json", () => {
    assert.deepEqual(translateHerdrToHc(["agent", "get", "reviewer"]), [
      "get",
      "reviewer",
      "--json",
    ]);
  });

  await t.test("agent read ignores --source/--format and maps --lines (default 0)", () => {
    assert.deepEqual(
      translateHerdrToHc([
        "agent",
        "read",
        "reviewer",
        "--source",
        "detection",
        "--lines",
        "20",
        "--format",
        "text",
      ]),
      ["read", "reviewer", "--lines", "20"],
    );
    assert.deepEqual(translateHerdrToHc(["agent", "read", "reviewer"]), [
      "read",
      "reviewer",
      "--lines",
      "0",
    ]);
  });

  await t.test("agent send-keys -> hc keys", () => {
    assert.deepEqual(
      translateHerdrToHc(["agent", "send-keys", "reviewer", "ctrl+c", "enter"]),
      ["keys", "reviewer", "ctrl+c", "enter", "--json"],
    );
  });

  await t.test("agent prompt -> hc send, with --wait and seconds timeout", () => {
    assert.deepEqual(
      translateHerdrToHc(["agent", "prompt", "reviewer", "go"]),
      ["send", "reviewer", "go", "--json"],
    );
    assert.deepEqual(
      translateHerdrToHc([
        "agent",
        "prompt",
        "reviewer",
        "go",
        "--wait",
        "--until",
        "idle",
        "--until",
        "done",
        "--timeout",
        "5000",
      ]),
      ["send", "reviewer", "go", "--wait", "--timeout", "5", "--json"],
    );
  });

  await t.test("agent prompt never emits --force on hc (blocked stays blocked)", () => {
    const argv = translateHerdrToHc([
      "agent",
      "prompt",
      "reviewer",
      "go",
      "--wait",
      "--until",
      "blocked",
      "--timeout",
      "120000",
    ]);
    assert.ok(!argv.includes("--force"), `unexpected --force in ${argv.join(" ")}`);
    assert.deepEqual(argv, [
      "send",
      "reviewer",
      "go",
      "--wait",
      "--timeout",
      "120",
      "--json",
    ]);
  });

  await t.test("agent wait --until maps to hc wait", () => {
    assert.deepEqual(
      translateHerdrToHc([
        "agent",
        "wait",
        "reviewer",
        "--until",
        "idle",
        "--until",
        "done",
        "--timeout",
        "90000",
      ]),
      ["wait", "reviewer", "--timeout", "90", "--json"],
    );
    assert.deepEqual(translateHerdrToHc(["agent", "wait", "reviewer"]), [
      "wait",
      "reviewer",
      "--json",
    ]);
  });

  await t.test("agent start/rename/focus explain the gap", () => {
    assert.throws(() => translateHerdrToHc(["agent", "start", "a", "--kind", "pi"]), HerdrError);
    assert.throws(() => translateHerdrToHc(["agent", "rename", "a", "b"]), HerdrError);
    assert.throws(() => translateHerdrToHc(["agent", "focus", "a"]), HerdrError);
  });
});

test("hc translation: panes map onto terminals", async (t) => {
  await t.test("pane list/get/read", () => {
    assert.deepEqual(translateHerdrToHc(["pane", "list"]), ["ls", "--json"]);
    assert.throws(() => translateHerdrToHc(["pane", "list", "--workspace", "w1"]), HerdrError);
    assert.deepEqual(translateHerdrToHc(["pane", "get", "t7"]), ["get", "t7", "--json"]);
    assert.deepEqual(
      translateHerdrToHc(["pane", "read", "t7", "--source", "detection", "--lines", "10", "--format", "text"]),
      ["read", "t7", "--lines", "10"],
    );
    assert.deepEqual(translateHerdrToHc(["pane", "read", "t7"]), [
      "read",
      "t7",
      "--lines",
      "0",
    ]);
  });

  await t.test("pane run -> hc send", () => {
    assert.deepEqual(translateHerdrToHc(["pane", "run", "t7", "echo hi"]), [
      "send",
      "t7",
      "echo hi",
      "--json",
    ]);
  });

  await t.test("pane wait-output -> hc wait --output with seconds timeout", () => {
    assert.deepEqual(
      translateHerdrToHc([
        "pane",
        "wait-output",
        "t7",
        "--match",
        "BUILD SUCCESS",
        "--source",
        "recent",
        "--lines",
        "50",
        "--timeout",
        "15000",
      ]),
      ["wait", "t7", "--output", "BUILD SUCCESS", "--timeout", "15", "--json"],
    );
  });

  await t.test("regex wait-output is refused on hc", () => {
    assert.throws(
      () =>
        translateHerdrToHc([
          "pane",
          "wait-output",
          "t7",
          "--regex",
          "READY\\s+\\d+",
        ]),
      /plain text only/,
    );
  });

  await t.test("literal send-text and split are refused on hc", () => {
    assert.throws(
      () => translateHerdrToHc(["pane", "send-text", "t7", "draft"]),
      /no text-without-Enter send/,
    );
    assert.throws(
      () => translateHerdrToHc(["pane", "split", "t7", "--direction", "down"]),
      /no pane split/,
    );
    assert.throws(
      () => translateHerdrToHc(["pane", "rename", "t7", "build"]),
      /pane rename/,
    );
  });

  await t.test("pane send-keys/close map to keys/kill", () => {
    assert.deepEqual(translateHerdrToHc(["pane", "send-keys", "t7", "ctrl+c"]), [
      "keys",
      "t7",
      "ctrl+c",
      "--json",
    ]);
    assert.deepEqual(translateHerdrToHc(["pane", "close", "t7"]), [
      "kill",
      "t7",
      "--json",
    ]);
  });
});

test("hc translation: unsupported herdr concepts throw", () => {
  for (const argv of [
    ["tab", "list"],
    ["tab", "create"],
    ["workspace", "list"],
    ["workspace", "create"],
    ["session", "list", "--json"],
    ["integration", "status"],
    ["bogus", "command"],
  ]) {
    assert.throws(
      () => translateHerdrToHc(argv),
      HerdrError,
      `expected ${argv.join(" ")} to be rejected`,
    );
  }
});

test("agent kind mapping and hc run argv", () => {
  // hc ls/get reports antigravity; mapAgentKind keeps that mapping intact.
  assert.equal(mapAgentKind("agy"), "antigravity");
  assert.equal(mapAgentKind("pi"), "pi");
  assert.equal(mapAgentKind("claude"), "claude");

  // hc run executes `agy` verbatim (NOT `antigravity`).
  assert.deepEqual(
    buildHcRunArgs({
      name: "reviewer",
      kind: "agy",
      cwd: "/tmp/tree",
      labels: { worktree: "wt1", branch: "wt1" },
      argv: ["--model", "x"],
    }),
    [
      "run",
      "--bg",
      "--name",
      "reviewer",
      "--cwd",
      "/tmp/tree",
      "--label",
      "worktree=wt1",
      "--label",
      "branch=wt1",
      "--json",
      "agy",
      "--model",
      "x",
    ],
  );

  // Template launches pass the template name directly and take precedence over kind.
  assert.deepEqual(
    buildHcRunArgs({
      name: "helium",
      template: "agy-helium",
      cwd: "/tmp/tree",
      labels: { worktree: "wt2", branch: "wt2" },
      argv: ["Review only src/hc.ts"],
    }),
    [
      "run",
      "--bg",
      "--name",
      "helium",
      "--cwd",
      "/tmp/tree",
      "--label",
      "worktree=wt2",
      "--label",
      "branch=wt2",
      "--json",
      "agy-helium",
      "Review only src/hc.ts",
    ],
  );

  assert.deepEqual(
    buildHcRunArgs({
      name: "ds",
      kind: "pi",
      template: "pi-deepseek",
      argv: ["Fix tests"],
    }),
    ["run", "--bg", "--name", "ds", "--json", "pi-deepseek", "Fix tests"],
  );

  assert.throws(() => buildHcRunArgs({ name: "empty" }), /needs a `kind` or `template`/);
  assert.throws(
    () => buildHcRunArgs({ name: "blank", kind: "   ", template: "" }),
    /needs a `kind` or `template`/,
  );

  assert.deepEqual(
    buildHcRunArgs({ name: "pi1", kind: "pi", bg: false, parent: "t1kn" }),
    ["run", "--name", "pi1", "--parent", "t1kn", "--json", "pi"],
  );
});

test("tools: herdr_agent_start supports template on hc and validates runtime/args", async () => {
  const previousRuntime = process.env.HERDR_MESH_RUNTIME;
  const previousHcBin = process.env.HC_BIN;
  try {
    const startTool = agentTools.find((tool) => tool.name === "herdr_agent_start");
    assert.ok(startTool?.run, "herdr_agent_start needs a run handler");

    // hc runtime: omitting both kind and template fails cleanly before spawning.
    process.env.HERDR_MESH_RUNTIME = "hc";
    process.env.HC_BIN = "/definitely/not/here/hc";
    resetRuntimeCache();
    resetBinCache();
    await assert.rejects(
      startTool.run({ name: "worker1" }, {}),
      /needs either `template`.*or `kind`/,
    );

    // herdr runtime: template is explicitly rejected and kind is required.
    process.env.HERDR_MESH_RUNTIME = "herdr";
    resetRuntimeCache();
    await assert.rejects(
      startTool.run({ name: "worker1", template: "agy-helium" }, {}),
      /only supported on the hc runtime/,
    );
    await assert.rejects(
      startTool.run({ name: "worker1" }, {}),
      /needs `kind`/,
    );
  } finally {
    if (previousRuntime === undefined) delete process.env.HERDR_MESH_RUNTIME;
    else process.env.HERDR_MESH_RUNTIME = previousRuntime;
    if (previousHcBin === undefined) delete process.env.HC_BIN;
    else process.env.HC_BIN = previousHcBin;
    resetRuntimeCache();
    resetBinCache();
  }
});

test("tools: read schemas allow lines=0 for screen-only reads on hc", () => {
  const agentRead = agentTools.find((tool) => tool.name === "herdr_agent_read");
  const handoff = compositeTools.find((tool) => tool.name === "herdr_handoff");
  assert.ok(agentRead?.inputSchema.lines);
  assert.ok(handoff?.inputSchema.read_lines);
  assert.equal((agentRead.inputSchema.lines as { safeParse: (v: unknown) => { success: boolean } }).safeParse(0).success, true);
  assert.equal((handoff.inputSchema.read_lines as { safeParse: (v: unknown) => { success: boolean } }).safeParse(0).success, true);
});

test("msToHcSeconds rounds up to at least one second", () => {
  assert.equal(msToHcSeconds(1), "1");
  assert.equal(msToHcSeconds(1000), "1");
  assert.equal(msToHcSeconds(1001), "2");
  assert.equal(msToHcSeconds(120000), "120");
  assert.equal(msToHcSeconds(undefined), "1");
  assert.equal(msToHcSeconds(0), "1");
});

test("runtime auto-detection", async (t) => {
  const never = async () => {
    throw new Error("probe should not be called");
  };

  await t.test("HERDR_MESH_RUNTIME forces the runtime without probing", async () => {
    assert.equal(
      await detectRuntime({
        env: { HERDR_MESH_RUNTIME: "hc" },
        hasHerdr: never,
        hcStatusOk: never,
      }),
      "hc",
    );
    assert.equal(
      await detectRuntime({
        env: { HERDR_MESH_RUNTIME: "HERDR" },
        hasHerdr: never,
        hcStatusOk: never,
      }),
      "herdr",
    );
  });

  await t.test("invalid HERDR_MESH_RUNTIME fails loudly", async () => {
    await assert.rejects(
      detectRuntime({ env: { HERDR_MESH_RUNTIME: "bogus" } }),
      /unknown HERDR_MESH_RUNTIME/,
    );
  });

  await t.test("prefers hc when herdr is absent and hc server status succeeds", async () => {
    assert.equal(
      await detectRuntime({
        env: {},
        hasHerdr: async () => false,
        hcStatusOk: async () => true,
      }),
      "hc",
    );
  });

  await t.test("keeps herdr when its binary exists, even if hc answers", async () => {
    assert.equal(
      await detectRuntime({
        env: {},
        hasHerdr: async () => true,
        hcStatusOk: async () => true,
      }),
      "herdr",
    );
  });

  await t.test("falls back to herdr when neither probe succeeds", async () => {
    assert.equal(
      await detectRuntime({
        env: {},
        hasHerdr: async () => false,
        hcStatusOk: async () => false,
      }),
      "herdr",
    );
  });

  await t.test("getRuntime caches and resetRuntimeCache re-probes", async () => {
    const previous = process.env.HERDR_MESH_RUNTIME;
    try {
      process.env.HERDR_MESH_RUNTIME = "hc";
      resetRuntimeCache();
      assert.equal(await getRuntime(), "hc");
      process.env.HERDR_MESH_RUNTIME = "herdr";
      assert.equal(await getRuntime(), "hc", "cached value should stick");
      resetRuntimeCache();
      assert.equal(await getRuntime(), "herdr");
    } finally {
      if (previous === undefined) delete process.env.HERDR_MESH_RUNTIME;
      else process.env.HERDR_MESH_RUNTIME = previous;
      resetRuntimeCache();
    }
  });
});

test("tools: literal send-text fails up front on hc without spawning", async () => {
  const previousRuntime = process.env.HERDR_MESH_RUNTIME;
  const previousHcBin = process.env.HC_BIN;
  try {
    process.env.HERDR_MESH_RUNTIME = "hc";
    // A missing binary would surface as a spawn error if the tool tried to
    // resolve a pane first; the adapter refusal must win.
    process.env.HC_BIN = "/definitely/not/here/hc";
    resetRuntimeCache();
    resetBinCache();

    const agentSend = agentTools.find((tool) => tool.name === "herdr_agent_send");
    const relay = compositeTools.find((tool) => tool.name === "herdr_relay");
    assert.ok(agentSend?.run, "herdr_agent_send needs a run handler");
    assert.ok(relay?.run, "herdr_relay needs a run handler");

    await assert.rejects(
      agentSend.run({ target: "reviewer", text: "draft" }, {}),
      (err: unknown) => {
        assert.ok(err instanceof HerdrError);
        assert.match((err as Error).message, /no text-without-Enter send/);
        assert.doesNotMatch((err as Error).message, /not found/);
        return true;
      },
    );
    await assert.rejects(
      relay.run({ target: "reviewer", text: "draft", submit: false }, {}),
      (err: unknown) => {
        assert.ok(err instanceof HerdrError);
        assert.match((err as Error).message, /no text-without-Enter send/);
        assert.doesNotMatch((err as Error).message, /not found/);
        return true;
      },
    );
  } finally {
    if (previousRuntime === undefined) delete process.env.HERDR_MESH_RUNTIME;
    else process.env.HERDR_MESH_RUNTIME = previousRuntime;
    if (previousHcBin === undefined) delete process.env.HC_BIN;
    else process.env.HC_BIN = previousHcBin;
    resetRuntimeCache();
    resetBinCache();
  }
});

test("extractPaneId also reads herdr-core terminal addresses", () => {
  assert.equal(extractPaneId({ address: "t1kx", status: "working" }), "t1kx");
  assert.equal(extractPaneId({ result: { address: "t7" } }), "t7");
  assert.equal(extractPaneId({ result: { type: "ok" } }), undefined);
  assert.equal(extractPaneId(undefined), undefined);
});
