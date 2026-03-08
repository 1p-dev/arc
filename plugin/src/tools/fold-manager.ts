/**
 * Fold integration manager for workspaces.
 *
 * Handles attaching/detaching Fold semantic indexing to named workspaces,
 * plus admin operations (stats, reindex, search).
 */

import * as path from "path";
import { getDb } from "../db.js";
import { getFoldClient, isFoldConfigured, type FoldProject, type FoldProjectStats, type FoldSearchResult, type FoldReindexResponse, type FoldNotifyChangesResponse, type FoldMemory, type FoldHealthResponse, type FoldLlmProvider, type FoldEmbeddingProvider } from "./fold-client.js";
import { resolveWorkspaceBase } from "../workspace.js";

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export function foldStatus(): { configured: boolean; url?: string } {
  return {
    configured: isFoldConfigured(),
    url: process.env.FOLD_URL,
  };
}

export async function foldHealth(): Promise<FoldHealthResponse> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");
  return client.health();
}

// ---------------------------------------------------------------------------
// Path translation: agency-agent sees workspaces at e.g. /home/node/.openclaw/workspaces,
// but Fold's container mounts the same directory at a different path (e.g. /data/workspaces).
// FOLD_WORKSPACE_PREFIX overrides the base path sent to Fold.
// ---------------------------------------------------------------------------

function toFoldPath(localPath: string): string {
  const foldPrefix = process.env.FOLD_WORKSPACE_PREFIX?.trim();
  if (!foldPrefix) return localPath;

  const base = resolveWorkspaceBase();
  if (!localPath.startsWith(base)) return localPath;

  const relative = localPath.slice(base.length); // e.g. "/my-workspace"
  return path.posix.join(foldPrefix, relative);
}

// ---------------------------------------------------------------------------
// Attach Fold to a workspace (create project + store ID)
// ---------------------------------------------------------------------------

export async function foldAttach(params: {
  workspaceId: string;
  slug?: string;
  name?: string;
  description?: string;
  include?: string[];
  exclude?: string[];
}): Promise<FoldProject> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");

  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(params.workspaceId) as Record<string, unknown> | undefined;
  if (!row) throw new Error("workspace_not_found");

  // Already attached?
  if (row.foldProjectId) {
    try {
      return await client.getProject(row.foldProjectId as string);
    } catch {
      // Fold project was deleted externally -- allow re-attach
    }
  }

  const wsName = row.name as string;
  const wsSlug = row.slug as string;
  const localPath = row.localPath as string;

  const project = await client.createProject({
    slug: params.slug || wsSlug,
    name: params.name || wsName,
    description: params.description || `Workspace: ${wsName}`,
    provider: "local",
    root_path: toFoldPath(localPath),
    include: params.include ?? ["**/*"],
    exclude: params.exclude,
  });

  // Store the Fold project ID on the workspace row
  const now = new Date().toISOString();
  db.prepare("UPDATE workspaces SET foldProjectId = ?, updatedAt = ? WHERE id = ?").run(project.id, now, params.workspaceId);

  return project;
}

// ---------------------------------------------------------------------------
// Detach Fold from a workspace (delete project + clear ID)
// ---------------------------------------------------------------------------

export async function foldDetach(workspaceId: string): Promise<{ detached: true }> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as { foldProjectId?: string } | undefined;
  if (!row) throw new Error("workspace_not_found");
  if (!row.foldProjectId) throw new Error("fold_not_attached");

  try {
    await client.deleteProject(row.foldProjectId);
  } catch {
    // If the project was already deleted on Fold, just clear locally
  }

  const now = new Date().toISOString();
  db.prepare("UPDATE workspaces SET foldProjectId = NULL, updatedAt = ? WHERE id = ?").run(now, workspaceId);

  return { detached: true };
}

// ---------------------------------------------------------------------------
// Get Fold project for a workspace
// ---------------------------------------------------------------------------

export async function foldGetProject(workspaceId: string): Promise<FoldProject | null> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as { foldProjectId?: string } | undefined;
  if (!row) throw new Error("workspace_not_found");
  if (!row.foldProjectId) return null;

  try {
    return await client.getProject(row.foldProjectId);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

export async function foldGetStats(workspaceId: string): Promise<FoldProjectStats> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as { foldProjectId?: string } | undefined;
  if (!row) throw new Error("workspace_not_found");
  if (!row.foldProjectId) throw new Error("fold_not_attached");

  return client.getProjectStats(row.foldProjectId);
}

// ---------------------------------------------------------------------------
// Reindex
// ---------------------------------------------------------------------------

export async function foldReindex(workspaceId: string): Promise<FoldReindexResponse> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as { foldProjectId?: string } | undefined;
  if (!row) throw new Error("workspace_not_found");
  if (!row.foldProjectId) throw new Error("fold_not_attached");

  return client.reindexProject(row.foldProjectId);
}

// ---------------------------------------------------------------------------
// Notify Changes
// ---------------------------------------------------------------------------

export async function foldNotifyChanges(
  workspaceId: string,
  params: { changed?: string[]; removed?: string[] },
): Promise<FoldNotifyChangesResponse | null> {
  const client = getFoldClient();
  if (!client) return null;

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as { foldProjectId?: string } | undefined;
  if (!row?.foldProjectId) return null;

  return client.notifyChanges(row.foldProjectId, params);
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export async function foldSearch(
  workspaceId: string,
  params: { query: string; limit?: number; min_score?: number; source?: "agent" | "file" | "git" },
): Promise<{ query: string; results: FoldSearchResult[] }> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as { foldProjectId?: string } | undefined;
  if (!row) throw new Error("workspace_not_found");
  if (!row.foldProjectId) throw new Error("fold_not_attached");

  return client.search(row.foldProjectId, params);
}

// ---------------------------------------------------------------------------
// Memories
// ---------------------------------------------------------------------------

export async function foldListMemories(
  workspaceId: string,
  params?: { limit?: number; offset?: number },
): Promise<{ memories: FoldMemory[]; total: number }> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as { foldProjectId?: string } | undefined;
  if (!row) throw new Error("workspace_not_found");
  if (!row.foldProjectId) throw new Error("fold_not_attached");

  return client.listMemories(row.foldProjectId, params);
}

// ---------------------------------------------------------------------------
// List all Fold projects (admin)
// ---------------------------------------------------------------------------

export async function foldListProjects(): Promise<{ projects: FoldProject[]; total: number }> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");
  return client.listProjects();
}
