import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { HerdrError, getRuntime, resolveBin } from "../runtime.js";
import { buildHcRunArgs, runHcCli } from "../hc.js";
import { type ToolDef, type ToolResult, ok } from "./types.js";

// Every git call is argv-only (no shell) and bounded; nothing here deletes
// branches, prunes dirty trees, or passes --force.
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

export interface GitRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function runGit(
  args: string[],
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<GitRun> {
  return new Promise<GitRun>((resolve, reject) => {
    const bin = resolveBin("git");
    execFile(
      bin,
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            reject(new HerdrError(`git CLI not found (tried "${bin}")`));
            return;
          }
          if ((error as { killed?: boolean }).killed) {
            reject(
              new HerdrError(
                `git ${args.join(" ")} timed out after ${opts.timeoutMs ?? GIT_TIMEOUT_MS}ms`,
              ),
            );
            return;
          }
          resolve({
            code: typeof code === "number" ? code : null,
            stdout: stdout ?? "",
            stderr: stderr ?? error.message,
          });
          return;
        }
        resolve({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

function samePath(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

export interface WorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  detached?: boolean;
  bare?: boolean;
  locked?: boolean;
  prunable?: boolean;
  main?: boolean;
}

/** Parse `git worktree list --porcelain` output into structured entries. */
export function parseWorktreePorcelain(text: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | undefined;
  const push = () => {
    if (current) entries.push(current);
    current = undefined;
  };
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (line === "") {
      push();
      continue;
    }
    if (line.startsWith("worktree ")) {
      push();
      current = { path: line.slice("worktree ".length).trim() };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length).trim();
    else if (line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.replace(/^refs\/heads\//, "");
    } else if (line === "detached") current.detached = true;
    else if (line === "bare") current.bare = true;
    else if (line === "locked" || line.startsWith("locked ")) current.locked = true;
    else if (line === "prunable" || line.startsWith("prunable ")) current.prunable = true;
  }
  push();
  return entries;
}

async function repoRoot(repo?: string): Promise<string> {
  const cwd = repo ? path.resolve(String(repo)) : process.cwd();
  const res = await runGit(["rev-parse", "--show-toplevel"], { cwd });
  if (res.code !== 0) {
    throw new HerdrError(
      `not a git repository: ${cwd} (${(res.stderr || res.stdout).trim()})`,
    );
  }
  return path.resolve(res.stdout.trim());
}

async function listRaw(root: string): Promise<WorktreeEntry[]> {
  const res = await runGit(["worktree", "list", "--porcelain"], { cwd: root });
  if (res.code !== 0) {
    throw new HerdrError(
      `git worktree list failed: ${(res.stderr || res.stdout).trim()}`,
    );
  }
  return parseWorktreePorcelain(res.stdout).map((entry) => ({
    ...entry,
    main: samePath(entry.path, root),
  }));
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

const worktreeNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
  .refine((value) => !value.includes(".."), "must not contain '..'");

const HC_TERMINAL_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const LIST_LIMIT = 100;
const DIRTY_EVIDENCE_LIMIT = 20;

export interface CreateWorktreeArgs {
  repo?: string;
  name: string;
  branch?: string;
  base?: string;
  path?: string;
  spawn_kind?: string;
  spawn_template?: string;
  spawn_name?: string;
  spawn_args?: string[];
}

export async function createWorktree(args: CreateWorktreeArgs): Promise<Record<string, unknown>> {
  const name = String(args.name);
  const root = await repoRoot(args.repo);
  const treePath = args.path
    ? path.resolve(String(args.path))
    : path.join(root, ".worktrees", name);

  if (samePath(treePath, root)) {
    throw new HerdrError("worktree path must differ from the repository root");
  }

  const spawnKind = args.spawn_kind?.trim() || undefined;
  const spawnTemplate = args.spawn_template?.trim() || undefined;
  const spawn =
    spawnTemplate || spawnKind
      ? {
          kind: spawnKind,
          template: spawnTemplate,
          name: String(args.spawn_name ?? name),
          argv: Array.isArray(args.spawn_args)
            ? args.spawn_args.map(String)
            : undefined,
        }
      : undefined;

  // Validate spawn prerequisites before touching git so a bad request has no side effects.
  if (spawn) {
    if ((await getRuntime()) !== "hc") {
      throw new HerdrError(
        "spawning an agent in a worktree uses `hc run --cwd <tree> --label worktree=...`; it requires the hc runtime (set HERDR_MESH_RUNTIME=hc)",
      );
    }
    if (!HC_TERMINAL_NAME.test(spawn.name)) {
      throw new HerdrError(
        `hc terminal name "${spawn.name}" is invalid: use 1-32 chars of a-z 0-9 - _ . (pass spawn_name when the worktree name has other characters)`,
      );
    }
  }

  if (await pathExists(treePath)) {
    throw new HerdrError(`worktree path already exists: ${treePath}`);
  }

  const branch = String(args.branch ?? name).trim();
  const refCheck = await runGit(["check-ref-format", "--branch", branch], {
    cwd: root,
  });
  if (refCheck.code !== 0) {
    throw new HerdrError(`invalid branch name "${branch}"`);
  }

  const existsRes = await runGit(
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    { cwd: root },
  );
  const branchExists = existsRes.code === 0;
  if (branchExists && args.base) {
    throw new HerdrError(
      `branch "${branch}" already exists; base can only be used when creating a new branch`,
    );
  }

  const addArgs = ["worktree", "add"];
  if (branchExists) {
    addArgs.push(treePath, branch);
  } else {
    addArgs.push("-b", branch, treePath);
    if (args.base) addArgs.push(String(args.base));
  }
  const added = await runGit(addArgs, { cwd: root });
  if (added.code !== 0) {
    throw new HerdrError(
      `git worktree add failed: ${(added.stderr || added.stdout).trim()}`,
    );
  }

  const result: Record<string, unknown> = {
    repo: root,
    worktree: treePath,
    branch,
    base: branchExists ? undefined : (args.base ? String(args.base) : "HEAD"),
    attached_existing_branch: branchExists,
  };

  if (spawn) {
    try {
      const hcArgs = buildHcRunArgs({
        name: spawn.name,
        kind: spawn.kind,
        template: spawn.template,
        cwd: treePath,
        argv: spawn.argv,
        labels: { worktree: name, branch },
      });
      const ran = await runHcCli(hcArgs, { timeoutMs: 90_000 });
      const info = ran.json as
        | { address?: string; name?: string; state?: string }
        | undefined;
      result.spawned = {
        name: spawn.name,
        ...(spawn.template ? { template: spawn.template } : {}),
        ...(spawn.kind ? { kind: spawn.kind } : {}),
        address: info?.address,
        state: info?.state,
        labels: { worktree: name, branch },
      };
    } catch (err) {
      // The worktree was just created and has no user changes yet; remove it
      // without --force, and keep the original error if git refuses.
      const cleanup = await runGit(["worktree", "remove", treePath], {
        cwd: root,
      });
      const cleanupNote =
        cleanup.code === 0
          ? "fresh worktree removed"
          : `cleanup left the worktree in place: ${(cleanup.stderr || cleanup.stdout).trim()}`;
      throw new HerdrError(
        `spawn failed after creating worktree ${treePath}: ${err instanceof Error ? err.message : String(err)} (${cleanupNote})`,
      );
    }
  }

  return result;
}

export async function listWorktrees(
  repo?: string,
): Promise<Record<string, unknown>> {
  const root = await repoRoot(repo);
  const all = await listRaw(root);
  const worktrees = all.slice(0, LIST_LIMIT);
  return {
    repo: root,
    total: all.length,
    truncated: all.length > LIST_LIMIT,
    worktrees,
  };
}

export interface RemoveWorktreeArgs {
  repo?: string;
  name?: string;
  path?: string;
  clean?: boolean;
}

export async function removeWorktree(
  args: RemoveWorktreeArgs,
): Promise<Record<string, unknown>> {
  const root = await repoRoot(args.repo);
  if (!args.name && !args.path) {
    throw new HerdrError("herdr_worktree_remove needs `name` or `path`");
  }
  const target = args.path
    ? path.resolve(String(args.path))
    : path.join(root, ".worktrees", String(args.name));

  if (samePath(target, root)) {
    throw new HerdrError("refusing to remove the repository's main worktree");
  }

  const entries = await listRaw(root);
  const entry = entries.find((candidate) => samePath(candidate.path, target));
  if (!entry) {
    throw new HerdrError(`not a registered worktree of ${root}: ${target}`);
  }

  if (!(await pathExists(target))) {
    // Directory already gone: prune only the stale administrative record.
    const prune = await runGit(["worktree", "prune"], { cwd: root });
    if (prune.code !== 0) {
      throw new HerdrError(
        `git worktree prune failed: ${(prune.stderr || prune.stdout).trim()}`,
      );
    }
    return {
      removed: target,
      pruned: true,
      branch: entry.branch ?? null,
      note: "directory was already gone; stale worktree record pruned. Branch kept.",
    };
  }

  const status = await runGit(["status", "--porcelain"], { cwd: target });
  if (status.code !== 0) {
    throw new HerdrError(
      `could not inspect worktree ${target}: ${(status.stderr || status.stdout).trim()}`,
    );
  }
  const dirty = status.stdout
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);

  if (dirty.length > 0 && args.clean !== true) {
    throw new HerdrError(
      `refusing to remove dirty worktree ${target}: ${dirty.length} uncommitted/untracked item(s). ` +
        `Clean the tree yourself or pass clean=true to acknowledge. Evidence (first ${Math.min(dirty.length, DIRTY_EVIDENCE_LIMIT)}):\n` +
        dirty.slice(0, DIRTY_EVIDENCE_LIMIT).join("\n"),
    );
  }

  // `--force` is never passed: git remains the final guard even with clean=true.
  const removed = await runGit(["worktree", "remove", target], { cwd: root });
  if (removed.code !== 0) {
    const evidence =
      dirty.length > 0
        ? `\nDirty items:\n${dirty.slice(0, DIRTY_EVIDENCE_LIMIT).join("\n")}`
        : "";
    throw new HerdrError(
      `git refused to remove ${target} (this tool never passes --force): ${(removed.stderr || removed.stdout).trim()}${evidence}`,
    );
  }

  return {
    removed: target,
    branch: entry.branch ?? null,
    note: "worktree removed; branch kept (tools never delete branches).",
  };
}

export const worktreeTools: ToolDef[] = [
  {
    name: "herdr_worktree_create",
    description:
      "Create an isolated git worktree (default: <repo>/.worktrees/<name> on a new branch named after it) and optionally start an agent inside it with `hc run --bg --cwd <tree> --label worktree=<name> --label branch=<branch>`. Worktree name, branch, base ref and path are optional overrides. Requires a git repo (defaults to the server's cwd; pass `repo` to target another).",
    inputSchema: {
      name: worktreeNameSchema.describe(
        "Worktree identifier: used for the default path .worktrees/<name> and default branch <name>.",
      ),
      repo: z
        .string()
        .optional()
        .describe("Path inside the git repository (default: server cwd)."),
      branch: z
        .string()
        .optional()
        .describe("Branch to create/attach (default: <name>)."),
      base: z
        .string()
        .optional()
        .describe("Start point for a new branch (default: HEAD). Not allowed when the branch already exists."),
      path: z
        .string()
        .optional()
        .describe("Explicit worktree path (default: <repo>/.worktrees/<name>)."),
      spawn_kind: z
        .string()
        .optional()
        .describe("hc runtime only: agent kind to start in the worktree (e.g. pi, agy, claude)."),
      spawn_template: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe("hc runtime only: hc template name to start in the worktree (e.g. agy-helium, pi-deepseek). Takes precedence over `spawn_kind`; pass initial task in `spawn_args`."),
      spawn_name: z
        .string()
        .optional()
        .describe("hc terminal name for the spawned agent (default: <name>; must match a-z0-9._- , max 32)."),
      spawn_args: z
        .array(z.string())
        .optional()
        .describe("Extra arguments passed to the spawned agent program (or task string(s) for `spawn_template`)."),
    },
    timeoutMs: 120_000,
    run: async (a): Promise<ToolResult> => {
      const result = await createWorktree({
        repo: a.repo as string | undefined,
        name: String(a.name),
        branch: a.branch as string | undefined,
        base: a.base as string | undefined,
        path: a.path as string | undefined,
        spawn_kind: a.spawn_kind as string | undefined,
        spawn_template: a.spawn_template as string | undefined,
        spawn_name: a.spawn_name as string | undefined,
        spawn_args: a.spawn_args as string[] | undefined,
      });
      return ok(JSON.stringify(result, null, 2));
    },
  },
  {
    name: "herdr_worktree_list",
    description:
      "List the git worktrees of a repository (parsed from `git worktree list --porcelain`): path, HEAD, branch, detached/locked/prunable flags, and which one is the main worktree. Read-only.",
    inputSchema: {
      repo: z
        .string()
        .optional()
        .describe("Path inside the git repository (default: server cwd)."),
    },
    run: async (a): Promise<ToolResult> => {
      const result = await listWorktrees(a.repo as string | undefined);
      return ok(JSON.stringify(result, null, 2));
    },
  },
  {
    name: "herdr_worktree_remove",
    description:
      "Safely remove a registered git worktree (by `name` → <repo>/.worktrees/<name>, or explicit `path`). Refuses dirty trees (modified/untracked) unless clean=true, never passes `--force` to git, never deletes the branch, and refuses the main worktree. If the directory is already gone it prunes only the stale record.",
    inputSchema: {
      name: worktreeNameSchema.optional().describe("Worktree name under <repo>/.worktrees/<name>."),
      path: z.string().optional().describe("Explicit worktree path."),
      repo: z
        .string()
        .optional()
        .describe("Path inside the git repository (default: server cwd)."),
      clean: z
        .boolean()
        .optional()
        .describe("Acknowledge the tree's state and bypass the pre-check; git still refuses dirty trees because --force is never passed."),
    },
    run: async (a): Promise<ToolResult> => {
      const result = await removeWorktree({
        repo: a.repo as string | undefined,
        name: a.name as string | undefined,
        path: a.path as string | undefined,
        clean: a.clean as boolean | undefined,
      });
      return ok(JSON.stringify(result, null, 2));
    },
  },
];
