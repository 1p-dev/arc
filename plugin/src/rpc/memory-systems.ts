import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import {
  applySettingsToRow,
  countInboxFiles,
  deleteMemorySystem,
  findSleepCandidates,
  getMemorySystem,
  getMemorySystemDetail,
  listMemorySystems,
  listTrashedMemorySystems,
  parseAccessJson,
  readSettings,
  registerMemorySystem,
  releaseSleep,
  resolveTrashedMemorySystemPath,
  scanForMemorySystems,
  setMemorySystemTitle,
  updateAccessJson,
  writeSettings,
  type AccessJson,
  type MemorySystemSettings,
} from "../memory-systems.js";
import { clearCurrentSleep, isAnyoneSleeping, runSleepFor, tickOnce } from "../memory-systems-sleep.js";
import { emitMemorySystemsUpdated } from "../events/publishers.js";
import {
  getGlobalMemoryAccess,
  listGlobalMemoryAccesses,
  setGlobalMemoryAccess,
} from "../memory-connections.js";
import { validateLegacyMemoryAccessUpdate } from "../memory-system-access.js";

/**
 * Register every `memory_systems.*` gateway method. Backs the Memories UI
 * (list / get / update_access) and the v0.2.2 update prompt (register).
 * Scanner-driven background reconciliation lives in the boot sequence,
 * not here.
 */

function trimOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

export function registerMemorySystemsRpcs(api: OpenClawPluginApi): void {
  // --- List ---
  api.registerGatewayMethod("memory_systems.list", async ({ respond }: any) => {
    try {
      const globalAccessByMemory = listGlobalMemoryAccesses();
      const rows = listMemorySystems().map((row) => ({
        ...row,
        global_access: row.space_kind === "shared"
          ? globalAccessByMemory.get(row.slug) ?? {
              enabled: false,
              linkPolicy: "use" as const,
            }
          : { enabled: false, linkPolicy: "use" as const },
      }));
      const sleeping = isAnyoneSleeping();
      respond(true, {
        systems: rows,
        running_slug: sleeping?.slug ?? null,
        running_since: sleeping ? new Date(sleeping.startedAt).toISOString() : null,
        running_session_key: sleeping?.sessionKey ?? null,
      });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to list memory systems" });
    }
  });

  // --- Get (with file contents for detail view) ---
  api.registerGatewayMethod("memory_systems.get", async ({ params, respond }: any) => {
    const { slug } = (params ?? {}) as { slug?: string };
    if (!slug) { respond(false, { error: "missing slug" }); return; }
    try {
      const detail = getMemorySystemDetail(slug);
      if (!detail) { respond(false, { error: `memory system not found: ${slug}` }); return; }
      // Enrich with the on-disk inbox file count + settings + current
      // sleep flag (UI shows the "Sleeping…" indicator from this).
      const inbox_count = countInboxFiles(detail.system_root);
      const settings = readSettings(detail.system_root);
      const sleeping = isAnyoneSleeping();
      const sleep_running = sleeping?.slug === detail.slug;
      const sleep_session_key = sleep_running ? sleeping.sessionKey : null;
      respond(true, { system: detail, inbox_count, settings, sleep_running, sleep_session_key });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to get memory system" });
    }
  });

  // --- Settings get/set ---
  api.registerGatewayMethod("memory_systems.settings_get", async ({ params, respond }: any) => {
    const { slug } = (params ?? {}) as { slug?: string };
    if (!slug) { respond(false, { error: "missing slug" }); return; }
    try {
      const row = getMemorySystem(slug);
      if (!row) { respond(false, { error: `memory system not found: ${slug}` }); return; }
      const settings = readSettings(row.system_root);
      respond(true, { settings });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to read settings" });
    }
  });

  api.registerGatewayMethod("memory_systems.settings_set", async ({ params, respond }: any) => {
    const p = (params ?? {}) as { slug?: string; settings?: MemorySystemSettings };
    if (!p.slug || !p.settings) { respond(false, { error: "slug and settings are required" }); return; }
    try {
      const row = getMemorySystem(p.slug);
      if (!row) { respond(false, { error: `memory system not found: ${p.slug}` }); return; }
      // Preserve zones across a whole-object settings write (the UI editor
      // doesn't touch them) — otherwise a sleep/skill change would clobber a
      // system's custom zone config.
      const current = readSettings(row.system_root);
      const merged: MemorySystemSettings = {
        ...p.settings,
        zones: p.settings.zones ?? current.zones,
        // Identity is platform-owned and must survive older whole-object UI
        // writes that know only about sleep/style/zone settings.
        space_kind: current.space_kind,
        owner_agent_id: current.owner_agent_id,
      };
      writeSettings(row.system_root, merged);
      applySettingsToRow(p.slug);
      emitMemorySystemsUpdated(p.slug, { action: "settings_set" });
      respond(true, { ok: true });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to write settings" });
    }
  });

  // --- Sleep: manual trigger + scheduler probe ---
  api.registerGatewayMethod("memory_systems.sleep_candidates", async ({ respond }: any) => {
    try {
      respond(true, { candidates: findSleepCandidates() });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to list sleep candidates" });
    }
  });

  // --- Sleep: completion callback (called by the engram agent when done) ---
  api.registerGatewayMethod("memory_systems.sleep_complete", async ({ params, respond }: any) => {
    const p = (params ?? {}) as { slug?: string; summary?: Record<string, unknown> };
    if (!p.slug) { respond(false, { error: "missing slug" }); return; }
    try {
      releaseSleep(p.slug, p.summary);     // bump last_sleep_at + write sleep-log.md
      clearCurrentSleep(p.slug);           // release the in-memory concurrency gate
      api.logger.info(`[memory-systems] sleep_complete slug=${p.slug} summary=${p.summary ? JSON.stringify(p.summary) : "(none)"}`);
      emitMemorySystemsUpdated(p.slug, { action: "sleep_finished", summary: p.summary });
      respond(true, { ok: true });
    } catch (err: any) {
      api.logger.warn(`[memory-systems] sleep_complete.failed slug=${p.slug}: ${err?.message ?? err}`);
      respond(false, { message: err?.message ?? "Failed to mark sleep complete" });
    }
  });

  api.registerGatewayMethod("memory_systems.sleep_trigger", async ({ params, respond }: any) => {
    const { slug } = (params ?? {}) as { slug?: string };
    try {
      const logger = (api as any).logger ?? { info: (m: string) => console.log(m), warn: (m: string) => console.warn(m) };
      if (slug) {
        // Force a sleep on this specific system, regardless of thresholds.
        const row = getMemorySystem(slug);
        if (!row) { respond(false, { error: `memory system not found: ${slug}` }); return; }
        const inbox_files = countInboxFiles(row.system_root);
        const result = await runSleepFor(slug, { slug, reason: "files", inbox_files, minutes_since_last_sleep: null }, logger, api);
        respond(true, { ok: true, result });
        return;
      }
      // No slug — run one scheduler tick.
      const result = await tickOnce(logger, api);
      respond(true, { ok: true, result });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to trigger sleep" });
    }
  });

  // --- Register (called by v0.2.2 update + the create-skill once it ships) ---
  api.registerGatewayMethod("memory_systems.register", async ({ params, respond }: any) => {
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
    try {
      const row = registerMemorySystem({
        slug: p.slug,
        workspace_path: p.workspace_path,
        system_root: p.system_root,
        fold_project: p.fold_project ?? null,
        is_legacy_engram: !!p.is_legacy_engram,
      });
      api.logger.info(`[memory-systems] register slug=${p.slug} system_root=${p.system_root} legacy_engram=${!!p.is_legacy_engram}`);
      emitMemorySystemsUpdated(p.slug, { action: "register" });
      respond(true, { ok: true, system: row });
    } catch (err: any) {
      api.logger.warn(`[memory-systems] register.failed slug=${p.slug}: ${err?.message ?? err}`);
      respond(false, { message: err?.message ?? "Failed to register memory system" });
    }
  });

  // --- Update access (toggle r/w/s, edit owners — called by the Access editor) ---
  api.registerGatewayMethod("memory_systems.update_access", async ({ params, respond }: any) => {
    const p = (params ?? {}) as { slug?: string; access?: AccessJson; actor?: string };
    if (!p.slug || !p.access) {
      respond(false, { error: "slug and access are required" });
      return;
    }
    try {
      const current = getMemorySystem(p.slug);
      if (!current) { respond(false, { error: `memory system not found: ${p.slug}` }); return; }
      const validated = parseAccessJson(JSON.stringify(p.access));
      if (!validated.ok) { respond(false, { error: "invalid_access", message: validated.error }); return; }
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
  });

  // --- Explicit global shared-Memory scope ---
  api.registerGatewayMethod("memory_systems.global_access_get", async ({ params, respond }: any) => {
    const slug = trimOrNull((params ?? {}).slug);
    if (!slug) { respond(false, { error: "slug is required" }); return; }
    try {
      respond(true, getGlobalMemoryAccess(slug));
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to read global Memory access" });
    }
  });

  api.registerGatewayMethod("memory_systems.global_access_set", async ({ params, respond }: any) => {
    const p = (params ?? {}) as {
      slug?: unknown;
      enabled?: unknown;
      linkPolicy?: unknown;
      confirmGlobalWrite?: unknown;
    };
    const slug = trimOrNull(p.slug);
    if (!slug || typeof p.enabled !== "boolean") {
      respond(false, { error: "slug and enabled are required" });
      return;
    }
    if (p.linkPolicy !== undefined && p.linkPolicy !== "use" && p.linkPolicy !== "manage") {
      respond(false, { error: "linkPolicy must be use or manage" });
      return;
    }
    try {
      const result = setGlobalMemoryAccess({
        memoryId: slug,
        enabled: p.enabled,
        linkPolicy: p.linkPolicy as "use" | "manage" | undefined,
        confirmGlobalWrite: p.confirmGlobalWrite === true,
      });
      emitMemorySystemsUpdated(slug, { action: "global_access_set", ...result });
      respond(true, result);
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to update global Memory access" });
    }
  });

  // --- Set title (rewrites the README H1, the single source of the title) ---
  api.registerGatewayMethod("memory_systems.set_title", async ({ params, respond }: any) => {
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
  });

  // --- Delete (operator-initiated; default unregisters only, `trash: true`
  //     also moves <root>/ to <workspace>/.trash/memory-systems/<slug>-<ts>/) ---
  api.registerGatewayMethod("memory_systems.delete", async ({ params, respond }: any) => {
    const { slug, trash } = (params ?? {}) as { slug?: string; trash?: boolean };
    if (!slug) { respond(false, { error: "missing slug" }); return; }
    try {
      const { getMemorySystem } = await import("../memory-systems.js");
      const row = getMemorySystem(slug);
      if (!row) { respond(false, { message: `memory system not found: ${slug}` }); return; }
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
      const ok = deleteMemorySystem(slug);
      if (ok) emitMemorySystemsUpdated(slug, { action: "delete", trashed_to });
      respond(true, { ok, trashed_to });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to delete memory system" });
    }
  });

  // --- Scan (operator-triggered reconciliation; also runs on a schedule) ---
  api.registerGatewayMethod("memory_systems.scan", async ({ params, respond }: any) => {
    const p = (params ?? {}) as { workspace_paths?: string[] };
    const paths = Array.isArray(p.workspace_paths) ? p.workspace_paths.filter((x) => typeof x === "string") : [];
    if (paths.length === 0) {
      respond(false, { error: "workspace_paths[] is required" });
      return;
    }
    try {
      const report = scanForMemorySystems(paths);
      if (report.registered.length > 0) emitMemorySystemsUpdated("*", { action: "scan", report });
      respond(true, { ok: true, report });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to scan for memory systems" });
    }
  });

  // --- Trash list (UI-driven; enumerates <ws>/.trash/memory-systems/) ---
  api.registerGatewayMethod("memory_systems.trash_list", async ({ params, respond }: any) => {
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
  });

  // --- Trash purge (permanent delete; rm -rf the trashed directory) ---
  api.registerGatewayMethod("memory_systems.trash_purge", async ({ params, respond }: any) => {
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
  });

  // --- Set the Fold attachment on an existing memory system. Accepts the
  //     full robust binding (slug + UUID + endpoint URL + token-var name).
  //     Passing `fold_project: null` clears the attachment entirely. ---
  api.registerGatewayMethod("memory_systems.set_fold_project", async ({ params, respond }: any) => {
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
        const { getSource } = await import("../context-sources.js");
        const source = getSource(`fold:${nextSlug}`);
        if (source) {
          const cfg = source.config as { projectId?: string; url?: string; tokenVar?: string };
          if (!nextId && cfg.projectId) nextId = cfg.projectId;
          if (!nextUrl && cfg.url) nextUrl = cfg.url;
          if (!nextTokenVar && cfg.tokenVar) nextTokenVar = cfg.tokenVar;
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
      console.log(`[memory-systems] set_fold_project slug=${p.slug} fold_project=${nextSlug} project_id=${nextId} url=${nextUrl}`);
      respond(true, { ok: true, system: updated });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to set fold_project" });
    }
  });

  // --- Fold binding health for one system (fix RC-E: the raw row can't say
  //     live/stale/dead/half-bound, so the UI rendered a slug pill for a
  //     corpse). Read-only; live fold call per request — the UI fetches it
  //     for the open detail page only, never for the list. ---
  api.registerGatewayMethod("memory_systems.fold_status", async ({ params, respond }: any) => {
    const { slug } = (params ?? {}) as { slug?: string };
    if (!slug) { respond(false, { error: "missing slug" }); return; }
    try {
      const { getMemorySystemFoldStatus } = await import("../tools/fold-manager.js");
      const status = await getMemorySystemFoldStatus(slug);
      if (!status) { respond(false, { error: `memory system not found: ${slug}` }); return; }
      respond(true, { status });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to get fold status" });
    }
  });

  // --- Repair/attach the Fold binding (the UI "Repair binding" button).
  //     Wraps the verify-and-heal attach (stale root → relocate; dead
  //     project → replace; half-binding → row repair; shared/adoptable
  //     roots → adopt) and then triggers + verifies initial indexing. ---
  api.registerGatewayMethod("memory_systems.attach_fold", async ({ params, respond }: any) => {
    const { slug } = (params ?? {}) as { slug?: string };
    if (!slug) { respond(false, { error: "missing slug" }); return; }
    try {
      const row = getMemorySystem(slug);
      if (!row) { respond(false, { error: `memory system not found: ${slug}` }); return; }
      const { attachFoldToMemorySystem, ensureMemorySystemIndexed, getMemorySystemFoldStatus } = await import("../tools/fold-manager.js");
      const project = await attachFoldToMemorySystem(slug);
      if (!project) {
        respond(false, { error: "attach_failed", message: `Fold attach for "${slug}" did not complete — Fold may not be configured on this install.` });
        return;
      }
      const indexing = await ensureMemorySystemIndexed(slug, { poll: true, timeoutMs: 15_000 });
      const status = await getMemorySystemFoldStatus(slug);
      api.logger.info(`[memory-systems] attach_fold slug=${slug} project=${project.slug} (${project.id}) indexing=${indexing.status}`);
      emitMemorySystemsUpdated(slug, { action: "attach_fold" });
      respond(true, { ok: true, system: getMemorySystem(slug), status, indexing });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to attach fold" });
    }
  });

  // --- UI-facing context search (wraps the agent-side tool's handleSearch
  //     and returns the same markdown the LLM would see). Used by the
  //     Memories page per-memory Search tab.
  //
  //     Fold-only on purpose: the goal is to test what's recallable from
  //     this specific memory bank, not to surface unrelated FTS5 / skills /
  //     flow hits. We force every non-Fold provider to 0 results and pin
  //     `sources` to the memory's `fold:<project>` source. If the memory
  //     has no Fold project attached, refuse the call so the UI can prompt
  //     the operator to attach one. ---
  api.registerGatewayMethod("memory_systems.context_search", async ({ params, respond }: any) => {
    const p = (params ?? {}) as {
      query?: string;
      agent_id?: string;
      slug?: string;
      limit?: number;
    };
    if (!p.query) {
      respond(false, { error: "query is required" });
      return;
    }
    if (!p.slug) {
      respond(false, { error: "slug is required (per-memory search only)" });
      return;
    }
    const row = getMemorySystem(p.slug);
    if (!row) {
      respond(false, { message: `memory system not found: ${p.slug}` });
      return;
    }
    if (!row.fold_project && !row.fold_project_id) {
      respond(false, {
        error: "no_fold_project",
        message: `"${p.slug}" has no Fold project attached. Attach one before testing search against this memory.`,
      });
      return;
    }
    try {
      const { listSources, getSource } = await import("../context-sources.js");
      // Resolution order:
      //  1. UUID (immutable) — survives slug renames.
      //  2. Slug fallback — works for older attachments that don't carry the
      //     UUID yet, and for cases where the source row was rebuilt with a
      //     matching slug.
      let sourceId: string | null = null;
      if (row.fold_project_id) {
        for (const s of listSources()) {
          if (s.type !== "fold") continue;
          const cfg = s.config as { projectId?: string };
          if (cfg.projectId === row.fold_project_id) {
            sourceId = s.id;
            break;
          }
        }
      }
      if (!sourceId && row.fold_project) {
        const direct = getSource(`fold:${row.fold_project}`);
        if (direct) sourceId = direct.id;
      }
      if (!sourceId) {
        respond(false, {
          error: "fold_source_unresolved",
          message: `Couldn't resolve a Fold source for "${p.slug}" (project_id=${row.fold_project_id ?? "—"}, slug=${row.fold_project ?? "—"}). The endpoint may be unreachable, the project deleted, or the source list out of sync. Re-attach the project from the UI to refresh the binding.`,
        });
        return;
      }
      const { handleSearchWithHits } = await import("../tools/context-search.js");
      const { text, hits } = await handleSearchWithHits(p.agent_id || "main", {
        query: p.query,
        limit: p.limit,
        sources: [sourceId],
        providers: { fold: p.limit ?? 10, fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, forge_templates: 0 },
      }, undefined, undefined, { kind: "operator_memory", sourceId });
      // `hits` carries the same results structured (file_path, line_start/
      // line_end, sections) so the UI can build deep links instead of parsing
      // the markdown; `indexed_root` is the absolute root those file_paths are
      // relative to. Additive: existing consumers keep reading `text`.
      let indexedRoot: string | null = null;
      try {
        const { indexedRootForSystem } = await import("../tools/sandbox-memory-search.js");
        indexedRoot = indexedRootForSystem(row);
      } catch {
        /* best-effort -- links degrade, text/hits still work */
      }
      respond(true, { ok: true, text, hits, indexed_root: indexedRoot });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "context_search failed" });
    }
  });
}
