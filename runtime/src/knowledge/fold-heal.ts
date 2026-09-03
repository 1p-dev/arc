/**
 * Boot-time healing for memory-system Fold bindings (the RC-D roll-to-fix).
 *
 * Two sweeps with DIFFERENT gates — do not collapse them:
 *
 * 1. `runFoldBindingHealSweep` — CATEGORY 2, once per instance EVER, gated by
 *    a persisted heal-version marker (`<mainWorkspace>/.openclaw/heal-db.json`,
 *    the update-gate `update-db.json` pattern). Walks every memory-system row
 *    through the verify-and-heal attach (stale roots relocated, dead projects
 *    replaced, half-bindings repaired, shared 0.2.2 bindings adopted) and
 *    sweeps orphan fold projects. This fixes DURABLE corruption sitting on
 *    the PVC — heal once, stays healed; bump `FOLD_HEAL_VERSION` to ship a
 *    fresh one-time pass to every instance on the next image roll.
 *
 * 2. `runFoldEmptyIndexProbe` — CATEGORY 1, every boot, globalThis-gated by
 *    the caller, fast no-op when healthy. A stats probe per fold-bound
 *    project (memory systems AND workspace corpora): an empty (or clearly
 *    behind) index with source files present gets one INCREMENTAL reindex.
 *    This is the guard against missed notifications, not the mechanism.
 *
 * The marker is only written after a sweep that could actually talk to Fold —
 * a boot where Fold is down or unconfigured leaves the marker absent so the
 * next boot retries.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getOrchestrationDb as getDb } from "../easy-db/orchestration-store.js";
import { FoldApiError, isFoldConfigured, getFoldClient } from "./fold-client.js";
import { foldPathEquals } from "./fold-manager.js";

type Log = { info?: (msg: string) => void; warn?: (msg: string) => void };

/** Bump to ship a new one-time heal pass to every instance on the next roll.
 *  v2: re-run after the listProjects pagination fix — v1's orphan sweep only
 *  saw fold's first page (20 of 39 on ai.host.example.com) and missed duplicate
 *  projects beyond it (old `main-mem`/`general-mem` twins).
 *  v3: workspace-corpus dead-binding heal (stale `workspaces.foldProjectId`
 *  rows 404 on every boot probe and fool the auto-attach into thinking the
 *  corpus is attached — mai carried five), and a re-verify pass for
 *  memory-system bindings that died after v2 (`coordinator-engram`). */
export const FOLD_HEAL_VERSION = 3;

const HEAL_DB_FILENAME = "heal-db.json";

export interface HealDb {
  foldMemoryHealVersion: number;
  /** One-time no-chunks marker heal (fold >= 0.5.50 backlog); absent = not run. */
  foldNoChunksHealVersion?: number;
  updatedAt: string;
  lastResult?: Record<string, unknown>;
  noChunksResult?: Record<string, unknown>;
}

export function healDbPath(mainWorkspace: string): string {
  return path.join(mainWorkspace, ".openclaw", HEAL_DB_FILENAME);
}

export function readHealDb(mainWorkspace: string): HealDb | null {
  try {
    const raw = fs.readFileSync(healDbPath(mainWorkspace), "utf-8");
    const parsed = JSON.parse(raw) as HealDb;
    if (typeof parsed?.foldMemoryHealVersion !== "number") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Wait until the fold server answers /health, bounded. The fold container
 * starts in parallel with the runtime and is routinely ~20-30s behind it
 * (live tenant roll 2026-07-03: the heal sweep fired 22s before fold was up
 * and every call failed). Boot sweeps must wait for readiness or they no-op
 * until the NEXT roll. Returns false when fold never came up (or isn't
 * configured) — callers skip without writing the heal marker so the next
 * boot retries.
 */
export async function waitForFold(opts?: { timeoutMs?: number; intervalMs?: number; logger?: Log }): Promise<boolean> {
  if (!isFoldConfigured()) {
    return false;
  }
  const client = await getFoldClient();
  if (!client) {
    return false;
  }
  const timeoutMs = opts?.timeoutMs ?? 10 * 60_000;
  const intervalMs = opts?.intervalMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  for (;;) {
    try {
      await client.health();
      if (attempt > 0) {
        opts?.logger?.info?.(`[fold-heal] fold is up (after ${attempt} retr${attempt === 1 ? "y" : "ies"})`);
      }
      return true;
    } catch {
      if (Date.now() + intervalMs > deadline) {
        opts?.logger?.warn?.(
          `[fold-heal] fold not reachable within ${Math.round(timeoutMs / 1000)}s — boot sweeps skipped (will retry next boot)`,
        );
        return false;
      }
      attempt++;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
}

function writeHealDb(mainWorkspace: string, db: HealDb): void {
  const p = healDbPath(mainWorkspace);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(db, null, 2) + "\n", "utf-8");
}

export interface HealSweepResult {
  ran: boolean;
  reason?: string;
  healed: string[];
  failed: Array<{ slug: string; error: string }>;
  orphansDeleted: Array<{ id: string; slug: string; root_path: string; duplicate_of: string }>;
  orphansReported: Array<{ id: string; slug: string; root_path: string }>;
  workspaceBindingsCleared: Array<{ id: string; name: string; foldProjectId: string }>;
}

/**
 * One-time (per instance, per heal version) verify-and-heal over every
 * memory-system row + the orphan-project sweep. Sequential fold calls on
 * purpose — tenant fold containers run at ~0.2 CPU and concurrent fan-out is
 * exactly what the 2026-07-03 backpressure work had to gate.
 */
export async function runFoldBindingHealSweep(opts: { mainWorkspace: string; logger?: Log }): Promise<HealSweepResult> {
  const { mainWorkspace, logger } = opts;
  const skipped = (reason: string): HealSweepResult => ({
    ran: false,
    reason,
    healed: [],
    failed: [],
    orphansDeleted: [],
    orphansReported: [],
    workspaceBindingsCleared: [],
  });

  const existing = readHealDb(mainWorkspace);
  if (existing && existing.foldMemoryHealVersion >= FOLD_HEAL_VERSION) {
    return skipped("already_done");
  }
  if (!isFoldConfigured()) {
    return skipped("fold_not_configured");
  }
  const client = await getFoldClient();
  if (!client) {
    return skipped("fold_not_configured");
  }

  const { listMemorySystems, foldIndexedRoot } = await import("./memory-systems.js");
  const { attachFoldToMemorySystem, ensureMemorySystemIndexed } = await import("./fold-manager.js");
  // The Fold path mapping is the canon's, taken directly rather than through
  // the Fold manager's re-export: one source of truth for a path helper.
  const { toFoldPath } = await import("../canon/paths.js");

  const result: HealSweepResult = {
    ran: true,
    healed: [],
    failed: [],
    orphansDeleted: [],
    orphansReported: [],
    workspaceBindingsCleared: [],
  };

  // -- Per-row verify-and-heal ---------------------------------------------
  for (const row of listMemorySystems()) {
    try {
      const project = await attachFoldToMemorySystem(row.slug);
      if (project) {
        result.healed.push(row.slug);
        // Kick an incremental reindex when the index is empty/behind; no
        // poll at boot — the notifier + UI carry it from here.
        const idx = await ensureMemorySystemIndexed(row.slug);
        if (idx.status === "reindex_queued") {
          logger?.info?.(
            `[fold-heal] queued initial index for '${row.slug}' (${idx.source_files} file(s), was ${idx.memory_count ?? 0} memories)`,
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      result.failed.push({ slug: row.slug, error: msg });
      logger?.warn?.(`[fold-heal] heal failed for '${row.slug}': ${msg}`);
    }
  }

  // -- Workspace-corpus dead-binding heal ------------------------------------
  // A `workspaces.foldProjectId` naming a project fold no longer has makes
  // every boot probe 404 AND fools the auto-attach into reading the corpus as
  // attached, so it never self-repairs (mai 2026-08-17: Default, Coordinator,
  // voice, Mediator, probe2). Clear the pointer ONLY on a definitive 404 — a
  // transient failure must never unbind a live corpus — then run the standing
  // agent-workspace auto-attach so eligible corpora re-attach through the
  // sanctioned path, which owns the fold path mapping (toFoldPath /
  // FOLD_WORKSPACE_PREFIX); nothing here constructs a path.
  {
    const db = getDb();
    const wsRows = db
      .prepare("SELECT id, name, foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != ''")
      .all() as Array<{ id: string; name: string | null; foldProjectId: string }>;
    for (const w of wsRows) {
      try {
        await client.getProject(w.foldProjectId);
      } catch (err) {
        if (err instanceof FoldApiError && err.status === 404) {
          db.prepare("UPDATE workspaces SET foldProjectId = NULL WHERE id = ?").run(w.id);
          result.workspaceBindingsCleared.push({ id: w.id, name: w.name ?? w.id, foldProjectId: w.foldProjectId });
          logger?.info?.(
            `[fold-heal] cleared dead fold binding on workspace '${w.name ?? w.id}' (project ${w.foldProjectId} no longer exists)`,
          );
        } else {
          logger?.warn?.(
            `[fold-heal] workspace binding check failed for '${w.name ?? w.id}' (${w.foldProjectId}) — left in place: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    if (result.workspaceBindingsCleared.length > 0) {
      try {
        const { ensureFoldAttachedForAgentWorkspaces } = await import("./fold-manager.js");
        const re = await ensureFoldAttachedForAgentWorkspaces(logger);
        logger?.info?.(`[fold-heal] auto-attach after dead-binding clear: attached=${re.attached} failed=${re.failed}`);
      } catch (err) {
        logger?.warn?.(
          `[fold-heal] auto-attach after dead-binding clear failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // -- Orphan sweep ----------------------------------------------------------
  // A fold project no registry row claims is reported; it is DELETED only in
  // the provably-safe duplicate-slug case: its root equals a registered
  // system's indexed root while that system is bound to a DIFFERENT project
  // whose slug is a suffix-variant (easy-support-kb orphan `2ccc57dc` vs the
  // live `easy-support-kb-mem`). Everything else is operator's call.
  try {
    const db = getDb();
    const { projects } = await client.listProjects();
    const claimedIds = new Set<string>();
    const claimedSlugs = new Set<string>();
    for (const w of db
      .prepare("SELECT foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != ''")
      .all() as Array<{ foldProjectId: string }>) {
      claimedIds.add(w.foldProjectId);
    }
    const systems = listMemorySystems(); // re-read: the heal above rewrote bindings
    for (const s of systems) {
      if (s.fold_project_id) {
        claimedIds.add(s.fold_project_id);
      }
      if (s.fold_project) {
        claimedSlugs.add(s.fold_project);
      }
    }

    for (const p of projects) {
      if (claimedIds.has(p.id) || claimedSlugs.has(p.slug)) {
        continue;
      }
      const projectRoot = p.root_path.replace(/\/+$/, "");
      const dupOf = systems.find((s) => {
        if (!s.fold_project_id && !s.fold_project) {
          return false;
        }
        // Spelling-aware (see `fold-manager.ts` foldPathEquals): raw, a
        // healthy project bound to a row written under the other spelling read
        // as an unclaimed orphan, and the heal DELETED it.
        if (!foldPathEquals(toFoldPath(foldIndexedRoot(s.system_root)), projectRoot)) {
          return false;
        }
        const boundSlug = s.fold_project ?? "";
        return p.slug === s.slug || boundSlug.startsWith(`${p.slug}-mem`) || p.slug.startsWith(s.slug);
      });
      if (dupOf) {
        try {
          await client.deleteProject(p.id);
          result.orphansDeleted.push({ id: p.id, slug: p.slug, root_path: p.root_path, duplicate_of: dupOf.slug });
          logger?.info?.(
            `[fold-heal] deleted orphan duplicate project '${p.slug}' (${p.id}) — root already served by '${dupOf.fold_project}' for system '${dupOf.slug}'`,
          );
        } catch (err) {
          logger?.warn?.(
            `[fold-heal] failed to delete orphan '${p.slug}' (${p.id}): ${err instanceof Error ? err.message : String(err)}`,
          );
          result.orphansReported.push({ id: p.id, slug: p.slug, root_path: p.root_path });
        }
      } else {
        result.orphansReported.push({ id: p.id, slug: p.slug, root_path: p.root_path });
      }
    }
    for (const o of result.orphansReported.slice(0, 10)) {
      logger?.warn?.(
        `[fold-heal] orphan fold project (no registry row claims it): '${o.slug}' (${o.id}) root=${o.root_path} — review/delete via the fold API if abandoned`,
      );
    }
    if (result.orphansReported.length > 10) {
      logger?.warn?.(`[fold-heal] …and ${result.orphansReported.length - 10} more orphan project(s)`);
    }
  } catch (err) {
    // Orphan sweep needs listProjects; if fold went away mid-sweep, retry the
    // whole pass next boot rather than recording a half-done heal.
    logger?.warn?.(
      `[fold-heal] orphan sweep failed (will retry next boot): ${err instanceof Error ? err.message : String(err)}`,
    );
    return { ...result, ran: false, reason: "orphan_sweep_failed" };
  }

  // Merge over the existing marker: this file also carries the no-chunks
  // heal's version, and a whole-file replace here would silently re-arm it.
  const currentHealDb = readHealDb(mainWorkspace);
  writeHealDb(mainWorkspace, {
    ...currentHealDb,
    foldMemoryHealVersion: FOLD_HEAL_VERSION,
    updatedAt: new Date().toISOString(),
    lastResult: {
      healed: result.healed.length,
      failed: result.failed,
      orphansDeleted: result.orphansDeleted.length,
      orphansReported: result.orphansReported.length,
      workspaceBindingsCleared: result.workspaceBindingsCleared,
    },
  });
  logger?.info?.(
    `[fold-heal] binding heal sweep v${FOLD_HEAL_VERSION} done: healed=${result.healed.length} failed=${result.failed.length} orphansDeleted=${result.orphansDeleted.length} orphansReported=${result.orphansReported.length} deadWorkspaceBindings=${result.workspaceBindingsCleared.length}`,
  );
  return result;
}

/** Bump to ship another one-time no-chunks heal pass on the next roll.
 *  v2: v1 advanced list pagination by the requested page size while fold caps
 *  pages at 100 rows, so corpora past 100 memories healed only alternating
 *  blocks (mai's main corpus kept 19 of its 33 markers). */
export const FOLD_NO_CHUNKS_HEAL_VERSION = 2;

export interface NoChunksHealResult {
  ran: boolean;
  reason?: string;
  checked: number;
  healed: Array<{ ref: string; markersDeleted: number }>;
  errors: Array<{ ref: string; error: string }>;
}

/**
 * One-time (per instance, per version) heal for the pre-fold-0.5.50 skip
 * markers. Fold used to write a "(no indexable content)" memory for any file
 * that chunked to nothing — one-line memory notes included — and its change
 * detection considers those files done forever, so the content they hide never
 * indexes on its own (fold #37; fixed for NEW files in 0.5.50). Deleting the
 * marker rows and queueing ONE incremental reindex re-admits those files
 * through fold's raw-content path; every already-indexed file hash-skips, so
 * the cost is embeddings for the healed files only. Never force here.
 *
 * Runs in the background well after boot, sequentially, with pauses between
 * fold calls — tenant fold containers run at ~0.2 CPU (operator call: a slow
 * unattended pass, never during startup). Scope is what this instance OWNS:
 * fold-bound memory systems and workspace corpora. Manual/context sources are
 * consumed, not owned; their backlog belongs to whoever operates that index.
 *
 * The marker is written when the pass ran, per-project errors included (they
 * are recorded, and the heal is idempotent — bump the version to ship another
 * pass). A pass that could not run at all leaves the marker absent so the
 * next boot retries.
 */
export async function runFoldNoChunksHeal(opts: {
  mainWorkspace: string;
  logger?: Log;
  /** Pause between fold operations. Tests pass 0. */
  paceMs?: number;
}): Promise<NoChunksHealResult> {
  const { mainWorkspace, logger } = opts;
  const paceMs = opts.paceMs ?? 3_000;
  const pause = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
  const skipped = (reason: string): NoChunksHealResult => ({ ran: false, reason, checked: 0, healed: [], errors: [] });

  const existing = readHealDb(mainWorkspace);
  if ((existing?.foldNoChunksHealVersion ?? 0) >= FOLD_NO_CHUNKS_HEAL_VERSION) {
    return skipped("already_done");
  }
  if (!isFoldConfigured()) {
    return skipped("fold_not_configured");
  }
  const client = await getFoldClient();
  if (!client) {
    return skipped("fold_not_configured");
  }

  const { listMemorySystems } = await import("./memory-systems.js");
  const refs: Array<{ ref: string; projectRef: string }> = [];
  for (const row of listMemorySystems()) {
    const projectRef = row.fold_project_id || row.fold_project;
    if (projectRef) {
      refs.push({ ref: `memory-system:${row.slug}`, projectRef });
    }
  }
  const db = getDb();
  const wsRows = db
    .prepare("SELECT id, name, foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != ''")
    .all() as Array<{ id: string; name?: string; foldProjectId: string }>;
  for (const w of wsRows) {
    refs.push({ ref: `workspace:${w.name ?? w.id}`, projectRef: w.foldProjectId });
  }

  const result: NoChunksHealResult = { ran: true, checked: 0, healed: [], errors: [] };
  // A 0.2.2 shared binding can put a memory system and its agent's workspace
  // on the SAME fold project; heal each project once.
  const seen = new Set<string>();
  for (const { ref, projectRef } of refs) {
    if (seen.has(projectRef)) {
      continue;
    }
    seen.add(projectRef);
    result.checked++;
    try {
      const stats = await client.getProjectStats(projectRef);
      const stale = stats.skipped_by_reason?.no_chunks ?? 0;
      if (stale <= 0) {
        continue;
      }

      const markerIds: string[] = [];
      // Fold caps list pages at 100 rows whatever limit is requested, so
      // advance by what actually came back. Advancing by the requested size
      // is how v1 skipped alternating blocks on corpora past 100 memories.
      const pageSize = 100;
      for (let offset = 0; ; ) {
        const page = await client.listMemories(projectRef, { limit: pageSize, offset });
        for (const m of page.memories) {
          if (m.metadata?.no_chunks === true) {
            markerIds.push(m.id);
          }
        }
        offset += page.memories.length;
        if (page.memories.length === 0 || offset >= page.total) {
          break;
        }
        await pause(Math.min(paceMs, 500));
      }
      if (markerIds.length === 0) {
        logger?.warn?.(
          `[fold-heal] no-chunks heal: ${ref} stats report ${stale} stale marker(s) but no marker rows found — skipping`,
        );
        continue;
      }
      for (const id of markerIds) {
        await client.deleteMemory(projectRef, id);
        await pause(Math.min(paceMs, 250));
      }
      await client.reindexProject(projectRef);
      result.healed.push({ ref, markersDeleted: markerIds.length });
      logger?.info?.(`[fold-heal] no-chunks heal: ${ref} markers_deleted=${markerIds.length} reindex_queued`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      result.errors.push({ ref, error: msg });
      logger?.warn?.(`[fold-heal] no-chunks heal failed for ${ref}: ${msg}`);
    }
    await pause(paceMs);
  }

  const current = readHealDb(mainWorkspace);
  writeHealDb(mainWorkspace, {
    ...(current ?? { foldMemoryHealVersion: 0 }),
    foldNoChunksHealVersion: FOLD_NO_CHUNKS_HEAL_VERSION,
    updatedAt: new Date().toISOString(),
    noChunksResult: {
      checked: result.checked,
      healed: result.healed,
      errors: result.errors,
    },
  });
  logger?.info?.(
    `[fold-heal] no-chunks heal v${FOLD_NO_CHUNKS_HEAL_VERSION} done: checked=${result.checked} healed=${result.healed.length} markers=${result.healed.reduce((n, h) => n + h.markersDeleted, 0)} errors=${result.errors.length}`,
  );
  return result;
}

export interface EmptyIndexProbeResult {
  checked: number;
  reindexed: string[];
  errors: Array<{ ref: string; error: string }>;
}

/**
 * Cheap every-boot safety net: for every fold-bound project on this instance
 * (memory systems AND workspace corpora), if the index is empty — or reports
 * fewer memories than there are source files, which cannot happen on a fully
 * indexed tree since every indexed file yields at least one memory row — fire
 * ONE incremental reindex. Healthy projects cost one stats call each; the
 * reindex itself hash-skips unchanged files server-side. Heals the
 * stale-legacy cases (Linode `scout` 14 files/2 memories, `social` 10/0)
 * on a plain image roll with zero manual steps.
 */
export async function runFoldEmptyIndexProbe(opts?: { logger?: Log }): Promise<EmptyIndexProbeResult> {
  const logger = opts?.logger;
  const result: EmptyIndexProbeResult = { checked: 0, reindexed: [], errors: [] };
  if (!isFoldConfigured()) {
    return result;
  }
  const client = await getFoldClient();
  if (!client) {
    return result;
  }

  const { listMemorySystems } = await import("./memory-systems.js");
  const { ensureMemorySystemIndexed, countFilesUnder } = await import("./fold-manager.js");

  for (const row of listMemorySystems()) {
    if (!row.fold_project_id && !row.fold_project) {
      continue;
    }
    result.checked++;
    try {
      const idx = await ensureMemorySystemIndexed(row.slug);
      if (idx.status === "reindex_queued") {
        result.reindexed.push(`memory-system:${row.slug}`);
        logger?.info?.(
          `[fold-heal] empty-index probe queued reindex for memory system '${row.slug}' (${idx.source_files} file(s), ${idx.memory_count ?? 0} memories)`,
        );
      } else if (idx.status === "error") {
        result.errors.push({ ref: `memory-system:${row.slug}`, error: idx.error ?? "unknown" });
      }
    } catch (err) {
      result.errors.push({ ref: `memory-system:${row.slug}`, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const db = getDb();
  const wsRows = db
    .prepare(
      "SELECT id, name, localPath, foldProjectId, foldSubdir FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != ''",
    )
    .all() as Array<{
    id: string;
    name?: string;
    localPath: string;
    foldProjectId: string;
    foldSubdir?: string | null;
  }>;
  for (const w of wsRows) {
    result.checked++;
    try {
      const subdir = w.foldSubdir ? w.foldSubdir.replace(/^[/\\]+|[/\\]+$/g, "") : "";
      const sourceDir = subdir ? path.join(w.localPath, subdir) : w.localPath;
      const files = countFilesUnder(sourceDir);
      if (files === 0) {
        continue;
      }
      const stats = await client.getProjectStats(w.foldProjectId);
      if (stats.total_memories > 0 && stats.total_memories >= files) {
        continue;
      }
      await client.reindexProject(w.foldProjectId);
      result.reindexed.push(`workspace:${w.name ?? w.id}`);
      logger?.info?.(
        `[fold-heal] empty-index probe queued reindex for workspace '${w.name ?? w.id}' (${files} file(s), ${stats.total_memories} memories)`,
      );
    } catch (err) {
      result.errors.push({
        ref: `workspace:${w.name ?? w.id}`,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}
