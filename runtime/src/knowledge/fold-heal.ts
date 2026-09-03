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
 * 2. `runFoldIndexReport` — CATEGORY 1, every boot, REPORT ONLY. Reads each
 *    fold-bound project's stats and says what Fold makes of its index. It
 *    queues nothing, ever.
 *
 * The marker is only written after a sweep that could actually talk to Fold —
 * a boot where Fold is down or unconfigured leaves the marker absent so the
 * next boot retries.
 *
 * NO AUTOMATIC REINDEX FROM A HEALTH READING (operator, 2026-09-03, #681).
 * A reading of Fold — a memory count, /health, a project's status — may be
 * reported and must never queue indexing work. The removed `empty-index
 * probe` did exactly that: it compared Fold's memory count with a count of
 * the files under the root and reindexed when memories lost. That inequality
 * is not an invariant (a file chunks to any number of memories, fold skips
 * files it will not index, and a failed file yields none), so the comparison
 * never converged: on the reference install it re-queued the same eight
 * projects on every boot, three identical rounds in three hours, buying
 * nothing but indexing work and embedding calls. Indexing is queued by a
 * CHANGE — a file changed on disk (`fold-change-notifier`), a binding this
 * runtime just made, a migration repairing rows it owns — or by an operator
 * or agent asking for it (`memory_system_attach_fold`,
 * `memory_system_rebuild_fold`, `fold.reindex`, `fold.runtime.reindex`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getOrchestrationDb as getDb } from "../easy-db/orchestration-store.js";
import { FoldApiError, isFoldConfigured, getFoldClient, type FoldProjectStats } from "./fold-client.js";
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
  /** Last index reading logged per project ref, so the boot report speaks
   *  once per CHANGE of state instead of once per boot. */
  indexReport?: Record<string, string>;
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
  const { attachFoldToMemorySystem } = await import("./fold-manager.js");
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
      const boundBefore = row.fold_project_id ?? null;
      const project = await attachFoldToMemorySystem(row.slug);
      if (project) {
        result.healed.push(row.slug);
        // An index is queued here only when THIS sweep bound the project —
        // it created one, or replaced a binding whose project was gone. A
        // fresh local project gets no initial scan from Fold and the tenant
        // watcher is off, so nothing would ever index it. That is a binding
        // change the runtime just made, not a reading of Fold's health: a
        // row whose binding came through unchanged is left alone whatever
        // its counts say (#681).
        if (project.id !== boundBefore) {
          await client.reindexProject(project.id);
          logger?.info?.(
            `[fold-heal] queued the initial index for '${row.slug}' — this sweep bound it to fold project '${project.slug}' (${project.id})`,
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

export interface FoldIndexReportResult {
  /** Fold-bound projects whose stats were read. */
  checked: number;
  /** Refs whose reading CHANGED since the last boot, so a line was logged. */
  reported: string[];
  errors: Array<{ ref: string; error: string }>;
}

/** The short reading a boot line carries and the marker compares. `null` when
 *  this Fold reports no file counts at all (pre-0.5.5x), which is reported as
 *  such rather than filled in from a memory count. */
function foldIndexReading(stats: FoldProjectStats): string | null {
  const indexed = typeof stats.indexed_files === "number" ? stats.indexed_files : null;
  const total = typeof stats.total_files === "number" ? stats.total_files : null;
  if (indexed === null || total === null) {
    return null;
  }
  const skipped = typeof stats.files_skipped === "number" ? stats.files_skipped : 0;
  const failed = typeof stats.failed_items === "number" ? stats.failed_items : 0;
  return `indexed ${indexed}/${total} file(s), ${skipped} skipped, ${failed} failed`;
}

/**
 * Say what Fold makes of each index on this instance. REPORT ONLY: this
 * function queues no indexing work of any kind, and neither may anything that
 * reads its result (#681 — see the file header).
 *
 * What it reads is Fold's own account of completeness — `indexed_files` and
 * `total_files` from `GET /projects/:id/stats`, with `files_skipped` and
 * `failed_items` beside them, plus `embeddings.available` from `GET /status`.
 * Memory counts are deliberately not used: fold's maintainer confirmed on
 * 1p-dev/fold#41 that files and memories are unrelated counts (a file
 * chunks to several memories, a stub file is skipped, a failed file yields
 * none), so no inequality between them can be a health test.
 *
 * A line is logged once per CHANGE of state. The last reading per project
 * lives in the heal marker beside the sweep versions, so a steady index is
 * silent from the second boot on and a change speaks for itself.
 */
export async function runFoldIndexReport(opts: {
  mainWorkspace: string;
  logger?: Log;
}): Promise<FoldIndexReportResult> {
  const { mainWorkspace, logger } = opts;
  const result: FoldIndexReportResult = { checked: 0, reported: [], errors: [] };
  if (!isFoldConfigured()) {
    return result;
  }
  const client = await getFoldClient();
  if (!client) {
    return result;
  }

  const previous = readHealDb(mainWorkspace)?.indexReport ?? {};
  const current: Record<string, string> = {};
  const say = (key: string, fingerprint: string, line: string): void => {
    current[key] = fingerprint;
    if (previous[key] === fingerprint) {
      return;
    }
    result.reported.push(key);
    logger?.info?.(line);
  };

  // -- Server-wide: can fold embed at all? ----------------------------------
  // A provider quota outage shows here, and it explains every `failed` count
  // below. Older servers have no /status; silence is the honest answer then.
  try {
    const status = await client.serverStatus();
    const available = status?.embeddings?.available;
    if (available === false) {
      say(
        "server:embeddings",
        "unavailable",
        "[fold-index] fold reports embeddings UNAVAILABLE — files that fail to embed stay unindexed until it recovers",
      );
    } else if (available === true) {
      say("server:embeddings", "available", "[fold-index] fold reports embeddings available again");
    }
  } catch {
    /* no /status on this server — nothing to report, nothing to invent */
  }

  // -- Per-project readings --------------------------------------------------
  const { listMemorySystems } = await import("./memory-systems.js");
  const targets: Array<{ ref: string; projectRef: string }> = [];
  for (const row of listMemorySystems()) {
    const projectRef = row.fold_project_id || row.fold_project;
    if (projectRef) {
      targets.push({ ref: `memory-system:${row.slug}`, projectRef });
    }
  }
  const db = getDb();
  const wsRows = db
    .prepare("SELECT id, name, foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != ''")
    .all() as Array<{ id: string; name?: string; foldProjectId: string }>;
  for (const w of wsRows) {
    targets.push({ ref: `workspace:${w.name ?? w.id}`, projectRef: w.foldProjectId });
  }

  // A 0.2.2 shared binding puts a memory system and its agent's workspace on
  // the SAME fold project; one project, one reading.
  const seen = new Set<string>();
  let statsUnavailable = 0;
  for (const { ref, projectRef } of targets) {
    if (seen.has(projectRef)) {
      continue;
    }
    seen.add(projectRef);
    result.checked++;
    try {
      const reading = foldIndexReading(await client.getProjectStats(projectRef));
      if (reading === null) {
        statsUnavailable++;
        continue;
      }
      say(`project:${projectRef}`, reading, `[fold-index] ${ref}: ${reading}`);
    } catch (err) {
      result.errors.push({ ref, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (statsUnavailable > 0) {
    say(
      "server:stats",
      `unavailable:${statsUnavailable}`,
      `[fold-index] stats unavailable on this Fold for ${statsUnavailable} project(s) — index completeness is not reported; upgrade fold for indexed_files/total_files`,
    );
  }

  const existing = readHealDb(mainWorkspace);
  writeHealDb(mainWorkspace, {
    ...(existing ?? { foldMemoryHealVersion: 0 }),
    updatedAt: new Date().toISOString(),
    indexReport: current,
  });
  return result;
}
