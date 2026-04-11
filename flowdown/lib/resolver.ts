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
 * Resolution precedence:
 *   1. **Absolute path** -> if it exists and ends in .flow.md, use it.
 *      Accepted unconditionally; the caller is explicitly pointing at a
 *      file and the engine only reads it as prose, so there is no
 *      sandbox to escape.
 *   2. **Workspace-relative path** (contains `/` or `\` or ends in
 *      `.flow.md`) -> tried in two locations, in order:
 *      a. `<workspace>/<path>` -- verbatim, so flows stored anywhere in
 *         the workspace (examples, planning dirs, repos/...) can be run
 *         directly without needing to be copied into `flows/`.
 *      b. `<workspace>/flows/<path>` -- historical location; kept so
 *         short-hand like `subdir/myflow.flow.md` still works.
 *      The verbatim candidate must stay inside the workspace root
 *      (defence against `..` traversal). The flows/ candidate must stay
 *      inside `flows/`.
 *   3. **Flat name** (no slash, no extension) -> look up in the
 *      workspace's `flows/` index. This is the canonical "run my flow
 *      by its declared name" path.
 */
export function resolveFlow(
  nameOrPath: string,
  opts: {
    workspaceLocalPath: string;
    workspaceId: string;
  },
): FlowIndexEntry | null {
  // 1. Absolute path -- use directly if it exists.
  if (nodePath.isAbsolute(nameOrPath)) {
    const withExt = nameOrPath.endsWith(".flow.md") ? nameOrPath : `${nameOrPath}.flow.md`;
    if (!nodeFs.existsSync(withExt)) return null;
    return entryForFile(withExt, opts.workspaceId);
  }

  // 2. Workspace-relative path.
  const looksLikePath = nameOrPath.endsWith(".flow.md")
    || nameOrPath.includes("/")
    || nameOrPath.includes("\\");
  if (looksLikePath) {
    const wsRoot = nodePath.resolve(opts.workspaceLocalPath);

    // 2a. Try verbatim under the workspace root.
    const verbatim = nodePath.resolve(wsRoot, nameOrPath);
    // Containment: must stay inside the workspace root.
    if (verbatim === wsRoot || verbatim.startsWith(wsRoot + nodePath.sep)) {
      const withExt = verbatim.endsWith(".flow.md") ? verbatim : `${verbatim}.flow.md`;
      if (nodeFs.existsSync(withExt)) {
        return entryForFile(withExt, opts.workspaceId);
      }
    }

    // 2b. Fall back to <workspace>/flows/<path> for short-hand.
    const flowsDir = nodePath.resolve(wsRoot, "flows");
    const underFlows = nodePath.resolve(flowsDir, nameOrPath);
    if (underFlows === flowsDir || underFlows.startsWith(flowsDir + nodePath.sep)) {
      const withExt = underFlows.endsWith(".flow.md") ? underFlows : `${underFlows}.flow.md`;
      if (nodeFs.existsSync(withExt)) {
        return entryForFile(withExt, opts.workspaceId);
      }
    }

    return null;
  }

  // 3. Flat name: look up the workspace index.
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
