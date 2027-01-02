/**
 * Flowdown execution engine -- flow resolver.
 *
 * V2 layout: every flow is a directory under the workspace's `flows/`
 * tree. The flow body lives at `<dir>/FLOW.md` and the directory name
 * (kebab-case) is the canonical flow name. Scripts colocate under
 * `<dir>/scripts/`. Flat `.flow.md` files are not supported.
 */

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { parseFlow } from "./parser.js";

export interface FlowIndexEntry {
  name: string;
  path: string; // absolute path to FLOW.md on disk
  dir: string; // absolute path to the flow directory
  workspaceId: string;
  filename: string; // always "FLOW.md" in v2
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

const FLOW_FILENAME = "FLOW.md";

/**
 * Resolve a flow by name within a workspace. Returns null if not found.
 *
 * Resolution precedence:
 *   1. **Absolute path** -> if it exists, use it. Accepts either a path
 *      to a `FLOW.md` file or a path to a flow directory (in which case
 *      we resolve to `<dir>/FLOW.md`).
 *   2. **Workspace-relative path** (contains `/`/`\` or names `FLOW.md`)
 *      -> tried under the workspace root verbatim and under
 *      `<workspace>/flows/<path>`. Same semantics as (1) -- directory
 *      or FLOW.md file both accepted.
 *   3. **Flat name** (no slash) -> look up in the workspace's flow
 *      index built from `flows/<name>/FLOW.md` directories.
 */
export function resolveFlow(
  nameOrPath: string,
  opts: {
    workspaceLocalPath: string;
    workspaceId: string;
  },
): FlowIndexEntry | null {
  // 1. Absolute path.
  if (nodePath.isAbsolute(nameOrPath)) {
    const resolved = resolveFlowFileOrDir(nameOrPath);
    if (!resolved) {
      return null;
    }
    return entryForFile(resolved, opts.workspaceId);
  }

  // 2. Workspace-relative path.
  const looksLikePath = nameOrPath.endsWith(FLOW_FILENAME) || nameOrPath.includes("/") || nameOrPath.includes("\\");
  if (looksLikePath) {
    const wsRoot = nodePath.resolve(opts.workspaceLocalPath);

    // 2a. Verbatim under the workspace root.
    const verbatim = nodePath.resolve(wsRoot, nameOrPath);
    if (verbatim === wsRoot || verbatim.startsWith(wsRoot + nodePath.sep)) {
      const resolved = resolveFlowFileOrDir(verbatim);
      if (resolved) {
        return entryForFile(resolved, opts.workspaceId);
      }
    }

    // 2b. Under <workspace>/flows/<path>.
    const flowsDir = nodePath.resolve(wsRoot, "flows");
    const underFlows = nodePath.resolve(flowsDir, nameOrPath);
    if (underFlows === flowsDir || underFlows.startsWith(flowsDir + nodePath.sep)) {
      const resolved = resolveFlowFileOrDir(underFlows);
      if (resolved) {
        return entryForFile(resolved, opts.workspaceId);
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

function getOrBuildIndex(workspaceId: string, workspaceLocalPath: string): WorkspaceFlowIndex {
  const existing = cache.get(workspaceId);
  if (existing && Date.now() - existing.builtAt < INDEX_TTL_MS) {
    return existing;
  }
  const idx = buildIndex(workspaceId, workspaceLocalPath);
  cache.set(workspaceId, idx);
  return idx;
}

function buildIndex(workspaceId: string, workspaceLocalPath: string): WorkspaceFlowIndex {
  const flowsDir = nodePath.join(workspaceLocalPath, "flows");
  const nameToEntry = new Map<string, FlowIndexEntry>();
  if (nodeFs.existsSync(flowsDir)) {
    for (const file of walkFlowFiles(flowsDir)) {
      const entry = entryForFile(file, workspaceId);
      if (entry) {
        nameToEntry.set(entry.name, entry);
      }
    }
  }
  return {
    workspaceId,
    workspaceLocalPath,
    nameToEntry,
    builtAt: Date.now(),
  };
}

/**
 * Given a path that may be a directory or a FLOW.md file, return the
 * absolute path to the FLOW.md file if one exists, else null.
 */
function resolveFlowFileOrDir(candidate: string): string | null {
  let stat: nodeFs.Stats;
  try {
    stat = nodeFs.statSync(candidate);
  } catch {
    return null;
  }
  if (stat.isDirectory()) {
    const flowFile = nodePath.join(candidate, FLOW_FILENAME);
    return nodeFs.existsSync(flowFile) ? flowFile : null;
  }
  if (stat.isFile() && nodePath.basename(candidate) === FLOW_FILENAME) {
    return candidate;
  }
  return null;
}

function entryForFile(file: string, workspaceId: string): FlowIndexEntry | null {
  try {
    const content = nodeFs.readFileSync(file, "utf-8");
    const flow = parseFlow(content, nodePath.basename(file));
    if (!flow.name) {
      return null;
    }
    const stat = nodeFs.statSync(file);
    return {
      name: flow.name,
      path: file,
      dir: nodePath.dirname(file),
      workspaceId,
      filename: nodePath.basename(file),
      modifiedAt: stat.mtimeMs,
    };
  } catch {
    return null;
  }
}

/**
 * Walk `flows/` and return every `FLOW.md` inside it.
 */
function walkFlowFiles(flowsDir: string): string[] {
  const out: string[] = [];
  function visit(dir: string) {
    let entries: nodeFs.Dirent[];
    try {
      entries = nodeFs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = nodePath.join(dir, e.name);
      if (e.isFile() && e.name === FLOW_FILENAME) {
        out.push(full);
      } else if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "scripts" && e.name !== "node_modules") {
        visit(full);
      }
    }
  }
  visit(flowsDir);
  return out;
}
