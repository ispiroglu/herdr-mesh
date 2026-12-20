import { type HerdrResult } from "./runtime.js";
export { HerdrError } from "./runtime.js";
export type { HerdrResult } from "./runtime.js";
/**
 * Run a herdr-shaped command against the selected runtime adapter.
 *
 * `HERDR_MESH_RUNTIME=hc` (or auto-detection when only herdr-core is installed)
 * translates the herdr 0.9.5 argv into herdr-core's terminal vocabulary and
 * runs `hc`; otherwise the original `herdr` CLI is invoked unchanged.
 */
export declare function runHerdr(args: string[], opts?: {
    timeoutMs?: number;
}): Promise<HerdrResult>;
/** The original herdr 0.9.5 CLI transport. */
export declare function runHerdrCli(args: string[], opts?: {
    timeoutMs?: number;
}): Promise<HerdrResult>;
