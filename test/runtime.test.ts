import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  HerdrError,
  MAX_BUFFER,
  execCli,
  hcBin,
  herdrBin,
  resetBinCache,
  resolveBin,
} from "../src/runtime.js";

async function makeFakeBin(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const target = join(dir, name);
  await writeFile(target, "#!/bin/sh\nexit 0\n");
  await chmod(target, 0o755);
  return target;
}

test("runtime: resolveBin resolves a bare name against PATH once and caches it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mesh-bin-"));
  const previousPath = process.env.PATH;
  try {
    const first = await makeFakeBin(join(dir, "first"), "meshfake");
    const second = join(dir, "second");
    await mkdir(second, { recursive: true });

    process.env.PATH = [second, join(dir, "first"), "/usr/bin"].join(delimiter);
    resetBinCache();
    assert.equal(
      resolveBin("definitely-not-on-path-bin"),
      "definitely-not-on-path-bin",
      "unknown bare names pass through",
    );
    assert.equal(resolveBin("meshfake"), first);

    // Put a newer copy ahead on PATH: the cached absolute path must win so the
    // spawn never pays another PATH scan.
    await makeFakeBin(second, "meshfake");
    process.env.PATH = [second, join(dir, "first")].join(delimiter);
    assert.equal(resolveBin("meshfake"), first);

    resetBinCache();
    assert.equal(resolveBin("meshfake"), join(second, "meshfake"));
  } finally {
    process.env.PATH = previousPath;
    resetBinCache();
    await rm(dir, { recursive: true, force: true });
  }
});

test("runtime: resolveBin keeps absolute paths and resolves relative ones", () => {
  resetBinCache();
  assert.equal(resolveBin("/bin/sh"), "/bin/sh");
  const relative = resolveBin("./package.json");
  assert.ok(relative.startsWith("/"), `relative path should be absolute: ${relative}`);
  assert.equal(resolveBin("/definitely/not/here"), "/definitely/not/here");
});

test("runtime: hcBin/herdrBin resolve env overrides too (bare names and absolute)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mesh-bin-"));
  const previous = {
    PATH: process.env.PATH,
    HC_BIN: process.env.HC_BIN,
    HERDR_BIN: process.env.HERDR_BIN,
  };
  try {
    const fakeHc = await makeFakeBin(join(dir, "a"), "hcfake");
    await makeFakeBin(join(dir, "b"), "herdrfake");
    await makeFakeBin(join(dir, "b"), "herdr");
    process.env.PATH = [
      join(dir, "b"),
      join(dir, "a"),
      "/usr/bin",
    ].join(delimiter);

    process.env.HC_BIN = "hcfake"; // bare name in HC_BIN must be resolved too
    process.env.HERDR_BIN = "herdrfake";
    resetBinCache();
    assert.equal(hcBin(), fakeHc);
    assert.equal(herdrBin(), join(dir, "b", "herdrfake"));

    process.env.HC_BIN = "/custom/hc";
    delete process.env.HERDR_BIN;
    resetBinCache();
    assert.equal(hcBin(), "/custom/hc");
    assert.equal(herdrBin(), join(dir, "b", "herdr"));
  } finally {
    if (previous.PATH === undefined) delete process.env.PATH;
    else process.env.PATH = previous.PATH;
    if (previous.HC_BIN === undefined) delete process.env.HC_BIN;
    else process.env.HC_BIN = previous.HC_BIN;
    if (previous.HERDR_BIN === undefined) delete process.env.HERDR_BIN;
    else process.env.HERDR_BIN = previous.HERDR_BIN;
    resetBinCache();
    await rm(dir, { recursive: true, force: true });
  }
});

test("runtime: execCli reports a maxBuffer overflow instead of a generic failure", async () => {
  await assert.rejects(
    execCli(
      { bin: process.execPath, label: "node", missingHint: "" },
      ["-e", `process.stdout.write("x".repeat(${MAX_BUFFER + 1024}))`],
    ),
    (err: unknown) => {
      assert.ok(err instanceof HerdrError);
      assert.match(
        (err as Error).message,
        new RegExp(`produced more than ${MAX_BUFFER} bytes of output \\(maxBuffer\\)`),
      );
      return true;
    },
  );
});
