/**
 * Flowdown execution engine -- flow resolver.
 *
 * V1 is strictly workspace-local: a run only sees flows in its own
 * workspace's `flows/` directory. Sub-flows resolve against the parent's
 * workspace. No cross-workspace pool.
 *
 * See planning/flowdown/BUILD-PLAN-ENGINE.md (Flow discovery section).
 */

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { parseFlow } from "./parser.js";

export interface FlowIndexEntry {
  name: string;
  path: string;          // absolute path on disk
  workspaceId: string;
  filename: string;
  modifiedAt: number;
}

interface WorkspaceFlowIndex {
  workspaceId: string;
  workspaceLocalPath: string;
  nameToEntry: Map<string, FlowIndexEntry>;
  builtAt: number;
}

const cache = new Map<string, WorkspaceFlowIndex>();
const INDEX_TTL_MS = 60_000;

/**
 * Resolve a flow by name within a workspace. Returns null if not found.
 *
 * Path resolution:
 *   - A flow name -> look up in the workspace's flows/ index
 *   - A relative path -> resolved against <workspace>/flows/
 *   - An absolute path -> NOT accepted in production for security;
 *     caller must opt in via `allowAbsolute`
 */
export function resolveFlow(
  nameOrPath: string,
  opts: {
    workspaceLocalPath: string;
    workspaceId: string;
    allowAbsolute?: boolean;
  },
): FlowIndexEntry | null {
  // Absolute path? Opt-in only.
  if (nodePath.isAbsolute(nameOrPath)) {
    if (!opts.allowAbsolute) return null;
    if (!nodeFs.existsSync(nameOrPath)) return null;
    return entryForFile(nameOrPath, opts.workspaceId);
  }

  // Workspace-relative path?
  if (nameOrPath.endsWith(".flow.md") || nameOrPath.includes("/") || nameOrPath.includes("\\")) {
    const flowsDir = nodePath.join(opts.workspaceLocalPath, "flows");
    const full = nodePath.join(flowsDir, nameOrPath);
    // Make sure we are still inside flows/
    if (!full.startsWith(flowsDir)) return null;
    const withExt = full.endsWith(".flow.md") ? full : `${full}.flow.md`;
    if (!nodeFs.existsSync(withExt)) return null;
    return entryForFile(withExt, opts.workspaceId);
  }

  // Flat name: look up the workspace index
  const idx = getOrBuildIndex(opts.workspaceId, opts.workspaceLocalPath);
  return idx.nameToEntry.get(nameOrPath) ?? null;
}

/**
 * Drop the cached index for a workspace (called when flows/ changes or on
 * operator request).
 */
export function invalidateWorkspaceIndex(workspaceId: string): void {
  cache.delete(workspaceId);
}

function getOrBuildIndex(
  workspaceId: string,
  workspaceLocalPath: string,
): WorkspaceFlowIndex {
  const existing = cache.get(workspaceId);
  if (existing && Date.now() - existing.builtAt < INDEX_TTL_MS) {
    return existing;
  }
  const idx = buildIndex(workspaceId, workspaceLocalPath);
  cache.set(workspaceId, idx);
  return idx;
}

function buildIndex(
  workspaceId: string,
  workspaceLocalPath: string,
): WorkspaceFlowIndex {
  const flowsDir = nodePath.join(workspaceLocalPath, "flows");
  const nameToEntry = new Map<string, FlowIndexEntry>();
  if (nodeFs.existsSync(flowsDir)) {
    for (const file of walkFlowFiles(flowsDir)) {
      const entry = entryForFile(file, workspaceId);
      if (entry) nameToEntry.set(entry.name, entry);
    }
  }
  return {
    workspaceId,
    workspaceLocalPath,
    nameToEntry,
    builtAt: Date.now(),
  };
}

function entryForFile(file: string, workspaceId: string): FlowIndexEntry | null {
  try {
    const content = nodeFs.readFileSync(file, "utf-8");
    const flow = parseFlow(content, nodePath.basename(file));
    if (!flow.name) return null;
    const stat = nodeFs.statSync(file);
    return {
      name: flow.name,
      path: file,
      workspaceId,
      filename: nodePath.basename(file),
      modifiedAt: stat.mtimeMs,
    };
  } catch {
    return null;
  }
}

function walkFlowFiles(dir: string): string[] {
  try {
    const entries = nodeFs.readdirSync(dir, { recursive: true }) as string[];
    return entries
      .filter((e) => e.endsWith(".flow.md"))
      .map((e) => nodePath.join(dir, e));
  } catch {
    return [];
  }
}
