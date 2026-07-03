/**
 * Fold integration manager for workspaces.
 *
 * Handles attaching/detaching Fold semantic indexing to named workspaces,
 * plus admin operations (stats, reindex, search).
 */

import * as path from "path";
import * as fs from "node:fs";
import { getDb } from "../db.js";
import { getFoldClient, isFoldConfigured, type FoldProject, type FoldProjectStats, type FoldSearchResult, type FoldReindexResponse, type FoldNotifyChangesResponse, type FoldMemory, type FoldHealthResponse } from "./fold-client.js";
import { resolveWorkspaceBase } from "../workspace.js";

// Normalise a subdir param: strip leading/trailing slashes, reject "..", reject empty.
function normaliseSubdir(subdir: string | undefined): string | undefined {
  if (subdir == null) return undefined;
  const trimmed = subdir.replace(/^[/\\]+|[/\\]+$/g, "").trim();
  if (!trimmed) return undefined;
  if (trimmed.split(/[/\\]/).some((seg) => seg === "..")) {
    throw new Error("fold_subdir_invalid: '..' segments not allowed");
  }
  return trimmed.replace(/\\/g, "/");
}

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
  /**
   * Subdirectory within the workspace to index (e.g. "fold").
   * If provided, Fold's `root_path` is `<localPath>/<subdir>` and the watcher
   * only notifies Fold for changes inside that subdirectory.
   * Omit for legacy behaviour (index workspace root).
   */
  subdir?: string;
}): Promise<FoldProject> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");

  const subdir = normaliseSubdir(params.subdir);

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

  // If a subdir was requested, ensure it exists before Fold tries to scan it.
  // Fold tolerates missing dirs but yields an empty index until something appears.
  const indexedRoot = subdir ? path.join(localPath, subdir) : localPath;
  if (subdir) {
    try { fs.mkdirSync(indexedRoot, { recursive: true }); } catch { /* best effort */ }
  }

  // Fold PROJECT slugs are a single namespace shared with memory-system
  // projects, and duplicate-named agents share a workspace slug (two "Eira"
  // agents both slug to "eira"). Deployed Fold returns 409 ALREADY_EXISTS on a
  // duplicate slug, which used to leave the second agent's corpus silently
  // unattached (foldProjectId null) — the workspace-side twin of the
  // attachFoldToMemorySystem collision. Retry with numeric suffixes; the
  // stored binding is the immutable project UUID, so the slug is cosmetic.
  const baseSlug = params.slug || wsSlug;
  const slugCandidates = [baseSlug, `${baseSlug}-2`, `${baseSlug}-3`, `${baseSlug}-4`];
  let project: FoldProject | undefined;
  let lastCreateErr: unknown;
  for (const candidate of slugCandidates) {
    try {
      project = await client.createProject({
        slug: candidate,
        name: params.name || wsName,
        description: params.description || `Workspace: ${wsName}`,
        provider: "local",
        root_path: toFoldPath(indexedRoot),
        include: params.include ?? ["**/*"],
        exclude: params.exclude,
      });
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/\(409\)|already[_ ]exists/i.test(msg)) {
        lastCreateErr = err; // slug taken (e.g. by a same-named agent's project) -- try the next
        continue;
      }
      throw err; // a real failure (Fold unreachable / bad root_path / ...)
    }
  }
  if (!project) {
    throw lastCreateErr ?? new Error(`fold_slug_exhausted: no free Fold slug for workspace '${baseSlug}'`);
  }

  // Store the Fold project ID + subdir on the workspace row
  const now = new Date().toISOString();
  db.prepare("UPDATE workspaces SET foldProjectId = ?, foldSubdir = ?, updatedAt = ? WHERE id = ?")
    .run(project.id, subdir ?? null, now, params.workspaceId);

  return project;
}

/**
 * Give a MEMORY SYSTEM its own Fold project so `context_search` can find it.
 *
 * Unlike `foldAttach` (one project per WORKSPACE row, stored on `workspaces`),
 * this binds the project to the `memory_systems` row, rooted at the system's
 * Fold-indexed content dir (`<system_root>/memory/`). An agent's in-workspace
 * memory shares the agent's workspace with the working-corpus `fold/` project,
 * so the two are deliberately separate Fold projects — different concerns.
 *
 * Verify-and-heal, not a blind no-op: an existing binding is CHECKED against
 * the system's current root before being trusted. A binding goes stale two
 * ways — the project was deleted externally, or the system's root moved while
 * the project kept indexing the abandoned dir (live incident: easy-support-kb,
 * re-created after its agent existed so its home changed). Stale roots are
 * relocated, dead bindings are cleared and re-attached, half-bindings (slug or
 * id missing on the row) are repaired. Throws on real Fold failures (create /
 * relocate errors) — callers log; a failure leaves the memory fully usable,
 * just not yet searchable.
 */
export async function attachFoldToMemorySystem(slug: string): Promise<FoldProject | null> {
  if (!isFoldConfigured()) return null;
  const client = getFoldClient();
  if (!client) return null;

  const { getMemorySystem, registerMemorySystem, inboxPath } = await import("../memory-systems.js");
  const row = getMemorySystem(slug);
  if (!row) return null;

  // The Fold-indexed content is `<system_root>/memory/` (inboxPath resolves the
  // legacy shapes too; its parent is the indexed root). Ensure it exists so
  // Fold doesn't scan a missing dir.
  const indexedRoot = path.dirname(inboxPath(row.system_root));
  try { fs.mkdirSync(indexedRoot, { recursive: true }); } catch { /* best effort */ }

  if (row.fold_project || row.fold_project_id) {
    let project: FoldProject | null = null;
    try {
      project = await client.getProject(row.fold_project_id || row.fold_project!);
    } catch { /* deleted externally — cleared + re-attached below */ }

    if (project && project.root_path === toFoldPath(indexedRoot)) {
      // Healthy binding. Repair the ROW if it's a half-binding (slug or id
      // missing) so the Memories UI and context_search resolve it again.
      if (!row.fold_project || !row.fold_project_id) {
        registerMemorySystem({
          slug,
          workspace_path: row.workspace_path,
          system_root: row.system_root,
          fold_project: project.slug,
          fold_project_id: project.id,
          fold_endpoint_url: row.fold_endpoint_url,
          fold_token_var: row.fold_token_var,
          is_legacy_engram: row.is_legacy_engram,
        });
      }
      return project;
    }

    if (project) {
      // Stale root — the system lives somewhere else now. Re-point the project
      // at the current home and reindex; relocate carries the full binding
      // (incl. a repaired slug/id pair) back onto the row.
      const res = await relocateFoldForMemorySystem({ slug, newSystemRoot: row.system_root, reindex: true });
      registerMemorySystem({
        slug,
        workspace_path: row.workspace_path,
        system_root: row.system_root,
        fold_project: res.project.slug,
        fold_project_id: res.project.id,
        fold_endpoint_url: row.fold_endpoint_url,
        fold_token_var: row.fold_token_var,
        is_legacy_engram: row.is_legacy_engram,
      });
      return res.project;
    }

    // Project gone — clear the dead binding and fall through to a fresh attach.
    registerMemorySystem({
      slug,
      workspace_path: row.workspace_path,
      system_root: row.system_root,
      fold_project: null,
      fold_project_id: null,
      fold_endpoint_url: null,
      fold_token_var: null,
      is_legacy_engram: row.is_legacy_engram,
    });
  }

  // The Fold PROJECT slug shares a namespace with WORKSPACE projects (foldAttach
  // slugs a workspace project by the workspace/agent id). For an agent's PRIMARY
  // memory the memory-system slug == the agent id == its workspace slug, so a
  // bare create collides with the agent's own workspace-corpus project. Fold
  // <= 0.5.x returns 409 ALREADY_EXISTS on a duplicate slug (newer Fold
  // auto-dedups) -- so on a conflict we retry with a `-mem` suffix. The two
  // projects index DIFFERENT roots (<ws>/fold vs <ws>/memory/memory) and must
  // stay separate; do NOT merge/relocate the colliding project onto the memory
  // system. context_search resolves by fold_project_id (UUID) first, slug
  // second, so the stored slug is cosmetic -- we persist whatever Fold assigns.
  const slugCandidates = [slug, `${slug}-mem`, `${slug}-mem-2`, `${slug}-mem-3`];
  let project: FoldProject | undefined;
  let lastCreateErr: unknown;
  for (const candidate of slugCandidates) {
    try {
      project = await client.createProject({
        slug: candidate,
        name: row.title ?? slug,
        description: row.purpose ? row.purpose.slice(0, 200) : `Memory system: ${slug}`,
        provider: "local",
        root_path: toFoldPath(indexedRoot),
        include: ["**/*"],
      });
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/\(409\)|already[_ ]exists/i.test(msg)) {
        lastCreateErr = err; // slug taken (e.g. by the agent's workspace project) -- try the next
        continue;
      }
      throw err; // a real failure (Fold unreachable / bad root_path / ...) -- let the caller log it
    }
  }
  if (!project) {
    throw lastCreateErr ?? new Error(`fold_slug_exhausted: no free Fold slug for memory system '${slug}'`);
  }

  // Store the full binding (slug + immutable UUID) on the memory_systems row,
  // so context_search resolves it by id first, slug as fallback.
  registerMemorySystem({
    slug,
    workspace_path: row.workspace_path,
    system_root: row.system_root,
    fold_project: project.slug,
    fold_project_id: project.id,
    is_legacy_engram: row.is_legacy_engram,
  });
  return project;
}

/**
 * Move a MEMORY SYSTEM's Fold project to a new on-disk home WITHOUT a re-index.
 *
 * The caller (the `migrate-memory-systems` skill) has already physically moved
 * the system directory to `newSystemRoot`. This re-points the existing Fold
 * project at the new indexed content dir (`<newSystemRoot>/memory/`) via Fold's
 * metadata-only relocate, then carries the registry paths + the FULL Fold
 * binding through in one step — a plain `registerMemorySystem` would null the
 * binding, so we re-assert `fold_project_id` (and slug/url/token-var) here.
 *
 * No pause/resume of the Easy watcher is needed. Memory-system projects bind on
 * the `memory_systems` row, never `workspaces.foldProjectId`, and the
 * workspace-watcher only notifies Fold for workspace-level fold attachments
 * (and only inside the attached `foldSubdir`). So moving a memory-system
 * directory fires zero notify-changes from here. Fold quiesces its own in-flight
 * jobs and re-points its own watcher inside the relocate call.
 *
 * Throws on a real failure (not configured / no binding / missing new path /
 * Fold error) so the migration can stop on that system rather than silently
 * losing or re-embedding the index.
 */
export async function relocateFoldForMemorySystem(params: {
  slug: string;
  newSystemRoot: string;
  newWorkspacePath?: string;
  reindex?: boolean;
}): Promise<{ project: FoldProject; jobId: string | null; rootPath: string }> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");

  const { getMemorySystem, registerMemorySystem, inboxPath } = await import("../memory-systems.js");
  const row = getMemorySystem(params.slug);
  if (!row) throw new Error("memory_system_not_found");
  const projectId = row.fold_project_id ?? row.fold_project;
  if (!projectId) throw new Error("fold_not_bound");

  // The Fold-indexed content is `<system_root>/memory/` (inboxPath's parent
  // resolves the legacy shapes too). The files were already moved here, so the
  // dir must exist before Fold is told to point at it.
  const newIndexedRoot = path.dirname(inboxPath(params.newSystemRoot));
  if (!fs.existsSync(newIndexedRoot)) {
    throw new Error(`new_root_missing: ${newIndexedRoot} (move the files before relocating)`);
  }

  const res = await client.relocateProject(projectId, {
    new_root_path: toFoldPath(newIndexedRoot),
    reindex: params.reindex,
  });

  // Carry the path update + the FULL binding through so the registry row keeps
  // its fold_project_id (a bare re-register nulls it).
  registerMemorySystem({
    slug: row.slug,
    workspace_path: params.newWorkspacePath ?? row.workspace_path,
    system_root: params.newSystemRoot,
    fold_project: row.fold_project,
    fold_project_id: row.fold_project_id,
    fold_endpoint_url: row.fold_endpoint_url,
    fold_token_var: row.fold_token_var,
    is_legacy_engram: row.is_legacy_engram,
  });

  return { project: res.project, jobId: res.job_id ?? null, rootPath: res.project.root_path };
}

// ---------------------------------------------------------------------------
// Idempotent auto-attach for all `kind === 'agent'` workspaces.
// Called at plugin startup. Skips silently when Fold is not configured, when
// a workspace is already attached, or when attach fails (best effort -- never
// blocks startup). Uses `subdir: "fold"` so the indexed corpus is the
// `fold/` subdirectory the bootstrap creates.
// ---------------------------------------------------------------------------

export async function ensureFoldAttachedForAgentWorkspaces(
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void },
): Promise<{ attached: number; skipped: number; failed: number }> {
  if (!isFoldConfigured()) return { attached: 0, skipped: 0, failed: 0 };

  const db = getDb();
  const rows = db
    .prepare("SELECT id, name, foldProjectId FROM workspaces WHERE kind = 'agent' AND (foldProjectId IS NULL OR foldProjectId = '')")
    .all() as Array<{ id: string; name: string; foldProjectId: string | null }>;

  let attached = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      await foldAttach({ workspaceId: row.id, subdir: "fold" });
      attached++;
      logger?.info?.(`[fold-auto-attach] attached agent workspace ${row.name} (${row.id}) to fold/`);
    } catch (err) {
      failed++;
      logger?.warn?.(`[fold-auto-attach] failed to attach ${row.name} (${row.id}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { attached, skipped: 0, failed };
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
  db.prepare("UPDATE workspaces SET foldProjectId = NULL, foldSubdir = NULL, updatedAt = ? WHERE id = ?").run(now, workspaceId);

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

export async function foldReindex(
  workspaceId: string,
  opts?: { force?: boolean },
): Promise<FoldReindexResponse> {
  const client = getFoldClient();
  if (!client) throw new Error("fold_not_configured");

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as { foldProjectId?: string } | undefined;
  if (!row) throw new Error("workspace_not_found");
  if (!row.foldProjectId) throw new Error("fold_not_attached");

  // force re-summarises every file (full token spend); default stays incremental.
  return client.reindexProject(row.foldProjectId, { force: opts?.force });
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

  // Bounded queue wait + execution deadline on the shared per-endpoint gate:
  // this UI/agent-facing path must not park indefinitely behind a
  // context_search fan-out.
  return client.search(row.foldProjectId, params, { admitWithinMs: 8_000, timeoutMs: 10_000 });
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
