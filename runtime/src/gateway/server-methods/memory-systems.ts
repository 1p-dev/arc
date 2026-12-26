import { legacyFoldTag } from "../../canon/memory-space-ref-legacy.js";
import {
  deleteCoordinatedMemory,
  readCoordinatedMemoryState,
  readCoordinatedMemoryStates,
  readCoordinatedMemorySettings,
  triggerCoordinatedSleep,
  writeCoordinatedMemorySettings,
} from "../../engram/coordinator-bridge.js";
import { emitMemorySystemsUpdated } from "../../infra/domain-events/publishers.js";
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
  updateAccessJson,
  type AccessJson,
  type MemorySystemSettings,
} from "../../knowledge/memory-systems.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getGlobalMemoryAccess,
  listGlobalMemoryAccesses,
  setGlobalMemoryAccess,
} from "../../memory-space-registry/attach.js";
import { memorySpaceRef } from "../../memory-space-registry/ref.js";
import { MemorySpaceRefusal } from "../../memory-space-registry/refusal.js";
import { listInstanceMemorySpaces } from "../../memory-space-registry/registry.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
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

export const memorySystemsHandlers: GatewayRequestHandlers = {
  // --- List ---
  "memory_systems.list": async ({ respond }: any) => {
    try {
      const globalAccessByMemory = listGlobalMemoryAccesses();
      // The instance's own spaces, as the one registry of memory spaces lists them.
      const spaces = listInstanceMemorySpaces();
      const registered = spaces.map((space) => space.system);
      // Each space's ref, the name every output gives it (Frank, 2026-11-20); absent with no public origin.
      const refOf = new Map(spaces.map((space) => [space.slug, memorySpaceRef(space)] as const));
      const coordinated = await readCoordinatedMemoryStates(registered.map((row) => row.slug));
      const rows = registered.map((row) => {
        const { settings, coordinator, queue } = coordinated.get(row.slug)!;
        const sleepRunning = queue?.status === "launching" || queue?.status === "running";
        const ref = refOf.get(row.slug);
        return {
          ...row,
          ...(ref ? { ref } : {}),
          sleep_enabled: settings.sleep.enabled,
          threshold_files: settings.sleep.threshold_files,
          threshold_minutes: settings.sleep.threshold_minutes,
          last_sleep_at: coordinator.lastSleepAt,
          last_sleep_started_at: coordinator.lastStartedAt,
          sleep_fault_at: coordinator.faultAt,
          sleep_fault_reason: coordinator.faultReason,
          sleep_fault_scope: coordinator.faultScope,
          sleep_fault_permanence: coordinator.faultPermanence,
          sleep_fault_category: coordinator.faultCategory,
          sleep_fault_code: coordinator.faultCode,
          sleep_cooldown_until: coordinator.cooldownUntil,
          sleep_held_back_notes: coordinator.heldBackNotes,
          sleep_disabled_by_fault: coordinator.sleepDisabledByFault,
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
          sleep_fault_scope: coordinator.faultScope,
          sleep_fault_permanence: coordinator.faultPermanence,
          sleep_fault_category: coordinator.faultCategory,
          sleep_fault_code: coordinator.faultCode,
          sleep_cooldown_until: coordinator.cooldownUntil,
          sleep_held_back_notes: coordinator.heldBackNotes,
          sleep_disabled_by_fault: coordinator.sleepDisabledByFault,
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

  "memory_systems.settings_set": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may update memory system settings." });
      return;
    }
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
      // A link at system/settings.json or system/ comes back with its own code and step.
      respond(
        false,
        err instanceof MemorySpaceRefusal
          ? { error: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) }
          : { message: err?.message ?? "Failed to write settings" },
      );
    }
  },

  "memory_systems.sleep_trigger": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may trigger memory sleep." });
      return;
    }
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
  "memory_systems.register": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may register memory systems." });
      return;
    }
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
  "memory_systems.update_access": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may update memory system access." });
      return;
    }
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
      // A link at a file the edit would write comes back with its own code and step.
      respond(
        false,
        err instanceof MemorySpaceRefusal
          ? { error: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) }
          : { message: err?.message ?? "Failed to update access" },
      );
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

  "memory_systems.global_access_set": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, {
        error: "owner_only",
        message: "Only an owner connection may update global memory system access.",
      });
      return;
    }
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

  // --- Delete (operator-initiated; default unregisters only, `trash: true`
  //     also moves <root>/ to <workspace>/.trash/memory-systems/<slug>-<ts>/) ---
  "memory_systems.delete": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may delete memory systems." });
      return;
    }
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
  "memory_systems.scan": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may scan for memory systems." });
      return;
    }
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
  "memory_systems.trash_purge": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may purge trashed memory systems." });
      return;
    }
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
  "memory_systems.set_fold_project": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may update Fold project links." });
      return;
    }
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
        const source = getSource(legacyFoldTag(nextSlug));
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
      let waiting_for_ai_account = false;
      try {
        const runtime = await getFoldRuntimeService().runtimeForMemory(slug);
        runtime_id = runtime.runtime_id;
        const healthItem = (await getFoldRuntimeService().health([runtime.runtime_id])).items[0] ?? null;
        runtime_health = healthItem;
        if (
          healthItem?.ok === true &&
          healthItem.last_job?.status === "paused" &&
          healthItem.last_job.blockedReason === "provider_unavailable"
        ) {
          const { hasUsableChatModel } = await import("../../knowledge/fold-first-model-reindex.js");
          const hasChatModel = await hasUsableChatModel().catch(() => true);
          waiting_for_ai_account = !hasChatModel;
        }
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
        ...(waiting_for_ai_account ? { waiting_for_ai_account: true } : {}),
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

  "memory_systems.fold_pause": async ({ params, respond, context, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may pause Fold indexing." });
      return;
    }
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

  "memory_systems.fold_resume": async ({ params, respond, context, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may resume Fold indexing." });
      return;
    }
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

  "memory_systems.fold_reindex": async ({ params, respond, context, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may reindex Fold memory spaces." });
      return;
    }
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
  "memory_systems.attach_fold": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may attach Fold memory spaces." });
      return;
    }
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
};
