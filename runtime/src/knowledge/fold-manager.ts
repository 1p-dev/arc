/**
 * Fold integration manager for workspaces.
 *
 * Handles attaching/detaching Fold semantic indexing to named workspaces,
 * plus admin operations (stats, reindex, search).
 */

import * as fs from "node:fs";
import * as path from "path";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { isWithin } from "../canon/paths.js";
import { emitWorkspaceUpdated } from "../infra/domain-events/publishers.js";
import { foldProjectClaim } from "../memory-space-registry/index-claims.js";
import { memorySpaceIndexMadeHere, recordMemorySpaceIndexMade } from "../memory-space-registry/index-made.js";
import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import { isWorkspaceIgnoredCaptureRelativePath, isWorkspaceIgnoredDirName } from "../workspaces/watch-ignore.js";
import {
  FoldApiError,
  getFoldBaseUrl,
  getFoldClient,
  isFoldConfigured,
  type FoldHealthResponse,
  type FoldMemory,
  type FoldNotifyChangesResponse,
  type FoldProject,
  type FoldProjectStats,
  type FoldSearchResult,
} from "./fold-client.js";
import { readFoldJob, type FoldJobReading } from "./fold-job-status.js";
import { foldPathEquals } from "./fold-path-equals.js";
import { reindexFoldProject, type FoldReindexActionResult } from "./fold-runtime/reindex.js";
import { mergeWorkspaceRootExcludes } from "./fold-workspace-excludes.js";
import { memorySpaceFoldSlugCandidates } from "./memory-space-fold-slugs.js";

// Normalise a subdir param: strip leading/trailing slashes, reject "..", reject empty.
function normaliseSubdir(subdir: string | undefined): string | undefined {
  if (subdir == null) {
    return undefined;
  }
  const trimmed = subdir.replace(/^[/\\]+|[/\\]+$/g, "").trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.split(/[/\\]/).some((seg) => seg === "..")) {
    throw new Error("fold_subdir_invalid: '..' segments not allowed");
  }
  return trimmed.replace(/\\/g, "/");
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export function foldStatus(): { configured: boolean; url?: string } {
  const url = getFoldBaseUrl();
  return {
    configured: isFoldConfigured(),
    ...(url ? { url } : {}),
  };
}

export async function foldHealth(options?: { signal?: AbortSignal }): Promise<FoldHealthResponse> {
  const client = await getFoldClient();
  if (!client) {
    throw new Error("fold_not_configured");
  }
  return client.health(options);
}

// Path translation between the runtime's workspace tree and the path Fold
// sees is the canon's (runtime/src/canon/paths.ts): re-exported so the
// consumers that reach it through this module keep working.
import { toFoldPath } from "../canon/paths.js";
export { toFoldPath };

// Path containment for Fold root_paths. Fold stores POSIX roots, but on a
// prefix-less deploy `toFoldPath` returns the local path verbatim — which uses
// `\` separators on a Windows dev box. Normalising both sides to `/` before the
// containment check keeps "content inside a claimed corpus project" detection
// working cross-platform (a no-op on the Linux runtime, where paths are already
// POSIX). Returns true when `child` equals or sits under `parent`.
function foldPathContains(parent: string, child: string): boolean {
  const p = parent.replace(/\\/g, "/").replace(/\/+$/, "");
  const c = child.replace(/\\/g, "/").replace(/\/+$/, "");
  // path-comparison-allow: the byte-exact arm is kept ahead of the API so a
  // Fold container path (which does not exist on this filesystem) still
  // matches exactly as it always did; `isWithin` adds the spellings.
  return c === p || c.startsWith(p + "/") || isWithin(p, c, { realpath: false });
}

// ---------------------------------------------------------------------------
// Attach Fold to a workspace (create project + store ID)
// ---------------------------------------------------------------------------

/**
 * The `workspace.updated` action a Fold binding change carries. The workspace
 * watcher re-reads the binding on it; the search indexer skips it, since the
 * files themselves did not change.
 */
export const FOLD_BINDING_ACTION = "fold_binding";

/** The largest file a workspace project made by `foldAttach` indexes: 2 MiB. */
export const FOLD_NEW_PROJECT_MAX_FILE_BYTES = 2 * 1024 * 1024;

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
  /**
   * Queue one incremental index when this call CREATES the Fold project.
   * Fold gives a new local project no initial scan and its watcher is off,
   * so without this the files already in the folder are never indexed; only
   * later changes reach Fold through the change notifier. An attach that
   * finds its project already bound queues nothing.
   *
   * Callers pass it only where the cost is small or agreed: an agent's own
   * `fold/` corpus, a restore of a workspace that was indexed before, and the
   * Knowledge tab's "Index this workspace", whose dialog has told the
   * operator that Fold reads every file. Any other attach of a workspace
   * root leaves indexing to the operator, as before.
   */
  initialIndex?: boolean;
}): Promise<FoldProject> {
  const client = await getFoldClient();
  if (!client) {
    throw new Error("fold_not_configured");
  }

  const subdir = normaliseSubdir(params.subdir);

  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(params.workspaceId) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    throw new Error("workspace_not_found");
  }

  // Already attached?
  if (row.foldProjectId) {
    try {
      return await client.getProject(row.foldProjectId as string);
    } catch (err) {
      // Only a confirmed not-found means the project was deleted externally,
      // and only then is a new one made. Any other failure (Fold down, a
      // timeout) must not replace a live binding with a duplicate project,
      // which would also queue its first index: rethrow, as
      // attachFoldToMemorySystem does.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/\(404\)|not[_ ]?found/i.test(msg)) {
        throw err;
      }
    }
  }

  const wsName = row.name as string;
  const wsSlug = row.slug as string;
  const localPath = row.localPath as string;

  // If a subdir was requested, ensure it exists before Fold tries to scan it.
  // Fold tolerates missing dirs but yields an empty index until something appears.
  const indexedRoot = subdir ? path.join(localPath, subdir) : localPath;
  if (subdir) {
    try {
      fs.mkdirSync(indexedRoot, { recursive: true });
    } catch {
      /* best effort */
    }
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
        // A ROOT attachment indexes the workspace's prompt captures unless it
        // is told not to (#730): 150-200 KB of system prompt and tool schemas
        // per session, byte-cut and summarised through the gateway. A `fold/`
        // attachment needs nothing here -- captures are written at the root.
        // A jailed agent's own workspace also keeps its chats' folders out:
        // each chat may read only its own (`fold-workspace-excludes.ts`).
        exclude: subdir
          ? params.exclude
          : mergeWorkspaceRootExcludes(params.exclude, {
              jailedAgentWorkspace: typeof row.agentId === "string" && row.agentId !== "" && isAgentJailed(row.agentId),
            }),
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

  // Cap the new project's file size before anything is indexed. Fold takes
  // the cap only by update (its create request has no such field), and a
  // per-project value overrides the server-wide default (25 MiB unless the
  // install sets INDEXING_MAX_FILE_BYTES). Setting it here, on a project that
  // holds nothing yet, prunes nothing; a server-wide cap instead applied to
  // files already indexed on every project. Projects already bound are never
  // touched. If the cap cannot be set, the first index is not queued: it
  // would otherwise run at the server's larger default.
  let capped = true;
  try {
    await client.updateProject(project.id, { max_file_bytes: FOLD_NEW_PROJECT_MAX_FILE_BYTES });
  } catch (err) {
    capped = false;
    console.warn(
      `[fold-attach] attached ${wsName} (${params.workspaceId}) but could not cap its file size, so its first index was not queued: ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }

  // Store the Fold project ID + subdir on the workspace row
  const now = new Date().toISOString();
  db.prepare("UPDATE workspaces SET foldProjectId = ?, foldSubdir = ?, updatedAt = ? WHERE id = ?").run(
    project.id,
    subdir ?? null,
    now,
    params.workspaceId,
  );
  // The workspace watcher keeps each workspace's Fold binding in memory and
  // notifies Fold only for bound workspaces; without this event it went on
  // seeing the workspace as unbound until the next restart, so files written
  // after the attach never reached Fold.
  emitWorkspaceUpdated(params.workspaceId, { action: FOLD_BINDING_ACTION });

  if (params.initialIndex && capped) {
    // Best effort: the attach itself has succeeded and is stored. A failed
    // queue leaves the project as it was before this change (indexed on the
    // next change or rebuild), so it is reported, not thrown.
    try {
      await client.reindexProject(project.id);
    } catch (err) {
      console.warn(
        `[fold-attach] attached ${wsName} (${params.workspaceId}) but could not queue its first index: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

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
 * the project kept indexing the abandoned dir (a system re-created
 * after its agent existed gets a new home). Stale roots are
 * relocated, dead bindings are cleared and re-attached, half-bindings (slug or
 * id missing on the row) are repaired. Throws on real Fold failures (create /
 * relocate errors) — callers log; a failure leaves the memory fully usable,
 * just not yet searchable.
 */
export async function attachFoldToMemorySystem(slug: string): Promise<FoldProject | null> {
  if (!isFoldConfigured()) {
    return null;
  }
  const client = await getFoldClient();
  if (!client) {
    return null;
  }

  const { getMemorySystem, registerMemorySystem, foldIndexedRoot } = await import("./memory-systems.js");
  const row = getMemorySystem(slug);
  if (!row) {
    return null;
  }

  // Multi-endpoint guard: a binding that names a DIFFERENT Fold endpoint
  // cannot be verified (or healed) through this client — getProject would
  // report "gone" and the heal would stomp a live remote binding.
  if (row.fold_endpoint_url) {
    const configured = getFoldBaseUrl();
    const bound = row.fold_endpoint_url.trim().replace(/\/+$/, "");
    if (configured && bound && bound !== configured) {
      throw new Error(
        `fold_endpoint_mismatch: '${slug}' is bound to ${bound} but this instance talks to ${configured}; not healing across endpoints`,
      );
    }
  }

  // The Fold-indexed content is `<system_root>/memory/` (foldIndexedRoot
  // resolves the legacy shapes too). Ensure it exists so Fold doesn't scan a
  // missing dir.
  const indexedRoot = foldIndexedRoot(row.system_root);
  try {
    fs.mkdirSync(indexedRoot, { recursive: true });
  } catch {
    /* best effort */
  }

  if (row.fold_project || row.fold_project_id) {
    let project: FoldProject | null = null;
    try {
      project = (await client.getProject(row.fold_project_id || row.fold_project!)) ?? null;
    } catch (err) {
      // Only a CONFIRMED not-found means the project was deleted externally
      // (cleared + re-attached below). Any other failure — Fold down,
      // timeout, auth — must NOT wipe a live binding: with attach running on
      // every create/refresh, treating a transient error as "gone" would
      // strand the system unbound the moment Fold blips. Rethrow instead;
      // callers log it and the row stays intact.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/\(404\)|not[_ ]?found/i.test(msg)) {
        throw err;
      }
    }

    const expectedRoot = toFoldPath(indexedRoot);

    if (project && foldPathEquals(project.root_path, expectedRoot)) {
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
      // Root mismatch. Before relocating, check whether the project belongs
      // to someone ELSE: the 0.2.2 migration bound legacy engrams to the
      // agent's own workspace-corpus project, and an LLM-supplied slug can
      // name any live project. Relocating a claimed project would re-point
      // (and destroy) the other owner's index.
      const claim = foldProjectClaim({ id: project.id, slug: project.slug }, { memorySlug: slug });
      // A project the instance did not make for this Space is someone else's
      // index too: it is never re-pointed from here (section 10, "One registry").
      if (claim || !memorySpaceIndexMadeHere(row)) {
        const projectRoot = project.root_path.replace(/\/+$/, "");
        if (foldPathContains(projectRoot, expectedRoot)) {
          // Shared binding (legacy engram inside the corpus project): the
          // content IS indexed by this project. Keep sharing; repair halves.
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
        // Claimed elsewhere, or adopted rather than made here, AND our
        // content is outside it — a bad binding. Leave the project untouched;
        // clear the binding and fall through to a fresh attach.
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
      } else {
        // Unclaimed stale root of the index the instance made for this
        // Space — the system lives somewhere else now. Re-point the project at
        // the current home and reindex; carry the full binding (incl. a
        // repaired slug/id pair) back onto the row.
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
        scheduleContextSourceSync();
        return res.project;
      }
    } else {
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
  }

  // Adopt-don't-duplicate: if an existing WORKSPACE project already indexes
  // exactly this root (the 0.2.2 shared-binding shape, minus the row's
  // binding), bind to it instead of creating a twin project that would
  // re-index the whole corpus a second time.
  {
    const adopted = await adoptWorkspaceProjectForRoot(client, toFoldPath(indexedRoot));
    if (adopted) {
      registerMemorySystem({
        slug,
        workspace_path: row.workspace_path,
        system_root: row.system_root,
        fold_project: adopted.slug,
        fold_project_id: adopted.id,
        is_legacy_engram: row.is_legacy_engram,
      });
      scheduleContextSourceSync();
      return adopted;
    }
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
  const slugCandidates = memorySpaceFoldSlugCandidates(slug);
  let project: FoldProject | undefined;
  let lastCreateErr: unknown;
  for (const candidate of slugCandidates) {
    try {
      project = await client.createProject({
        slug: candidate,
        name: row.title ?? slug,
        description: row.summary?.trim() || row.purpose?.trim() || `Memory system: ${slug}`,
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
  const registered = registerMemorySystem({
    slug,
    workspace_path: row.workspace_path,
    system_root: row.system_root,
    fold_project: project.slug,
    fold_project_id: project.id,
    is_legacy_engram: row.is_legacy_engram,
  });
  // The instance made this index, so deleting the Space may delete it too
  // (section 10: an index the instance did not make is never deleted from here).
  recordMemorySpaceIndexMade(registered.memory_id, project.id);
  scheduleContextSourceSync();
  return project;
}

/** Find a live workspace-bound fold project whose root_path is EXACTLY
 *  `expectedRoot` (fold path space). Used to adopt the 0.2.2 shared-binding
 *  shape instead of creating a duplicate project over the same tree. */
async function adoptWorkspaceProjectForRoot(
  client: NonNullable<Awaited<ReturnType<typeof getFoldClient>>>,
  expectedRoot: string,
): Promise<FoldProject | null> {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT id, localPath, foldProjectId, foldSubdir FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != ''",
    )
    .all() as Array<{ id: string; localPath: string; foldProjectId: string; foldSubdir?: string | null }>;
  for (const w of rows) {
    const subdir = w.foldSubdir ? w.foldSubdir.replace(/^[/\\]+|[/\\]+$/g, "") : "";
    const wsIndexed = subdir ? path.join(w.localPath, subdir) : w.localPath;
    if (!foldPathEquals(toFoldPath(wsIndexed), expectedRoot)) {
      continue;
    }
    try {
      const project = await client.getProject(w.foldProjectId);
      if (foldPathEquals(project.root_path, expectedRoot)) {
        return project;
      }
    } catch {
      /* stale workspace binding — not adoptable */
    }
  }
  return null;
}

/** Fire-and-forget context-source sync after a binding-changing attach/heal.
 *  On established instances context_sources only syncs when the table is
 *  EMPTY, so without this a freshly created fold project stays invisible to
 *  context_search until someone runs an explicit sync. */
function scheduleContextSourceSync(): void {
  void import("../context-sources/service.js")
    .then((m) => m.syncSources())
    .catch(() => {
      /* best effort — the next explicit sync picks it up */
    });
}

/** Count regular files under `root`, skipping ignored workspace directories
 *  and legacy prompt captures (mirrors what the watcher/indexers consider
 *  content). Stops at `cap` — callers only need "has files" / "more files
 *  than memories" signals. */
export function countFilesUnder(root: string, cap = 500): number {
  let count = 0;
  const stack: string[] = [root];
  while (stack.length > 0 && count < cap) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) {
        continue;
      }
      const child = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (isWorkspaceIgnoredDirName(e.name)) {
          continue;
        }
        stack.push(child);
      } else if (e.isFile()) {
        if (isWorkspaceIgnoredCaptureRelativePath(path.relative(root, child))) {
          continue;
        }
        if (++count >= cap) {
          break;
        }
      }
    }
  }
  return count;
}

export interface MemorySystemIndexOutcome {
  status:
    | "unbound"
    | "empty_source"
    | "indexed"
    | "reindex_queued"
    | "verified"
    /** Fold has the work and is holding it: paused for a provider outage it
     *  resumes from by itself, or queued behind other jobs. Not a failure and
     *  never a reason to queue anything again (#681, fold#41). */
    | "waiting"
    /** Fold reports the job this call queued as still running when the poll
     *  ends: work in progress, not a verdict on the index. Carries `job`. */
    | "indexing"
    | "verify_failed"
    | "error";
  /** Fold's own memory count for the project at the last observation (null
   *  when unreadable). */
  memory_count: number | null;
  /** Files found under the system's indexed root (capped scan). */
  source_files: number;
  job_id?: string | null;
  /** How Fold reads the job this call queued, when it could be read. */
  job?: FoldJobReading | null;
  error?: string;
}

/**
 * Fold's own memory count for a project.
 *
 * `GET /projects/<id>` is where Fold reports it, and it is the number the
 * Memories UI and `memory_system_get` already show. The `/stats` route answers
 * a different total for the same project on some servers (155 against 130 on a
 * live tenant, #676), so reading the two in different places gave one index two
 * verdicts. One reader, one number. `/stats` stays as the fallback for servers
 * whose project record carries no count.
 */
async function readFoldMemoryCount(
  client: { getProject: (ref: string) => Promise<FoldProject>; getProjectStats: (ref: string) => Promise<unknown> },
  projectRef: string,
): Promise<number | null> {
  try {
    const project = await client.getProject(projectRef);
    if (typeof project?.memory_count === "number") {
      return project.memory_count;
    }
  } catch {
    // Fall through: an older server, or a transient project read. The stats
    // route below still yields a verdict, and a failure there is reported.
  }
  const stats = (await client.getProjectStats(projectRef)) as { total_memories?: unknown } | undefined;
  return typeof stats?.total_memories === "number" ? stats.total_memories : null;
}

/**
 * Make sure a memory system's fold project actually has an index, and say so.
 *
 * Local fold projects get NO initial scan at creation and (on k8s tenants)
 * fold's own file watcher is off, so a project can sit at 0 memories forever
 * while source files exist — the shipped attach never checked. This reads
 * Fold's memory count for the project, queues an INCREMENTAL reindex when
 * nothing at all is indexed and, when `poll` is set, waits bounded for the
 * count to move so callers can surface a real verdict instead of silence.
 *
 * It does NOT compare the memory count with the file count. It used to, and
 * that comparison cannot be a health test: chunking makes one file yield any
 * number of memories, and Fold deliberately skips files it will not index
 * (`files_skipped`, e.g. tiny_file). On the tenant in #676 a healthy index of
 * 155 memories over 131 files was read as a failure and the attach told the
 * operator "Search will find nothing until this is resolved" while search was
 * answering. The only sound signal here is "nothing is indexed at all"; a
 * partial index is a question for `files_skipped` (surfaced by
 * `getMemorySystemFoldStatus`) and an explicit rebuild, not for a silent
 * inequality.
 *
 * Never throws — failures come back as `status: "error"` so create/attach
 * flows stay usable when fold is down.
 */
export async function ensureMemorySystemIndexed(
  slug: string,
  opts?: { poll?: boolean; timeoutMs?: number; pollIntervalMs?: number },
): Promise<MemorySystemIndexOutcome> {
  const client = await getFoldClient();
  if (!client || !isFoldConfigured()) {
    return { status: "unbound", memory_count: null, source_files: 0 };
  }

  const { getMemorySystem, foldIndexedRoot } = await import("./memory-systems.js");
  const row = getMemorySystem(slug);
  const projectRef = row?.fold_project_id || row?.fold_project;
  if (!row || !projectRef) {
    return { status: "unbound", memory_count: null, source_files: 0 };
  }

  const indexedRoot = foldIndexedRoot(row.system_root);
  const source_files = countFilesUnder(indexedRoot);

  try {
    let memoryCount = await readFoldMemoryCount(client, projectRef);
    // Anything indexed is an index. The reindex below fires on "nothing at
    // all", which is the state this function exists for and the only one in
    // which a caller may honestly say search will find nothing.
    if (memoryCount !== null && memoryCount > 0) {
      return { status: "indexed", memory_count: memoryCount, source_files };
    }
    if (source_files === 0) {
      return { status: "empty_source", memory_count: memoryCount, source_files };
    }

    const re = await client.reindexProject(projectRef);
    if (!opts?.poll) {
      return { status: "reindex_queued", memory_count: memoryCount, source_files, job_id: re.job_id ?? null };
    }

    const startedAt = memoryCount ?? 0;
    const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
    const interval = opts.pollIntervalMs ?? 2_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, interval));
      try {
        memoryCount = await readFoldMemoryCount(client, projectRef);
      } catch {
        continue;
      }
      if (memoryCount !== null && memoryCount > startedAt) {
        return { status: "verified", memory_count: memoryCount, source_files, job_id: re.job_id ?? null };
      }
    }
    // The count did not move inside the poll. Before calling that a failure,
    // ask Fold what became of the job it was given: a PAUSED job is Fold
    // holding the work for a provider outage and resuming from its own
    // checkpoint when the provider recovers (fold#41, fold's issue #39), which
    // is waiting, not failure, and emphatically not a reason to queue anything
    // else (#681). A completed pass with failed_items is a real problem, and
    // saying how many files failed is more use than the memory count alone.
    let job: FoldJobReading | null = null;
    if (re.job_id) {
      try {
        const info = await client.getJob(re.job_id);
        job = info ? readFoldJob(info) : null;
      } catch {
        /* the job read is colour on a verdict we already have */
      }
    }
    if (job?.waiting) {
      return {
        status: "waiting",
        memory_count: memoryCount,
        source_files,
        job_id: re.job_id ?? null,
        job,
      };
    }
    // A job Fold reports as running is work in progress, not a verdict: the
    // count has not moved because the pass has not finished. The 0.3.230
    // shakedown read `verify_failed` at create for a job that was `running`
    // and had the space indexed 35 s later. Say "indexing", with the job, and
    // leave `verify_failed` for a pass that ended (completed, failed,
    // cancelled) with nothing indexed, or a job that cannot be read at all.
    if (job?.phase === "running") {
      return {
        status: "indexing",
        memory_count: memoryCount,
        source_files,
        job_id: re.job_id ?? null,
        job,
      };
    }
    const failedFiles =
      job && job.failedItems > 0 ? ` Fold's last pass left ${job.failedItems} file(s) unindexed.` : "";
    return {
      status: "verify_failed",
      memory_count: memoryCount,
      source_files,
      job_id: re.job_id ?? null,
      job,
      // What was checked, in the message, so nobody has to infer it: Fold's own
      // memory count for this project, and nothing about the file count.
      error: `fold project '${projectRef}' still reports ${memoryCount ?? 0} memories after an incremental reindex was queued — checked Fold's memory count for the project (${source_files} source file(s) sit under the indexed root, which is context, not the test). Indexing may still be running (fold job ${re.job_id ?? "?"}), or the project root does not match the files.${failedFiles}`,
    };
  } catch (err) {
    return {
      status: "error",
      memory_count: null,
      source_files,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export type MemorySystemFoldHealth =
  | "live" // project exists and indexes the system's current root
  | "half_binding" // project healthy but the row is missing its slug or id half
  | "stale_root" // project exists but indexes a different (old) root
  | "dead_binding" // row names a project fold no longer has
  | "unbound" // no fold binding on the row
  | "endpoint_mismatch" // bound to a different fold endpoint than this instance talks to
  | "unknown"; // fold not configured / not reachable for a verdict

export interface MemorySystemFoldStatus {
  slug: string;
  configured: boolean;
  health: MemorySystemFoldHealth;
  fold_project: string | null;
  fold_project_id: string | null;
  /** The 0.2.2 shared shape: the binding is the agent's own workspace-corpus
   *  project and the system's content lives inside it. Live, by design. */
  shared_with_workspace: boolean;
  /** Live project facts (null when the project can't be fetched). */
  project_slug: string | null;
  root_path: string | null;
  memory_count: number | null;
  /** What the project root SHOULD be for this system (fold path space). */
  expected_root: string;
  /** Files under the system's indexed root (capped scan). */
  source_files: number;
  /** Registry-side timestamp — fold's own created_at/updated_at are stamped
   *  at response-build time upstream (known fold bug); never surface those. */
  last_indexed: string | null;
  /** Files fold saw under this root but deliberately did not index, with
   *  per-reason counts (e.g. tiny_file). Fold >= 0.5.50; null when the server
   *  predates it or stats could not be fetched. */
  files_skipped: number | null;
  skipped_by_reason: Record<string, number> | null;
  error?: string;
}

/**
 * Per-memory-system fold binding health for the Memories UI (fix A4/RC-E):
 * the raw registry row can't distinguish live / stale / dead / half-bound,
 * so the detail page used to render a slug pill for a corpse. Read-only —
 * repair is `memory_systems.attach_fold` (verify-and-heal + index verify).
 */
export async function getMemorySystemFoldStatus(slug: string): Promise<MemorySystemFoldStatus | null> {
  const { getMemorySystem, foldIndexedRoot } = await import("./memory-systems.js");
  const row = getMemorySystem(slug);
  if (!row) {
    return null;
  }

  const indexedRoot = foldIndexedRoot(row.system_root);
  const status: MemorySystemFoldStatus = {
    slug,
    configured: isFoldConfigured(),
    health: "unknown",
    fold_project: row.fold_project,
    fold_project_id: row.fold_project_id,
    shared_with_workspace: false,
    project_slug: null,
    root_path: null,
    memory_count: null,
    expected_root: toFoldPath(indexedRoot),
    source_files: countFilesUnder(indexedRoot),
    last_indexed: row.last_indexed,
    files_skipped: null,
    skipped_by_reason: null,
  };

  if (!row.fold_project && !row.fold_project_id) {
    status.health = "unbound";
    return status;
  }
  if (!status.configured) {
    return status;
  } // bound but no client to verify with

  if (row.fold_endpoint_url) {
    const configured = getFoldBaseUrl();
    const bound = row.fold_endpoint_url.trim().replace(/\/+$/, "");
    if (configured && bound && bound !== configured) {
      status.health = "endpoint_mismatch";
      status.error = `bound to ${bound}, this instance talks to ${configured}`;
      return status;
    }
  }

  const client = await getFoldClient();
  if (!client) {
    return status;
  }

  let project: FoldProject | null = null;
  try {
    project = await client.getProject(row.fold_project_id || row.fold_project!);
  } catch (err) {
    status.health = "dead_binding";
    status.error = err instanceof Error ? err.message : String(err);
    return status;
  }

  status.project_slug = project.slug;
  status.root_path = project.root_path;
  status.memory_count = project.memory_count ?? null;
  try {
    const stats = await client.getProjectStats(project.id);
    if (typeof stats.files_skipped === "number") {
      status.files_skipped = stats.files_skipped;
    }
    if (stats.skipped_by_reason) {
      status.skipped_by_reason = stats.skipped_by_reason;
    }
  } catch {
    // Older fold or a transient stats failure: the binding verdict stands and
    // the skipped counts simply stay null.
  }

  const projectRoot = project.root_path.replace(/\/+$/, "");
  const expected = status.expected_root.replace(/\/+$/, "");
  const halfBound = !row.fold_project || !row.fold_project_id;

  if (projectRoot === expected) {
    status.health = halfBound ? "half_binding" : "live";
    return status;
  }
  if (
    foldPathContains(projectRoot, expected) &&
    foldProjectClaim({ id: project.id, slug: project.slug }, { memorySlug: slug })
  ) {
    // Content sits inside a claimed (workspace-corpus) project — the shared
    // legacy shape. Indexed, searchable, healthy.
    status.shared_with_workspace = true;
    status.health = halfBound ? "half_binding" : "live";
    return status;
  }
  status.health = "stale_root";
  return status;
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
 * No pause/resume of the Player One watcher is needed. Memory-system projects bind on
 * the `memory_systems` row, never `workspaces.foldProjectId`, and the
 * workspace-watcher only notifies Fold for workspace-level fold attachments
 * (and only inside the attached `foldSubdir`). So moving a memory-system
 * directory fires zero notify-changes from here. Fold quiesces its own in-flight
 * jobs and re-points its own watcher inside the relocate call.
 *
 * Throws on a real failure (not configured / no binding / missing new path /
 * Fold error) so the migration can stop on that system rather than silently
 * losing or re-embedding the index. Refuses, before Fold is asked anything, a
 * project something else here holds or that the instance did not make for
 * this Space (`fold_relocate_claimed`, `fold_relocate_not_made_here`): the
 * attach's heal follows the same rule.
 */
export async function relocateFoldForMemorySystem(params: {
  slug: string;
  newSystemRoot: string;
  newWorkspacePath?: string;
  reindex?: boolean;
}): Promise<{ project: FoldProject; jobId: string | null; rootPath: string }> {
  const client = await getFoldClient();
  if (!client) {
    throw new Error("fold_not_configured");
  }

  const { getMemorySystem, registerMemorySystem, foldIndexedRoot } = await import("./memory-systems.js");
  const row = getMemorySystem(params.slug);
  if (!row) {
    throw new Error("memory_system_not_found");
  }
  const projectId = row.fold_project_id ?? row.fold_project;
  if (!projectId) {
    throw new Error("fold_not_bound");
  }
  // The rule the attach's heal follows (section 10, "One registry"): only an
  // index the instance made for this Space is ever re-pointed from here, and
  // never one something else here holds. Re-pointing either would move
  // someone else's index onto this Space's files.
  const relocateRefusal = relocateRefusalFor(row, projectId, {
    systemRoot: params.newSystemRoot,
    workspacePath: params.newWorkspacePath ?? row.workspace_path,
  });
  if (relocateRefusal) {
    throw new Error(relocateRefusal);
  }

  // The Fold-indexed content is `<system_root>/memory/` (foldIndexedRoot
  // resolves the legacy shapes too). The files were already moved here, so the
  // dir must exist before Fold is told to point at it.
  const newIndexedRoot = foldIndexedRoot(params.newSystemRoot);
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

/**
 * Why a Space's project may not be re-pointed from here, as a coded line the
 * tool reads (`fold_relocate_claimed:` or `fold_relocate_not_made_here:`), or
 * null when it may. The next step keeps the project as it is and gives the
 * Space an index of its own at its new root.
 */
function relocateRefusalFor(
  row: { slug: string; memory_id?: string; fold_project: string | null; fold_project_id: string | null },
  projectId: string,
  moved: { systemRoot: string; workspacePath: string },
): string | null {
  const step = `Leave that project as it is: register the Space at its new root with memory_system_register slug=${row.slug} workspace_path=${moved.workspacePath} system_root=${moved.systemRoot}, then call memory_system_attach_fold slug=${row.slug}, which gives it an index of its own there.`;
  const claim = foldProjectClaim({ id: row.fold_project_id, slug: row.fold_project }, { memorySlug: row.slug });
  if (claim) {
    return `fold_relocate_claimed: the Fold project "${projectId}" is shared with ${claim}, so it was not re-pointed and nothing changed. ${step}`;
  }
  if (!memorySpaceIndexMadeHere(row)) {
    return `fold_relocate_not_made_here: the Fold project "${projectId}" was not made by this instance for "${row.slug}", so it was not re-pointed and nothing changed. ${step}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Idempotent auto-attach for `kind === 'agent'` workspaces. Startup checks all
// agents; targeted repairs may pass agent IDs. Skips silently when Fold is not
// configured or a workspace is already attached, and treats attach failures as
// best effort. Uses `subdir: "fold"`, the corpus created by bootstrap.
// ---------------------------------------------------------------------------

export async function ensureFoldAttachedForAgentWorkspaces(
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void },
  options: { agentIds?: Iterable<string> } = {},
): Promise<{ attached: number; skipped: number; failed: number }> {
  if (!isFoldConfigured()) {
    return { attached: 0, skipped: 0, failed: 0 };
  }

  const db = getDb();
  const rows = db
    .prepare(
      "SELECT id, name, agentId, foldProjectId FROM workspaces WHERE kind = 'agent' AND (foldProjectId IS NULL OR foldProjectId = '')",
    )
    .all() as Array<{
    id: string;
    name: string;
    agentId: string | null;
    foldProjectId: string | null;
  }>;
  const allowedAgentIds = options.agentIds ? new Set(options.agentIds) : null;
  const eligibleRows = allowedAgentIds
    ? rows.filter((row) => row.agentId !== null && allowedAgentIds.has(row.agentId))
    : rows;

  let attached = 0;
  let failed = 0;
  for (const row of eligibleRows) {
    try {
      await foldAttach({ workspaceId: row.id, subdir: "fold", initialIndex: true });
      attached++;
      logger?.info?.(`[fold-auto-attach] attached agent workspace ${row.name} (${row.id}) to fold/`);
    } catch (err) {
      failed++;
      logger?.warn?.(
        `[fold-auto-attach] failed to attach ${row.name} (${row.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { attached, skipped: rows.length - eligibleRows.length, failed };
}

// ---------------------------------------------------------------------------
// Detach Fold from a workspace (delete project + clear ID)
// ---------------------------------------------------------------------------

export type FoldWorkspaceDetach = {
  detached: true;
  /** Whether Fold actually removed the project. The binding is cleared either
   *  way -- a workspace deletion must not hang on Fold being up -- so this is
   *  the only thing that says whether a project was left behind, and agent
   *  teardown's `fold_detach` step reports it. */
  projectDeleted: boolean;
  /** Why Fold did not remove it, in words, when it did not. */
  reason?: string;
};

/** A workspace's Fold project, and the folder that project indexes when it is the workspace's own. */
export type WorkspaceFoldBinding = {
  workspaceId: string;
  foldProjectId: string;
  localPath: string;
  foldSubdir: string | null;
};

/** What became of the Fold project a workspace was bound to. */
export type WorkspaceFoldProjectRemoval =
  | { outcome: "deleted" }
  /** Fold no longer had it. */
  | { outcome: "gone"; reason: string }
  /** Something else here holds it, so it stays. */
  | { outcome: "shared"; reason: string }
  /** It indexes a folder other than the workspace's, so it stays. */
  | { outcome: "otherFolder"; reason: string }
  /** Fold could not be asked, or did not delete it. */
  | { outcome: "failed"; reason: string };

/**
 * Delete the Fold project a workspace was bound to, when that project indexes
 * the workspace's own folder and nothing else here holds it. Never throws. It
 * takes the binding rather than reading the workspace's row, so a caller that
 * deletes the row can do that first.
 */
export async function deleteWorkspaceFoldProject(params: WorkspaceFoldBinding): Promise<WorkspaceFoldProjectRemoval> {
  try {
    const client = await getFoldClient();
    if (!client) {
      return { outcome: "failed", reason: "fold_not_configured" };
    }
    // A project something else here holds (a Space that adopted it, a Fold
    // source somebody added or a project searches, a connected memory) is
    // never deleted with the workspace: only the binding goes.
    const claim = foldProjectClaim(
      { id: params.foldProjectId, slug: params.foldProjectId },
      { workspaceId: params.workspaceId },
    );
    if (claim) {
      return { outcome: "shared", reason: `kept: shared with ${claim}` };
    }
    // The binding is only an id. The project's root says whose index it is: the
    // one `foldAttach` made for this workspace has this workspace's folder.
    const project = await client.getProject(params.foldProjectId);
    // A Memory Space with only its slug recorded (`fold_project`, no `fold_project_id`),
    // or a claim stored under Fold's canonical id, is matched once Fold answers both.
    const resolvedId = project.id || params.foldProjectId;
    const resolvedSlug = project.slug || null;
    const resolvedClaim = foldProjectClaim({ id: resolvedId, slug: resolvedSlug }, { workspaceId: params.workspaceId });
    if (resolvedClaim) {
      return { outcome: "shared", reason: `kept: shared with ${resolvedClaim}` };
    }
    const indexedRoot = params.foldSubdir ? path.join(params.localPath, params.foldSubdir) : params.localPath;
    if (!params.localPath || !foldPathEquals(toFoldPath(indexedRoot), project.root_path)) {
      return { outcome: "otherFolder", reason: "it indexes a folder other than this workspace's" };
    }
    // The same path the Memory Space delete takes, so the catalogue row that
    // pointed at this project goes with it.
    await deleteFoldProjectAndSourceRow(client, { fold_project: resolvedSlug, fold_project_id: resolvedId });
    return { outcome: "deleted" };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { outcome: err instanceof FoldApiError && err.status === 404 ? "gone" : "failed", reason };
  }
}

export async function foldDetach(workspaceId: string): Promise<FoldWorkspaceDetach> {
  const client = await getFoldClient();
  if (!client) {
    throw new Error("fold_not_configured");
  }

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId, foldSubdir, localPath FROM workspaces WHERE id = ?").get(workspaceId) as
    | { foldProjectId?: string; foldSubdir: string | null; localPath: string }
    | undefined;
  if (!row) {
    throw new Error("workspace_not_found");
  }
  if (!row.foldProjectId) {
    throw new Error("fold_not_attached");
  }

  // Whatever became of the project, the binding is cleared here.
  const removal = await deleteWorkspaceFoldProject({
    workspaceId,
    foldProjectId: row.foldProjectId,
    localPath: row.localPath,
    foldSubdir: row.foldSubdir,
  });

  const now = new Date().toISOString();
  db.prepare("UPDATE workspaces SET foldProjectId = NULL, foldSubdir = NULL, updatedAt = ? WHERE id = ?").run(
    now,
    workspaceId,
  );
  emitWorkspaceUpdated(workspaceId, { action: FOLD_BINDING_ACTION });

  return removal.outcome === "deleted"
    ? { detached: true, projectDeleted: true }
    : { detached: true, projectDeleted: false, reason: removal.reason };
}

// ---------------------------------------------------------------------------
// Delete the Fold project a Memory Space is bound to
// ---------------------------------------------------------------------------

export type MemorySystemFoldProjectDeletion =
  | { deleted: true; project: string }
  | { deleted: false; reason: string; project: string | null };

/** A Fold project as its owner records it: the immutable id, and the slug.
 *  Both, because the catalogue resolves either. */
type FoldProjectRef = {
  fold_project: string | null;
  fold_project_id: string | null;
};

type MemorySystemFoldBinding = FoldProjectRef & {
  slug: string;
  /** The space's registry id; read by its slug when absent. */
  memory_id?: string;
};

/**
 * The three states in which deleting this row's Fold project would remove
 * nothing, checked before any Fold call is made. One owner, because two
 * callers depend on the same answer: the deleter below, and the preflight the
 * operator-facing deletes ask before they put the question. A question about a
 * project that would be kept anyway is a question with a false premise.
 */
async function foldProjectDeletionBlocker(
  row: MemorySystemFoldBinding,
): Promise<{ reason: string; project: string | null } | null> {
  const project = row.fold_project_id || row.fold_project || null;
  if (!project) {
    return { reason: "not_bound", project: null };
  }
  if (!isFoldConfigured()) {
    return { reason: "fold_not_configured", project };
  }
  const client = await getFoldClient();
  if (!client) {
    return { reason: "fold_not_configured", project };
  }
  // Anything else here that holds the project: a Workspace, another Space, a
  // Fold source somebody added or a project searches, a connected memory.
  const claim = foldProjectClaim({ id: row.fold_project_id, slug: row.fold_project }, { memorySlug: row.slug });
  if (claim) {
    return { reason: `shared with ${claim}`, project };
  }
  // Only an index this instance made is ever deleted from here; one a Space was
  // bound to (`memory_systems.set_fold_project`, an adopted workspace project)
  // is someone else's (section 10, "One registry").
  if (!memorySpaceIndexMadeHere(row)) {
    return { reason: "not made by this instance", project };
  }
  return null;
}

/**
 * Delete the Fold project a Memory Space's row is bound to, for a caller that
 * is about to drop the row itself (agent teardown). A binding another row or
 * a workspace still claims is someone else's index and is left alone.
 * Best-effort like `foldDetach`: a project Fold no longer has, Fold being
 * down, or Fold not configured all come back as `deleted: false` with the
 * reason, never as a throw -- the row's own deletion must not hang on it.
 * Without this every agent deletion left the Space's project behind on the
 * Fold server (eight of them on mai from one day's readings, 2026-09-04): the
 * heal sweep only reports an unclaimed orphan, and a later re-attach at the
 * same root creates a twin rather than adopting it.
 */
/**
 * The catalogue row that pointed at the project goes with the project.
 *
 * `fold_sources` rows are discovered from the endpoint's own project list, and
 * a Memory Space's row is held back from the availability sweep only while the
 * Space exists: the protection is computed from the live `memory_systems` rows
 * (`getContextSourceResourceSourceIds`), so it lapses the moment the caller
 * drops the row. Deleting the project and leaving the row behind therefore
 * manufactured a stale source -- the next sweep marks it `missing` and the
 * operator is shown an orphan the platform itself made (seven of them on
 * tenant-1a2b3c4e, 2026-09-04, one created by that run's own probe delete). A
 * workspace corpus row is the same shape with a different keeper -- the live
 * `workspaces` row carrying the project id -- and lapses the same way when
 * agent teardown drops it.
 *
 * Removed through `deleteSource`, the writer
 * `context_connections action=remove_stale` uses, so the project links go with
 * it on the same cascade. Best effort, like the delete around it: the project
 * is already gone, and a row that cannot be removed is still marked and
 * reported by the sweep.
 */
async function removeContextSourceForDeletedProject(ref: FoldProjectRef): Promise<void> {
  try {
    const { deleteSource, resolveMemorySystemFoldSourceId } = await import("../context-sources/service.js");
    // The resolver is named for its first caller but reads a project
    // reference, not a Space: the immutable id first, then the `fold:<slug>`
    // row. A workspace corpus binding carries only the id, and that is the
    // half the catalogue matches on anyway.
    const sourceId = resolveMemorySystemFoldSourceId(ref);
    if (sourceId) {
      deleteSource(sourceId);
    }
  } catch {
    /* the availability sweep still marks and reports the row */
  }
}

/**
 * Delete a Fold project on purpose, and take its catalogue row with it.
 *
 * The ONE path for both deletes -- the Memory Space's project below and the
 * workspace corpus project in `foldDetach` -- because leaving the row behind
 * is the same defect either way, and it was fixed on one path only (F11,
 * 311f13c89) while agent teardown went on manufacturing stale sources through
 * the other. Throws exactly what Fold threw: the row goes only when the
 * project actually went, and a caller that keeps the project keeps a row that
 * still describes something real.
 */
async function deleteFoldProjectAndSourceRow(
  client: NonNullable<Awaited<ReturnType<typeof getFoldClient>>>,
  ref: FoldProjectRef,
): Promise<void> {
  await client.deleteProject((ref.fold_project_id || ref.fold_project) as string);
  await removeContextSourceForDeletedProject(ref);
  scheduleContextSourceSync();
}

export async function deleteFoldProjectForMemorySystem(
  row: MemorySystemFoldBinding,
): Promise<MemorySystemFoldProjectDeletion> {
  const blocked = await foldProjectDeletionBlocker(row);
  if (blocked) {
    return { deleted: false, reason: blocked.reason, project: blocked.project };
  }
  const project = (row.fold_project_id || row.fold_project) as string;
  const client = (await getFoldClient()) as NonNullable<Awaited<ReturnType<typeof getFoldClient>>>;
  try {
    await deleteFoldProjectAndSourceRow(client, row);
    return { deleted: true, project };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/\(404\)|not[_ ]?found/i.test(msg)) {
      return { deleted: false, reason: "already gone from Fold", project };
    }
    return { deleted: false, reason: msg, project };
  }
}

export type PendingMemorySystemFoldProject = {
  /** What to name to the operator: the project's slug when Fold gives one. */
  project: string;
  project_id: string | null;
  /** Memories indexed in it, or null when Fold did not answer. */
  memory_count: number | null;
};

/**
 * The Fold project that deleting this Space WOULD remove, for a caller that is
 * about to ask the operator whether it should. `null` means there is nothing
 * to ask about, and the four ways that happens are all the same answer: the
 * Space is unbound, Fold is not configured here, the project is another row's
 * or a workspace's index and would be kept, or Fold no longer has it.
 *
 * The count is best effort: one `getProject`, and a Fold that will not answer
 * costs the count, not the question -- the binding on the row is the fact that
 * makes the question worth asking, and asking without a size beats deleting an
 * index the operator was never told about (operator ruling, 2026-09-04).
 */
export async function pendingFoldProjectForMemorySystem(
  row: MemorySystemFoldBinding,
): Promise<PendingMemorySystemFoldProject | null> {
  if (await foldProjectDeletionBlocker(row)) {
    return null;
  }
  const project = (row.fold_project_id || row.fold_project) as string;
  const named = row.fold_project || project;
  const client = (await getFoldClient()) as NonNullable<Awaited<ReturnType<typeof getFoldClient>>>;
  try {
    const found = await client.getProject(project);
    return {
      project: found.slug || named,
      project_id: found.id || row.fold_project_id || null,
      memory_count: typeof found.memory_count === "number" ? found.memory_count : null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/\(404\)|not[_ ]?found/i.test(msg)) {
      return null;
    }
    return { project: named, project_id: row.fold_project_id || null, memory_count: null };
  }
}

// ---------------------------------------------------------------------------
// Get Fold project for a workspace
// ---------------------------------------------------------------------------

export async function foldGetProject(workspaceId: string): Promise<FoldProject | null> {
  const client = await getFoldClient();
  if (!client) {
    throw new Error("fold_not_configured");
  }

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as
    | { foldProjectId?: string }
    | undefined;
  if (!row) {
    throw new Error("workspace_not_found");
  }
  if (!row.foldProjectId) {
    return null;
  }

  try {
    return await client.getProject(row.foldProjectId);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

/** The Fold project a workspace is attached to. Throws `workspace_not_found` or
 *  `fold_not_attached`, the same named errors the stats read has always thrown,
 *  so both entry points fail identically. */
export function foldWorkspaceProjectId(workspaceId: string): string {
  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as
    | { foldProjectId?: string }
    | undefined;
  if (!row) {
    throw new Error("workspace_not_found");
  }
  if (!row.foldProjectId) {
    throw new Error("fold_not_attached");
  }
  return row.foldProjectId;
}

export async function foldGetStats(workspaceId: string): Promise<FoldProjectStats> {
  const client = await getFoldClient();
  if (!client) {
    throw new Error("fold_not_configured");
  }
  return client.getProjectStats(foldWorkspaceProjectId(workspaceId));
}

// ---------------------------------------------------------------------------
// Reindex
// ---------------------------------------------------------------------------

export async function foldReindex(
  workspaceId: string,
  opts?: { force?: boolean; confirmFullReindex?: boolean },
): Promise<FoldReindexActionResult> {
  const client = await getFoldClient();
  if (!client) {
    throw new Error("fold_not_configured");
  }

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as
    | { foldProjectId?: string }
    | undefined;
  if (!row) {
    throw new Error("workspace_not_found");
  }
  if (!row.foldProjectId) {
    throw new Error("fold_not_attached");
  }

  return reindexFoldProject(client, row.foldProjectId, {
    force: opts?.force === true,
    confirmFullReindex: opts?.confirmFullReindex === true,
  });
}

// ---------------------------------------------------------------------------
// Notify Changes
// ---------------------------------------------------------------------------

export async function foldNotifyChanges(
  workspaceId: string,
  params: { changed?: string[]; removed?: string[] },
): Promise<FoldNotifyChangesResponse | null> {
  const client = await getFoldClient();
  if (!client) {
    return null;
  }

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as
    | { foldProjectId?: string }
    | undefined;
  if (!row?.foldProjectId) {
    return null;
  }

  return client.notifyChanges(row.foldProjectId, params);
}

/**
 * Memory-system twin of foldNotifyChanges: resolves the project from the
 * `memory_systems` row (UUID first, slug fallback) instead of
 * `workspaces.foldProjectId`. Paths must be relative to the system's indexed
 * root (`<system_root>/memory/`). Returns null when the system is unbound or
 * Fold is not configured — callers treat that as "nothing to notify".
 */
export async function foldNotifyChangesForMemorySystem(
  slug: string,
  params: { changed?: string[]; removed?: string[] },
): Promise<FoldNotifyChangesResponse | null> {
  const client = await getFoldClient();
  if (!client) {
    return null;
  }

  const { getMemorySystem } = await import("./memory-systems.js");
  const row = getMemorySystem(slug);
  const projectRef = row?.fold_project_id || row?.fold_project;
  if (!projectRef) {
    return null;
  }

  return client.notifyChanges(projectRef, params);
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export async function foldSearch(
  workspaceId: string,
  params: { query: string; limit?: number; min_score?: number; source?: "agent" | "file" | "git" },
): Promise<{ query: string; results: FoldSearchResult[] }> {
  const client = await getFoldClient();
  if (!client) {
    throw new Error("fold_not_configured");
  }

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as
    | { foldProjectId?: string }
    | undefined;
  if (!row) {
    throw new Error("workspace_not_found");
  }
  if (!row.foldProjectId) {
    throw new Error("fold_not_attached");
  }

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
  const client = await getFoldClient();
  if (!client) {
    throw new Error("fold_not_configured");
  }

  const db = getDb();
  const row = db.prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get(workspaceId) as
    | { foldProjectId?: string }
    | undefined;
  if (!row) {
    throw new Error("workspace_not_found");
  }
  if (!row.foldProjectId) {
    throw new Error("fold_not_attached");
  }

  return client.listMemories(row.foldProjectId, params);
}

// ---------------------------------------------------------------------------
// List all Fold projects (admin)
// ---------------------------------------------------------------------------

export async function foldListProjects(): Promise<{ projects: FoldProject[]; total: number }> {
  const client = await getFoldClient();
  if (!client) {
    throw new Error("fold_not_configured");
  }
  return client.listProjects();
}
