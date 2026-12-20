import { type ToolDef } from "./types.js";
export interface GitRun {
    code: number | null;
    stdout: string;
    stderr: string;
}
export declare function runGit(args: string[], opts?: {
    cwd?: string;
    timeoutMs?: number;
}): Promise<GitRun>;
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
export declare function parseWorktreePorcelain(text: string): WorktreeEntry[];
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
export declare function createWorktree(args: CreateWorktreeArgs): Promise<Record<string, unknown>>;
export declare function listWorktrees(repo?: string): Promise<Record<string, unknown>>;
export interface RemoveWorktreeArgs {
    repo?: string;
    name?: string;
    path?: string;
    clean?: boolean;
}
export declare function removeWorktree(args: RemoveWorktreeArgs): Promise<Record<string, unknown>>;
export declare const worktreeTools: ToolDef[];
