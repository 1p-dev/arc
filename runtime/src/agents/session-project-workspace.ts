/**
 * Where a session's own work belongs on disk.
 *
 * A session that belongs to a project writes into that project's default
 * workspace, not into the agent's own main workspace (#598, #615): media, the
 * workspace-file tools and `exec` all resolve the default-write directory
 * here, so a file written by a project session lands in its project.
 *
 * Returns `null` for a session with no project, for the default project (whose
 * work belongs in the agent workspace), or whenever the project's default
 * workspace cannot be resolved -- in every one of those cases the caller keeps
 * its existing agent-workspace behaviour. Any failure resolves to `null` rather
 * than throwing: this only ever selects a default, and a hook running before a
 * message is written never breaks on a missing row.
 */
import * as nodePath from "node:path";
import { sessionIndexGetProjectId } from "../chat-catalog/session-index.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID, getProject } from "../projects/store.js";

export type SessionProjectWorkspace = {
  workspaceDir: string;
  workspaceId: string;
  workspaceName: string;
};

/**
 * A workspace named by the directory it lives at, for describing where a write
 * went. `agentId` is the agent whose own workspace it is, null for a project's
 * or a standalone Workspace.
 */
export type WorkspaceIdentity = { workspaceId: string; workspaceName: string; agentId?: string | null };

/**
 * The session's project workspace, or `null` when there isn't one -- no
 * session key, no project, the default project, or no resolvable default
 * workspace for the project.
 */
export function resolveSessionProjectWorkspace(sessionKey: string | undefined): SessionProjectWorkspace | null {
  if (!sessionKey) {
    return null;
  }
  try {
    const projectId = sessionIndexGetProjectId(sessionKey);
    if (!projectId || projectId === DEFAULT_PROJECT_ID) {
      return null;
    }
    const project = getProject(projectId);
    const workspaceId = project?.defaultWorkspaceId;
    if (!workspaceId) {
      return null;
    }
    const row = getOrchestrationDb().prepare("SELECT localPath, name FROM workspaces WHERE id = ?").get(workspaceId) as
      | { localPath?: string; name?: string }
      | undefined;
    if (!row?.localPath) {
      return null;
    }
    // The name is what makes a wrong workspace legible in a tool result; an
    // unnamed row still resolves, it just cannot be described (#615).
    return { workspaceDir: row.localPath, workspaceId, workspaceName: row.name || workspaceId };
  } catch {
    return null;
  }
}

/**
 * The workspace a directory belongs to, or `null` when nothing knows.
 *
 * Needed to say where a write actually went. Naming only the workspace the file
 * SHOULD have gone to leaves the more useful half of the sentence missing: an
 * agent that wrote to the wrong place needs to be told which place that was. A
 * cwd is often a subdirectory of a workspace rather than its root, so this
 * walks up to the first ancestor that is a registered workspace and stops at
 * the filesystem root. Failure is `null` rather than a throw, for the same
 * reason as above: this only ever decorates a result that has already happened.
 */
export function resolveWorkspaceByPath(dir: string | undefined): WorkspaceIdentity | null {
  const found = registeredAncestor(dir);
  return found
    ? { workspaceId: found.row.id, workspaceName: found.row.name || found.row.id, agentId: found.row.agentId || null }
    : null;
}

/**
 * The workspace a directory belongs to and where the directory is inside it,
 * as a `/`-separated path ("" for the workspace's own root), or `null` when
 * nothing knows. For a surface that lists the files a path relative to that
 * directory can name, through the workspace's own file methods.
 */
export function resolveWorkspaceFolder(dir: string | undefined): { workspaceId: string; path: string } | null {
  const found = registeredAncestor(dir);
  if (!found) {
    return null;
  }
  const inside = nodePath.relative(found.at, found.dir);
  return { workspaceId: found.row.id, path: inside.split(nodePath.sep).filter(Boolean).join("/") };
}

/** The nearest directory at or above `dir` that is a registered workspace, walking up to the filesystem root. */
function registeredAncestor(
  dir: string | undefined,
): { row: { id: string; name?: string; agentId?: string | null }; at: string; dir: string } | null {
  if (!dir) {
    return null;
  }
  try {
    const statement = getOrchestrationDb().prepare("SELECT id, name, agentId FROM workspaces WHERE localPath = ?");
    const start = nodePath.resolve(dir);
    let current = start;
    for (;;) {
      const row = statement.get(current) as { id?: string; name?: string; agentId?: string | null } | undefined;
      if (row?.id) {
        return { row: { ...row, id: row.id }, at: current, dir: start };
      }
      const parent = nodePath.dirname(current);
      if (parent === current) {
        return null;
      }
      current = parent;
    }
  } catch {
    return null;
  }
}
