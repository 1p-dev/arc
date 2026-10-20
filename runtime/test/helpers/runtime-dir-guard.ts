import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * A suite that runs real commands must leave the package it runs from as it
 * found it. A review run of the exec suites (2026-10-20) found the worktree's
 * `runtime/node_modules` link gone partway through and could not say which
 * command took it, so the suites that execute commands work in their own temp
 * folders and check this around themselves: every entry at the top of
 * `runtime/` is still there, of the same kind (a link stays a link). New
 * entries are not judged, since other suites in the run may add them.
 */

const RUNTIME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export type RuntimeDirSnapshot = ReadonlyMap<string, string>;

async function kindOf(dir: string, entry: string): Promise<string> {
  const stat = await fs.lstat(path.join(dir, entry)).catch(() => null);
  return stat === null ? "missing" : stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "dir" : "file";
}

export async function snapshotRuntimeDir(dir: string = RUNTIME_DIR): Promise<RuntimeDirSnapshot> {
  const entries = await fs.readdir(dir);
  return new Map(await Promise.all(entries.map(async (entry) => [entry, await kindOf(dir, entry)] as const)));
}

/** The entries that went missing or changed kind since `before`; empty when the folder is intact. */
export async function runtimeDirChanges(before: RuntimeDirSnapshot, dir: string = RUNTIME_DIR): Promise<string[]> {
  const changed: string[] = [];
  for (const [entry, kind] of before) {
    const now = await kindOf(dir, entry);
    if (now !== kind) {
      changed.push(`${entry}: ${kind} -> ${now}`);
    }
  }
  return changed;
}
