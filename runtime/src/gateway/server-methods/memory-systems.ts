import {
  deleteCoordinatedMemory,
  readCoordinatedMemoryState,
  readCoordinatedMemoryStates,
  readCoordinatedMemorySettings,
  triggerCoordinatedSleep,
  writeCoordinatedMemorySettings,
} from "../../engram/coordinator-bridge.js";
import { emitMemorySystemsUpdated } from "../../infra/domain-events/publishers.js";
import { truncateForModel } from "../../infra/truncate-for-model.js";
import { FoldReindexActionError } from "../../knowledge/fold-runtime/reindex.js";
import {
  FoldRuntimeServiceError,
  getFoldRuntimeService,
  sanitiseFoldRuntimeError,
} from "../../knowledge/fold-runtime/service.js";
import { findFoldUnindexedEntryByProject, readFoldUnindexedEntry } from "../../knowledge/fold-unindexed.js";
import { reservedSlugRefusal } from "../../knowledge/memory-space-reserved-slug.js";
import { validateLegacyMemoryAccessUpdate } from "../../knowledge/memory-system-access.js";
import {
  countInboxFiles,
  deleteMemorySystem,
  getMemorySystem,
  getMemorySystemDetail,
  listTrashedMemorySystems,
  parseAccessJson,
  registerMemorySystem,
  resolveTrashedMemorySystemPath,
  scanForMemorySystems,
  setMemorySystemTitle,
  updateAccessJson,
  type AccessJson,
  type MemorySystemRow,
  type MemorySystemSettings,
} from "../../knowledge/memory-systems.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getGlobalMemoryAccess,
  listGlobalMemoryAccesses,
  setGlobalMemoryAccess,
} from "../../memory-space-registry/attach.js";
import { MemorySpaceRefusal } from "../../memory-space-registry/refusal.js";
import { listInstanceMemorySpaces } from "../../memory-space-registry/registry.js";
import type { ContextSearchHit } from "../../search/context-search.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * Register every `memory_systems.*` runtime method. Backs the Memories UI
 * (list / get / update_access) and the v0.2.2 update prompt (register).
 * Scanner-driven background reconciliation lives in the boot sequence,
 * not here.
 */

function trimOrNull(v: unknown): string | null {
  if (typeof v !== "string") {
    return null;
  }
  const t = v.trim();
  return t.length > 0 ? t : null;
}

function memoryFoldRpcError(error: unknown): {
  error: string;
  message: string;
  details?: Record<string, unknown>;
} {
  if (error instanceof FoldRuntimeServiceError || error instanceof FoldReindexActionError) {
    return {
      error: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  const safe = sanitiseFoldRuntimeError(error);
  return { error: safe.code, message: safe.message };
}

/**
 * Moved from the plugin in plugin-migration chunk 20; the handler bodies are
 * the plugin's, and all twenty-two keep the WRITE scope they resolved to as
 * unclassified plugin registrations (`method-scopes.ts`).
 *
 * `api.logger` becomes the runtime's own subsystem logger under the same
 * `memory-systems` prefix the lines already carried.
 */
const log = createSubsystemLogger("memory-systems");

// --- Memory Space search and read, for the Memories page and a harness key.
//
// `memory_search` and `memory_read` on `/mcp` are these two methods
// (private-repo/1p/plans/easy-mcp/PLAN.md, "Tools"). A caller names a Memory Space by its
// slug, never by a Fold project: the row is looked up here and only its own
// resolved Fold source is searched, so a Fold project with no Memory Space
// behind it, or a raw Fold id or slug, is refused before any Fold call. ---

/** Fold hits per Memory Space, and in total, when the caller names no limit. */
const MEMORY_SEARCH_DEFAULT_LIMIT = 10;

type MemorySearchRefusal = { code: "invalid_argument" | "not_found" | "unavailable"; message: string };

/** A Memory Space with the Fold source its search is pinned to. */
type SearchableMemorySpace = { row: MemorySystemRow; sourceId: string };

/** Loaded once per request by the handler, which imports the search lazily. */
type SearchWithHits = typeof import("../../search/context-search.js").handleSearchWithHits;

/**
 * One Memory Space searched on its own: Fold only, pinned to its source under
 * the `operator_memory` policy. The all-spaces search calls this once per
 * space rather than pinning every source in one call, because the fan-out's
 * dedup keys on the relative path alone and would merge two spaces' files of
 * the same name into one row under one space's ref.
 */
async function searchMemorySpace(
  handleSearchWithHits: SearchWithHits,
  space: SearchableMemorySpace,
  query: string,
  limit: number | undefined,
  agentId: string,
): Promise<{ text: string; hits: ContextSearchHit[]; unsearchedSourceIds?: string[] }> {
  return await handleSearchWithHits(
    agentId,
    {
      query,
      limit,
      sources: [space.sourceId],
      providers: {
        fold: limit ?? MEMORY_SEARCH_DEFAULT_LIMIT,
        fts5: 0,
        skills: 0,
        flows: 0,
        triggers: 0,
        tools: 0,
        forge_templates: 0,
        // The agent directory joined the fan-out after this RPC was written,
        // and its rows are not the Memory Space's: a search here is Fold alone.
        agents: 0,
      },
    },
    undefined,
    undefined,
    { kind: "operator_memory", sourceId: space.sourceId },
  );
}

/** A named Memory Space, resolved to its Fold source or refused. `original` is
 *  the refusal the Memories page has always received, kept for its call. */
async function resolveSearchableMemorySpace(
  slug: string,
): Promise<
  { ok: true; space: SearchableMemorySpace } | { ok: false; refusal: MemorySearchRefusal; original: unknown }
> {
  const row = getMemorySystem(slug);
  if (!row) {
    const message = `memory system not found: ${slug}`;
    return { ok: false, refusal: { code: "not_found", message }, original: { message } };
  }
  if (!row.fold_project && !row.fold_project_id) {
    const message = `"${slug}" has no Fold project attached. Attach one before testing search against this memory.`;
    return { ok: false, refusal: { code: "not_found", message }, original: { error: "no_fold_project", message } };
  }
  const { resolveMemorySystemFoldSourceId } = await import("../../context-sources/service.js");
  // The immutable UUID first, which survives a slug rename; the `fold:<slug>`
  // source for an older attachment that carries no UUID.
  const sourceId = resolveMemorySystemFoldSourceId(row);
  if (!sourceId) {
    const message = `Couldn't resolve a Fold source for "${slug}" (project_id=${row.fold_project_id ?? "—"}, slug=${row.fold_project ?? "—"}). The endpoint may be unreachable, the project deleted, or the source list out of sync. Re-attach the project from the UI to refresh the binding.`;
    return {
      ok: false,
      refusal: { code: "unavailable", message },
      original: { error: "fold_source_unresolved", message },
    };
  }
  return { ok: true, space: { row, sourceId } };
}

/** Best score first; an unscored hit goes after every scored one. Stable. */
function byScoreDescending(left: { score?: number }, right: { score?: number }): number {
  const l = left.score ?? Number.NEGATIVE_INFINITY;
  const r = right.score ?? Number.NEGATIVE_INFINITY;
  return l === r ? 0 : r > l ? 1 : -1;
}

export const memorySystemsHandlers: GatewayRequestHandlers = {
  // --- List ---
  "memory_systems.list": async ({ respond }: any) => {
    try {
      const globalAccessByMemory = listGlobalMemoryAccesses();
      // The instance's own spaces, as the one registry of memory spaces lists them.
      const registered = listInstanceMemorySpaces().map((space) => space.system);
      const coordinated = await readCoordinatedMemoryStates(registered.map((row) => row.slug));
      const rows = registered.map((row) => {
        const { settings, coordinator, queue } = coordinated.get(row.slug)!;
        const sleepRunning = queue?.status === "launching" || queue?.status === "running";
        return {
          ...row,
          sleep_enabled: settings.sleep.enabled,
          threshold_files: settings.sleep.threshold_files,
          threshold_minutes: settings.sleep.threshold_minutes,
          last_sleep_at: coordinator.lastSleepAt,
          last_sleep_started_at: coordinator.lastStartedAt,
          sleep_fault_at: coordinator.faultAt,
          sleep_fault_reason: coordinator.faultReason,
          sleep_running: sleepRunning,
          sleep_queue_status: queue?.status ?? null,
          sleep_session_key: queue?.sessionKey ?? null,
          global_access:
            row.space_kind === "shared"
              ? (globalAccessByMemory.get(row.memory_id) ?? {
                  enabled: false,
                  linkPolicy: "use" as const,
                })
              : { enabled: false, linkPolicy: "use" as const },
        };
      });
      const active = [...coordinated.entries()]
        .filter(([, state]) => state.queue?.status === "launching" || state.queue?.status === "running")
        .toSorted((left, right) => {
          const leftAt = left[1].queue?.startedAt ?? left[1].queue?.queuedAt ?? 0;
          const rightAt = right[1].queue?.startedAt ?? right[1].queue?.queuedAt ?? 0;
          return leftAt - rightAt;
        });
      const firstActive = active[0];
      const firstActiveAt = firstActive?.[1].queue?.startedAt ?? firstActive?.[1].queue?.queuedAt;
      respond(true, {
        systems: rows,
        running_slug: firstActive?.[0] ?? null,
        running_slugs: active.map(([slug]) => slug),
        running_since: firstActiveAt === undefined ? null : new Date(firstActiveAt).toISOString(),
        running_session_key: firstActive?.[1].queue?.sessionKey ?? null,
      });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to list memory systems" });
    }
  },

  // --- Get (with file contents for detail view) ---
  "memory_systems.get": async ({ params, respond }: any) => {
    const { slug } = (params ?? {}) as { slug?: string };
    if (!slug) {
      respond(false, { error: "missing slug", message: "slug is required." });
      return;
    }
    try {
      const detail = getMemorySystemDetail(slug);
      if (!detail) {
        respond(false, { error: `memory system not found: ${slug}` });
        return;
      }
      // Enrich with the on-disk inbox file count + settings + current
      // sleep flag (UI shows the "Sleeping…" indicator from this).
      const inbox_count = countInboxFiles(detail);
      const { settings, coordinator, queue } = await readCoordinatedMemoryState(detail.slug);
      const sleepRunning = queue?.status === "launching" || queue?.status === "running";
      respond(true, {
        system: {
          ...detail,
          sleep_enabled: settings.sleep.enabled,
          threshold_files: settings.sleep.threshold_files,
          threshold_minutes: settings.sleep.threshold_minutes,
          last_sleep_at: coordinator.lastSleepAt,
          last_sleep_started_at: coordinator.lastStartedAt,
          sleep_fault_at: coordinator.faultAt,
          sleep_fault_reason: coordinator.faultReason,
        },
        inbox_count,
        settings,
        sleep_running: sleepRunning,
        sleep_queue_status: queue?.status ?? null,
        sleep_session_key: queue?.sessionKey ?? null,
      });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to get memory system" });
    }
  },

  // --- Settings get/set ---
  "memory_systems.settings_get": async ({ params, respond }: any) => {
    const { slug } = (params ?? {}) as { slug?: string };
    if (!slug) {
      respond(false, { error: "missing slug" });
      return;
    }
    try {
      const row = getMemorySystem(slug);
      if (!row) {
        respond(false, { error: `memory system not found: ${slug}` });
        return;
      }
      const settings = await readCoordinatedMemorySettings(row.slug);
      respond(true, { settings });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to read settings" });
    }
  },

  "memory_systems.settings_set": async ({ params, respond }: any) => {
    const p = (params ?? {}) as { slug?: string; settings?: MemorySystemSettings };
    if (!p.slug || !p.settings) {
      respond(false, { error: "slug and settings are required" });
      return;
    }
    try {
      const row = getMemorySystem(p.slug);
      if (!row) {
        respond(false, { error: `memory system not found: ${p.slug}` });
        return;
      }
      const settings = await writeCoordinatedMemorySettings(p.slug, p.settings);
      emitMemorySystemsUpdated(p.slug, { action: "settings_set" });
      respond(true, { ok: true, settings });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to write settings" });
    }
  },

  "memory_systems.sleep_trigger": async ({ params, respond }: any) => {
    const { slug } = (params ?? {}) as { slug?: string };
    if (!slug) {
      respond(false, { error: "missing slug" });
      return;
    }
    try {
      const result = await triggerCoordinatedSleep(slug);
      respond(true, { ok: true, result });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to trigger sleep" });
    }
  },

  // --- Register (called by v0.2.2 update + the create-skill once it ships) ---
  "memory_systems.register": async ({ params, respond }: any) => {
    const p = (params ?? {}) as {
      slug?: string;
      workspace_path?: string;
      system_root?: string;
      fold_project?: string | null;
      is_legacy_engram?: boolean;
    };
    if (!p.slug || !p.workspace_path || !p.system_root) {
      respond(false, { error: "slug, workspace_path, and system_root are required" });
      return;
    }
    const reserved = reservedSlugRefusal(p.slug);
    if (reserved) {
      respond(false, { error: reserved.code, message: reserved.message });
      return;
    }
    try {
      const row = registerMemorySystem({
        slug: p.slug,
        workspace_path: p.workspace_path,
        system_root: p.system_root,
        fold_project: p.fold_project ?? null,
        is_legacy_engram: !!p.is_legacy_engram,
      });
      log.info(
        `[memory-systems] register slug=${p.slug} system_root=${p.system_root} legacy_engram=${!!p.is_legacy_engram}`,
      );
      emitMemorySystemsUpdated(p.slug, { action: "register" });
      respond(true, { ok: true, system: row });
    } catch (err: any) {
      log.warn(`[memory-systems] register.failed slug=${p.slug}: ${err?.message ?? err}`);
      respond(false, { message: err?.message ?? "Failed to register memory system" });
    }
  },

  // --- Update access (toggle r/w/s, edit owners — called by the Access editor) ---
  "memory_systems.update_access": async ({ params, respond }: any) => {
    const p = (params ?? {}) as { slug?: string; access?: AccessJson; actor?: string };
    if (!p.slug || !p.access) {
      respond(false, { error: "slug and access are required" });
      return;
    }
    try {
      const current = getMemorySystem(p.slug);
      if (!current) {
        respond(false, { error: `memory system not found: ${p.slug}` });
        return;
      }
      const validated = parseAccessJson(JSON.stringify(p.access));
      if (!validated.ok) {
        respond(false, { error: "invalid_access", message: validated.error });
        return;
      }
      const permitted = validateLegacyMemoryAccessUpdate({
        memoryId: p.slug,
        spaceKind: current.space_kind,
        ownerAgentId: current.owner_agent_id,
        current: current.access_json,
        next: validated.value,
      });
      if (!permitted.ok) {
        respond(false, { error: permitted.code, message: permitted.message });
        return;
      }
      const row = updateAccessJson(p.slug, validated.value, p.actor || "ui");
      emitMemorySystemsUpdated(p.slug, { action: "update_access" });
      respond(true, { ok: true, system: row });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to update access" });
    }
  },

  // --- Explicit global shared-Memory scope ---
  "memory_systems.global_access_get": async ({ params, respond }: any) => {
    const slug = trimOrNull((params ?? {}).slug);
    if (!slug) {
      respond(false, { error: "slug is required" });
      return;
    }
    try {
      respond(true, getGlobalMemoryAccess(slug));
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to read global Memory access" });
    }
  },

  "memory_systems.global_access_set": async ({ params, respond }: any) => {
    const p = (params ?? {}) as {
      slug?: unknown;
      enabled?: unknown;
      linkPolicy?: unknown;
      confirmGlobalWrite?: unknown;
    };
    const slug = trimOrNull(p.slug);
    if (!slug || typeof p.enabled !== "boolean") {
      respond(false, {
        error: "memory_global_access_input_required",
        message: "Name the memory space (slug) and whether every project uses it (enabled: true or false).",
      });
      return;
    }
    if (p.linkPolicy !== undefined && p.linkPolicy !== "use" && p.linkPolicy !== "manage") {
      respond(false, {
        error: "memory_access_invalid",
        message: 'linkPolicy is "use" (searched and read) or "manage" (agents may also save to it).',
      });
      return;
    }
    try {
      const result = setGlobalMemoryAccess({
        memoryId: slug,
        enabled: p.enabled,
        linkPolicy: p.linkPolicy,
        confirmGlobalWrite: p.confirmGlobalWrite === true,
      });
      emitMemorySystemsUpdated(slug, { action: "global_access_set", ...result });
      respond(true, result);
    } catch (err: unknown) {
      // The attach path's refusal comes back with its own code and sentence.
      respond(
        false,
        err instanceof MemorySpaceRefusal
          ? { error: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) }
          : {
              error: "memory_global_access_failed",
              message: `Every-project use of the memory space could not be changed: ${err instanceof Error ? err.message : String(err)}`,
            },
      );
    }
  },

  // --- Set title (rewrites the README H1, the single source of the title) ---
  "memory_systems.set_title": async ({ params, respond }: any) => {
    const p = (params ?? {}) as { slug?: string; title?: string; actor?: string };
    if (!p.slug || typeof p.title !== "string") {
      respond(false, { error: "slug and title are required" });
      return;
    }
    try {
      const row = setMemorySystemTitle(p.slug, p.title, p.actor || "ui");
      emitMemorySystemsUpdated(p.slug, { action: "set_title" });
      respond(true, { ok: true, system: row });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to set title" });
    }
  },

  // --- Delete (operator-initiated; default unregisters only, `trash: true`
  //     also moves <root>/ to <workspace>/.trash/memory-systems/<slug>-<ts>/) ---
  "memory_systems.delete": async ({ params, respond }: any) => {
    const { slug, trash, delete_fold_project } = (params ?? {}) as {
      slug?: string;
      trash?: boolean;
      delete_fold_project?: boolean;
    };
    if (!slug) {
      respond(false, { error: "missing slug" });
      return;
    }
    try {
      const { getMemorySystem } = await import("../../knowledge/memory-systems.js");
      const row = getMemorySystem(slug);
      if (!row) {
        respond(false, { message: `memory system not found: ${slug}` });
        return;
      }
      // The Space's Fold index is a second thing to lose and, until the
      // operator ruling of 2026-09-04, this delete lost it silently: the row
      // went and the project stayed on the Fold server with nothing able to
      // reach it. The page now asks with a checkbox and always sends an
      // explicit answer; a caller that sends none is refused rather than
      // guessed for, so no index is deleted, or silently kept, on this
      // handler's authority.
      const foldChoice = delete_fold_project === true ? true : delete_fold_project === false ? false : null;
      if (foldChoice === null) {
        const { pendingFoldProjectForMemorySystem } = await import("../../knowledge/fold-manager.js");
        const pending = await pendingFoldProjectForMemorySystem(row);
        if (pending) {
          respond(false, {
            error: "fold_project_decision_required",
            message: `"${slug}" has its own Fold search index (${pending.project}). Nothing was deleted. Send delete_fold_project: true to delete the index with the Space, or false to leave it on the Fold server.`,
            fold_project: pending.project,
            fold_project_id: pending.project_id,
            fold_memory_count: pending.memory_count,
          });
          return;
        }
      }
      // Coordinator row first, before anything on disk moves: a failure here
      // leaves the Space wholly untouched and retryable, where a failure after
      // the trash would strand a registered Space with a missing system_root.
      try {
        await deleteCoordinatedMemory(slug);
      } catch (err: any) {
        respond(false, {
          message: `coordinator unreachable; the Space was not unregistered, delete again when the gateway is up (${err?.message ?? err})`,
        });
        return;
      }

      let trashed_to: string | null = null;
      if (trash === true) {
        const fs = await import("fs/promises");
        const path = await import("path");
        try {
          const ts = new Date().toISOString().replace(/[:.]/g, "-");
          const trashRoot = path.join(row.workspace_path, ".trash", "memory-systems");
          const dest = path.join(trashRoot, `${slug}-${ts}`);
          await fs.mkdir(trashRoot, { recursive: true });
          await fs.rename(row.system_root, dest);
          trashed_to = dest;
        } catch (err: any) {
          respond(false, { message: `failed to move files to trash: ${err?.message ?? err}` });
          return;
        }
      }
      // Last, immediately before the row goes -- the row is what locates the
      // binding, and a failed trash move above leaves Space and index whole.
      let fold_project: string | null = null;
      let fold_project_deleted: boolean | null = null;
      if (foldChoice === true) {
        const { deleteFoldProjectForMemorySystem } = await import("../../knowledge/fold-manager.js");
        const outcome = await deleteFoldProjectForMemorySystem(row);
        fold_project = outcome.project;
        fold_project_deleted = outcome.deleted;
      } else if (foldChoice === false && (row.fold_project_id || row.fold_project)) {
        fold_project = row.fold_project || row.fold_project_id;
        fold_project_deleted = false;
      }

      const ok = deleteMemorySystem(slug);
      if (ok) {
        emitMemorySystemsUpdated(slug, { action: "delete", trashed_to });
      }
      respond(true, { ok, trashed_to, fold_project, fold_project_deleted });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to delete memory system" });
    }
  },

  // --- Scan (operator-triggered reconciliation: the Memories page's Rescan
  //     button; the `memory_system_rescan` tool is the other caller) ---
  "memory_systems.scan": async ({ params, respond }: any) => {
    const p = (params ?? {}) as { workspace_paths?: string[] };
    const paths = Array.isArray(p.workspace_paths) ? p.workspace_paths.filter((x) => typeof x === "string") : [];
    if (paths.length === 0) {
      respond(false, { error: "workspace_paths[] is required" });
      return;
    }
    try {
      const report = scanForMemorySystems(paths);
      // A Space this sweep discovered gets its Fold project, as from the tool
      // and from create; without one it is invisible to context_search. Before
      // the announcement, so the page refreshes onto the bound rows.
      const discovered = Array.isArray(report.discovered) ? report.discovered : [];
      const fold_attached = discovered.length
        ? await (
            await import("../../knowledge/memory-system-manage.js")
          ).attachFoldToDiscoveredMemorySystems(discovered)
        : [];
      if (report.registered.length > 0) {
        emitMemorySystemsUpdated("*", { action: "scan", report });
      }
      respond(true, { ok: true, report: fold_attached.length ? { ...report, fold_attached } : report });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to scan for memory systems" });
    }
  },

  // --- Trash list (UI-driven; enumerates <ws>/.trash/memory-systems/) ---
  "memory_systems.trash_list": async ({ params, respond }: any) => {
    const p = (params ?? {}) as { workspace_paths?: string[] };
    const paths = Array.isArray(p.workspace_paths) ? p.workspace_paths.filter((x) => typeof x === "string") : [];
    if (paths.length === 0) {
      respond(false, { error: "workspace_paths[] is required" });
      return;
    }
    try {
      const entries = listTrashedMemorySystems(paths);
      respond(true, { ok: true, entries });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to list trashed memory systems" });
    }
  },

  // --- Trash purge (permanent delete; rm -rf the trashed directory) ---
  "memory_systems.trash_purge": async ({ params, respond }: any) => {
    const p = (params ?? {}) as { workspace_path?: string; dir_name?: string };
    if (!p.workspace_path || !p.dir_name) {
      respond(false, { error: "workspace_path and dir_name are required" });
      return;
    }
    try {
      const target = resolveTrashedMemorySystemPath(p.workspace_path, p.dir_name);
      const fs = await import("fs/promises");
      await fs.rm(target, { recursive: true, force: true });
      // Reuse the same event channel so the UI refreshes its trash list view.
      emitMemorySystemsUpdated("*", { action: "trash_purge", path: target });
      console.log(`[memory-systems] trash_purge path=${target}`);
      respond(true, { ok: true, path: target });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to purge trashed memory system" });
    }
  },

  // --- Set the Fold attachment on an existing memory system. Accepts the
  //     full robust binding (slug + UUID + endpoint URL + token-var name).
  //     Passing `fold_project: null` clears the attachment entirely. ---
  "memory_systems.set_fold_project": async ({ params, respond }: any) => {
    const p = (params ?? {}) as {
      slug?: string;
      fold_project?: string | null;
      fold_project_id?: string | null;
      fold_endpoint_url?: string | null;
      fold_token_var?: string | null;
    };
    if (!p.slug) {
      respond(false, { error: "slug is required" });
      return;
    }
    const row = getMemorySystem(p.slug);
    if (!row) {
      respond(false, { message: `memory system not found: ${p.slug}` });
      return;
    }
    const nextSlug = trimOrNull(p.fold_project);
    let nextId = trimOrNull(p.fold_project_id);
    let nextUrl = trimOrNull(p.fold_endpoint_url);
    let nextTokenVar = trimOrNull(p.fold_token_var);

    // Enrich the binding from context_sources when the caller didn't pass
    // the full endpoint identity (typical for UI attach: it only knows
    // the slug + project UUID). If a matching `fold:<slug>` source exists,
    // copy in projectId / url / tokenVar from its config so the row carries
    // a complete robust binding from this point on.
    if (nextSlug) {
      try {
        const { getSource } = await import("../../context-sources/service.js");
        const source = getSource(`fold:${nextSlug}`);
        if (source) {
          const cfg = source.config as { projectId?: string; url?: string; tokenVar?: string };
          if (!nextId && cfg.projectId) {
            nextId = cfg.projectId;
          }
          if (!nextUrl && cfg.url) {
            nextUrl = cfg.url;
          }
          if (!nextTokenVar && cfg.tokenVar) {
            nextTokenVar = cfg.tokenVar;
          }
        }
      } catch {
        // Best-effort enrichment; missing context_sources is non-fatal here.
      }
    }

    try {
      registerMemorySystem({
        slug: p.slug,
        workspace_path: row.workspace_path,
        system_root: row.system_root,
        fold_project: nextSlug,
        fold_project_id: nextId,
        fold_endpoint_url: nextUrl,
        fold_token_var: nextTokenVar,
        is_legacy_engram: row.is_legacy_engram,
      });
      const updated = getMemorySystem(p.slug);
      emitMemorySystemsUpdated(p.slug, {
        action: "set_fold_project",
        fold_project: nextSlug,
        fold_project_id: nextId,
      });
      console.log(
        `[memory-systems] set_fold_project slug=${p.slug} fold_project=${nextSlug} project_id=${nextId} url=${nextUrl}`,
      );
      respond(true, { ok: true, system: updated });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to set fold_project" });
    }
  },

  // --- Fold binding health for one system (fix RC-E: the raw row can't say
  //     live/stale/dead/half-bound, so the UI rendered a slug pill for a
  //     corpse). Read-only; live fold call per request — the UI fetches it
  //     for the open detail page only, never for the list. ---
  "memory_systems.fold_status": async ({ params, respond }: any) => {
    const { slug } = (params ?? {}) as { slug?: string };
    if (!slug) {
      respond(false, { error: "missing slug" });
      return;
    }
    try {
      const { getMemorySystemFoldStatus } = await import("../../knowledge/fold-manager.js");
      const status = await getMemorySystemFoldStatus(slug);
      if (!status) {
        respond(false, { error: `memory system not found: ${slug}` });
        return;
      }
      let runtime_id: string | null = null;
      let runtime_health: unknown = null;
      try {
        const runtime = await getFoldRuntimeService().runtimeForMemory(slug);
        runtime_id = runtime.runtime_id;
        runtime_health = (await getFoldRuntimeService().health([runtime.runtime_id])).items[0] ?? null;
      } catch (runtimeError) {
        runtime_health = {
          ok: false,
          error: memoryFoldRpcError(runtimeError),
        };
      }
      // The unindexed block is read from the sweep's cache, never fetched: this
      // handler already makes live Fold calls for the binding verdict and the
      // runtime health, and a page poll must not add a third round trip per
      // source (operator, 2026-09-12).
      const unindexedEntry =
        (runtime_id ? readFoldUnindexedEntry(runtime_id) : null) ??
        findFoldUnindexedEntryByProject(status.fold_project_id ?? status.fold_project);
      respond(true, {
        status,
        runtime_id,
        runtime_health,
        unindexed: unindexedEntry ? { runtime_id: unindexedEntry.runtimeId, ...unindexedEntry.block } : null,
      });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to get fold status" });
    }
  },

  "memory_systems.fold_usage": async ({ params, respond }: any) => {
    const slug = typeof params?.slug === "string" ? params.slug.trim() : "";
    if (!slug) {
      respond(false, { error: "slug_required", message: "slug is required" });
      return;
    }
    const range = params?.range;
    if (range !== undefined && range !== "24h" && range !== "7d") {
      respond(false, { error: "invalid_range", message: "range must be 24h or 7d" });
      return;
    }
    try {
      const runtime = await getFoldRuntimeService().runtimeForMemory(slug);
      const result = await getFoldRuntimeService().usage({
        runtime_ids: [runtime.runtime_id],
        ...(range ? { range } : {}),
      });
      respond(true, {
        runtime_id: runtime.runtime_id,
        item: result.items[0],
        usage: result.items[0]?.usage ?? null,
        aggregate: result.aggregate,
      });
    } catch (error) {
      log.warn(`[memory_systems.fold_usage] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, memoryFoldRpcError(error));
    }
  },

  "memory_systems.fold_pause": async ({ params, respond, context }: any) => {
    const slug = typeof params?.slug === "string" ? params.slug.trim() : "";
    if (!slug) {
      respond(false, { error: "slug_required", message: "slug is required" });
      return;
    }
    if (
      Object.prototype.hasOwnProperty.call(params ?? {}, "until") &&
      params.until !== null &&
      typeof params.until !== "string"
    ) {
      respond(false, { error: "invalid_until", message: "until must be an RFC 3339 timestamp or null" });
      return;
    }
    try {
      const runtime = await getFoldRuntimeService().runtimeForMemory(slug);
      const result = await getFoldRuntimeService().pause({
        runtime_ids: [runtime.runtime_id],
        ...(Object.prototype.hasOwnProperty.call(params ?? {}, "until")
          ? { until: params.until as string | null }
          : {}),
      });
      context?.broadcast?.("fold.runtime.updated", { action: "pause", runtime_id: runtime.runtime_id });
      emitMemorySystemsUpdated(slug, { action: "fold_pause" });
      respond(true, {
        runtime_id: runtime.runtime_id,
        item: result.items[0],
        totals: result.totals,
      });
    } catch (error) {
      log.warn(`[memory_systems.fold_pause] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, memoryFoldRpcError(error));
    }
  },

  "memory_systems.fold_resume": async ({ params, respond, context }: any) => {
    const slug = typeof params?.slug === "string" ? params.slug.trim() : "";
    if (!slug) {
      respond(false, { error: "slug_required", message: "slug is required" });
      return;
    }
    try {
      const runtime = await getFoldRuntimeService().runtimeForMemory(slug);
      const result = await getFoldRuntimeService().resume({
        runtime_ids: [runtime.runtime_id],
      });
      context?.broadcast?.("fold.runtime.updated", { action: "resume", runtime_id: runtime.runtime_id });
      emitMemorySystemsUpdated(slug, { action: "fold_resume" });
      respond(true, {
        runtime_id: runtime.runtime_id,
        item: result.items[0],
        totals: result.totals,
      });
    } catch (error) {
      log.warn(`[memory_systems.fold_resume] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, memoryFoldRpcError(error));
    }
  },

  "memory_systems.fold_reindex": async ({ params, respond, context }: any) => {
    const slug = typeof params?.slug === "string" ? params.slug.trim() : "";
    if (!slug) {
      respond(false, { error: "slug_required", message: "slug is required" });
      return;
    }
    try {
      const runtime = await getFoldRuntimeService().runtimeForMemory(slug);
      const result = await getFoldRuntimeService().reindex({
        runtime_id: runtime.runtime_id,
        force: params?.force === true,
        confirm_full_reindex: params?.confirm_full_reindex === true,
      });
      context?.broadcast?.("fold.runtime.updated", { action: "reindex", runtime_id: runtime.runtime_id });
      emitMemorySystemsUpdated(slug, { action: "fold_reindex" });
      respond(true, result);
    } catch (error) {
      log.warn(`[memory_systems.fold_reindex] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, memoryFoldRpcError(error));
    }
  },

  // --- Repair/attach the Fold binding (the UI "Repair binding" button).
  //     Wraps the verify-and-heal attach (stale root → relocate; dead
  //     project → replace; half-binding → row repair; shared/adoptable
  //     roots → adopt) and then triggers + verifies initial indexing. ---
  "memory_systems.attach_fold": async ({ params, respond }: any) => {
    const { slug } = (params ?? {}) as { slug?: string };
    if (!slug) {
      respond(false, { error: "missing slug" });
      return;
    }
    try {
      const row = getMemorySystem(slug);
      if (!row) {
        respond(false, { error: `memory system not found: ${slug}` });
        return;
      }
      const { attachFoldToMemorySystem, ensureMemorySystemIndexed, getMemorySystemFoldStatus } =
        await import("../../knowledge/fold-manager.js");
      const project = await attachFoldToMemorySystem(slug);
      if (!project) {
        respond(false, {
          error: "attach_failed",
          message: `Fold attach for "${slug}" did not complete — Fold may not be configured on this install.`,
        });
        return;
      }
      const indexing = await ensureMemorySystemIndexed(slug, { poll: true, timeoutMs: 15_000 });
      const status = await getMemorySystemFoldStatus(slug);
      log.info(
        `[memory-systems] attach_fold slug=${slug} project=${project.slug} (${project.id}) indexing=${indexing.status}`,
      );
      emitMemorySystemsUpdated(slug, { action: "attach_fold" });
      respond(true, { ok: true, system: getMemorySystem(slug), status, indexing });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to attach fold" });
    }
  },

  // --- UI-facing context search (wraps the agent-side tool's handleSearch
  //     and returns the same markdown the LLM would see). Used by the
  //     Memories page per-memory Search tab, and by `memory_search` on /mcp.
  //
  //     Fold-only on purpose: the goal is to test what's recallable from
  //     the Memory Spaces themselves, not to surface unrelated FTS5 / skills /
  //     flow hits. We force every non-Fold provider to 0 results and pin
  //     `sources` to each memory's `fold:<project>` source. A named memory
  //     with no Fold project attached is refused so the UI can prompt the
  //     operator to attach one.
  //
  //     With `slug`, that one Memory Space. Without it, every Memory Space with
  //     a Fold binding, each searched on its own and merged by score (at most
  //     MAX_SEARCH_SOURCES of them; the rest are named in `skipped_spaces`).
  //     `format: "hits"` answers the hits alone, without `text` or
  //     `indexed_root`, which carry absolute host paths. Outside the original
  //     call (a slug and no format, which the Memories page makes and which is
  //     answered exactly as before), every hit carries its `space`, because its
  //     `file_path` is relative to that space's own root, and a refusal carries
  //     an MCP error code. ---
  "memory_systems.context_search": async ({ params, respond }) => {
    const p = params as { query?: unknown; agent_id?: unknown; slug?: unknown; limit?: unknown; format?: unknown };
    const slug = typeof p.slug === "string" && p.slug.length > 0 ? p.slug : undefined;
    const hitsOnly = p.format === "hits";
    const originalCall = slug !== undefined && p.format === undefined;
    const refuse = (refusal: MemorySearchRefusal, original?: unknown) => {
      respond(
        false,
        originalCall && original !== undefined ? original : { error: refusal.code, message: refusal.message },
      );
    };
    if (p.format !== undefined && !hitsOnly) {
      refuse({
        code: "invalid_argument",
        message: `format must be "hits" or omitted (got: ${JSON.stringify(p.format)})`,
      });
      return;
    }
    const query = typeof p.query === "string" ? p.query : "";
    if (!query) {
      refuse({ code: "invalid_argument", message: "query is required" }, { error: "query is required" });
      return;
    }
    const limit =
      typeof p.limit === "number" && Number.isFinite(p.limit) && p.limit >= 1 ? Math.floor(p.limit) : undefined;
    const agentId = typeof p.agent_id === "string" && p.agent_id ? p.agent_id : "main";
    try {
      const { handleSearchWithHits } = await import("../../search/context-search.js");
      let spaces: SearchableMemorySpace[];
      let skipped: string[] = [];
      const unsearched: string[] = [];
      if (slug !== undefined) {
        const resolved = await resolveSearchableMemorySpace(slug);
        if (!resolved.ok) {
          refuse(resolved.refusal, resolved.original);
          return;
        }
        if (originalCall) {
          const { text, hits } = await searchMemorySpace(handleSearchWithHits, resolved.space, query, limit, agentId);
          // `hits` carries the same results structured (file_path, line_start/
          // line_end, sections) so the UI can build deep links instead of parsing
          // the markdown; `indexed_root` is the absolute root those file_paths are
          // relative to. Additive: existing consumers keep reading `text`.
          let indexedRoot: string | null = null;
          try {
            const { indexedRootForSystem } = await import("../../knowledge/sandbox-memory-search.js");
            indexedRoot = indexedRootForSystem(resolved.space.row);
          } catch {
            /* best-effort -- links degrade, text/hits still work */
          }
          respond(true, { ok: true, text, hits, indexed_root: indexedRoot });
          return;
        }
        spaces = [resolved.space];
      } else {
        const [{ listSources, resolveMemorySystemFoldSourceId }, { MAX_SEARCH_SOURCES }] = await Promise.all([
          import("../../context-sources/service.js"),
          import("../../search/context-search-scope.js"),
        ]);
        const sources = listSources();
        const searchable: SearchableMemorySpace[] = [];
        for (const row of listInstanceMemorySpaces().map((space) => space.system)) {
          if (!row.fold_project && !row.fold_project_id) {
            continue;
          }
          const sourceId = resolveMemorySystemFoldSourceId(row, sources);
          if (sourceId) {
            searchable.push({ row, sourceId });
          } else {
            unsearched.push(row.slug);
          }
        }
        // The same fan-out ceiling context_search keeps, and for the same
        // reason: every space is one Fold search on the shared embedding quota.
        spaces = searchable.slice(0, MAX_SEARCH_SOURCES);
        skipped = searchable.slice(MAX_SEARCH_SOURCES).map(({ row }) => row.slug);
      }

      const settled = await Promise.allSettled(
        spaces.map((space) => searchMemorySpace(handleSearchWithHits, space, query, limit, agentId)),
      );
      const texts: string[] = [];
      const hits: Array<ContextSearchHit & { space: string }> = [];
      for (let i = 0; i < settled.length; i++) {
        const outcome = settled[i];
        const space = spaces[i].row.slug;
        if (outcome.status === "rejected") {
          const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
          log.warn(`[memory-systems] context_search space=${space} not searched: ${reason}`);
          unsearched.push(space);
          continue;
        }
        // A strand that failed answers as an empty list; this is what keeps it
        // from reading as "matched nothing" once the text is dropped.
        if ((outcome.value.unsearchedSourceIds ?? []).length > 0) {
          unsearched.push(space);
        }
        texts.push(outcome.value.text);
        for (const hit of outcome.value.hits) {
          hits.push({ ...hit, space });
        }
      }
      hits.sort(byScoreDescending);
      respond(true, {
        ok: true,
        ...(hitsOnly ? {} : { text: texts.join("\n\n") }),
        hits: hits.slice(0, limit ?? MEMORY_SEARCH_DEFAULT_LIMIT),
        searched_spaces: spaces.map(({ row }) => row.slug),
        ...(skipped.length > 0 ? { skipped_spaces: skipped } : {}),
        ...(unsearched.length > 0 ? { unsearched_spaces: unsearched } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "context_search failed";
      refuse({ code: "unavailable", message }, { message });
    }
  },

  // --- One file under a Memory Space's indexed root, by the path and line
  //     range a search hit gives: `memory_read` on /mcp. The path goes through
  //     the jail boundary the sandbox read uses (`readFileUnderRoot`), so `..`,
  //     an absolute path and a symlink out of the root all answer "not found".
  //     A model reads the text, so it is clipped through truncateForModel. ---
  "memory_systems.read_file": async ({ params, respond }) => {
    const refuse = (code: MemorySearchRefusal["code"], message: string) => {
      respond(false, { error: code, message });
    };
    const slug = typeof params.slug === "string" ? params.slug.trim() : "";
    const relPath = typeof params.path === "string" ? params.path.trim() : "";
    const lines = params.lines;
    if (!slug) {
      refuse("invalid_argument", "slug is required: the Memory Space to read from");
      return;
    }
    if (!relPath) {
      refuse(
        "invalid_argument",
        "path is required: a file path relative to the Memory Space, as a search hit gives it",
      );
      return;
    }
    if (lines !== undefined && (typeof lines !== "string" || !lines.trim())) {
      refuse("invalid_argument", 'lines must look like "120-160" or "120"');
      return;
    }
    try {
      const row = getMemorySystem(slug);
      if (!row) {
        refuse("not_found", `memory system not found: ${slug}`);
        return;
      }
      const { DEFAULT_WINDOW_BYTES, MAX_OVERRIDE_WINDOW_BYTES, indexedRootForSystem, readFileUnderRoot } =
        await import("../../knowledge/sandbox-memory-search.js");
      // The whole span asked for in one read, up to the hard ceiling, so the
      // clip below is the one cut and can say how long the original was.
      const read = await readFileUnderRoot(
        indexedRootForSystem(row),
        relPath,
        typeof lines === "string"
          ? { lines, allow_large: true }
          : { length: MAX_OVERRIDE_WINDOW_BYTES, allow_large: true },
      );
      if (!read.ok) {
        if (read.error === "bad_lines" || read.error === "bad_params") {
          refuse("invalid_argument", read.message);
        } else if (read.error === "root_missing") {
          refuse("unavailable", `Memory Space "${slug}" has no files where its index expects them (tell the operator)`);
        } else {
          // Every other refusal is a path that is not a readable file under this
          // space's root, one that escapes it included, and they all answer
          // alike so nothing is confirmed about what lies outside.
          refuse("not_found", `no such file in Memory Space "${slug}": ${relPath}`);
        }
        return;
      }
      const { file } = read;
      const content = truncateForModel(file.content, DEFAULT_WINDOW_BYTES, {
        what: "excerpt",
        howToGetTheRest: "Ask for a narrower line range to read the rest.",
      });
      // Without an end line the caller asked for the rest of the file, so a
      // window that stops before the end is a cut too.
      const windowStopsShort = "trimmed" in file && file.trimmed && file.line_end == null;
      respond(true, {
        ok: true,
        space: row.slug,
        path: file.path,
        ...(file.line_start != null ? { line_start: file.line_start } : {}),
        ...(file.line_end != null ? { line_end: file.line_end } : {}),
        total_size: file.total_size,
        encoding: "encoding" in file ? file.encoding : "utf8",
        content,
        truncated: content !== file.content || read.spanCut || windowStopsShort,
        ...(file.note ? { note: file.note } : {}),
      });
    } catch (err) {
      refuse("unavailable", err instanceof Error ? err.message : "read_file failed");
    }
  },
};
