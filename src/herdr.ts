import { execCli, getRuntime, herdrBin, type HerdrResult } from "./runtime.js";
import { translateHerdrToHc, runHcCli } from "./hc.js";

export { HerdrError } from "./runtime.js";
export type { HerdrResult } from "./runtime.js";

/**
 * Run a herdr-shaped command against the selected runtime adapter.
 *
 * `HERDR_MESH_RUNTIME=hc` (or auto-detection when only herdr-core is installed)
 * translates the herdr 0.9.5 argv into herdr-core's terminal vocabulary and
 * runs `hc`; otherwise the original `herdr` CLI is invoked unchanged.
 */
export async function runHerdr(
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<HerdrResult> {
  const runtime = await getRuntime();
  if (runtime === "hc") {
    return runHcCli(translateHerdrToHc(args), opts);
  }
  return runHerdrCli(args, opts);
}

/** The original herdr 0.9.5 CLI transport. */
export function runHerdrCli(
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<HerdrResult> {
  return execCli(
    {
      bin: herdrBin(),
      label: "herdr",
      missingHint:
        "Install it from https://herdr.dev or set HERDR_BIN to its path.",
    },
    args,
    opts,
  );
}
