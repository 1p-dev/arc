import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import {
  applySettingsToRow,
  countInboxFiles,
  deleteMemorySystem,
  findEngramRoot,
  findSleepCandidates,
  getMemorySystem,
  getMemorySystemDetail,
  isLegacyEngramCandidate,
  listMemorySystems,
  readSettings,
  registerMemorySystem,
  releaseSleep,
  scanForMemorySystems,
  updateAccessJson,
  upgradeEngramInline,
  writeSettings,
  type AccessJson,
  type MemorySystemSettings,
} from "../memory-systems.js";
import { clearCurrentSleep, isAnyoneSleeping, runSleepFor, tickOnce } from "../memory-systems-sleep.js";
import { emitMemorySystemsUpdated } from "../events/publishers.js";

/**
 * Register every `memory_systems.*` gateway method. Backs the Memories UI
 * (list / get / update_access / upgrade_engram) and the v0.2.2 update file
 * (register). Scanner-driven background reconciliation lives in the boot
 * sequence, not here.
 */
export function registerMemorySystemsRpcs(api: OpenClawPluginApi): void {
  // --- List ---
  api.registerGatewayMethod("memory_systems.list", async ({ params, respond }: any) => {
    const p = (params ?? {}) as { include_v1_engrams?: boolean; workspace_path?: string };
    try {
      const rows = listMemorySystems();
      const sleeping = isAnyoneSleeping();
      const result: Record<string, unknown> = {
        systems: rows,
        running_slug: sleeping?.slug ?? null,
        running_since: sleeping ? new Date(sleeping.startedAt).toISOString() : null,
      };
      // Optionally surface v1-engram candidates so the UI can show an
      // "Upgrade engram" card. Caller passes a workspace path to scan.
      if (p.include_v1_engrams && p.workspace_path) {
        const root = findEngramRoot(p.workspace_path);
        if (root && isLegacyEngramCandidate(root)) {
          result.v1_engram_candidate = { workspace_path: p.workspace_path, engram_root: root };
        }
      }
      respond(true, result);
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
      respond(true, { system: detail, inbox_count, settings, sleep_running });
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
      writeSettings(row.system_root, p.settings);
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
        const result = await runSleepFor(slug, { slug, reason: "files", inbox_files, minutes_since_last_sleep: null }, logger);
        respond(true, { ok: true, result });
        return;
      }
      // No slug — run one scheduler tick.
      const result = await tickOnce(logger);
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

  // --- Upgrade engram (inline contract-file generation, called by UI button) ---
  api.registerGatewayMethod("memory_systems.upgrade_engram", async ({ params, respond }: any) => {
    const p = (params ?? {}) as { workspace_path?: string; fold_project?: string | null };
    if (!p.workspace_path) { respond(false, { error: "missing workspace_path" }); return; }
    try {
      const engramRoot = findEngramRoot(p.workspace_path);
      if (!engramRoot) {
        respond(false, { error: `no engram folder found in ${p.workspace_path}` });
        return;
      }
      const result = upgradeEngramInline({
        workspace_path: p.workspace_path,
        engram_root: engramRoot,
        fold_project: p.fold_project ?? null,
      });
      emitMemorySystemsUpdated("engram", { action: "upgrade" });
      respond(true, { ok: true, ...result });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to upgrade engram" });
    }
  });

  // --- Update access (toggle r/w/p, edit owners — called by the Access editor) ---
  api.registerGatewayMethod("memory_systems.update_access", async ({ params, respond }: any) => {
    const p = (params ?? {}) as { slug?: string; access?: AccessJson; actor?: string };
    if (!p.slug || !p.access) {
      respond(false, { error: "slug and access are required" });
      return;
    }
    try {
      const row = updateAccessJson(p.slug, p.access, p.actor || "ui");
      emitMemorySystemsUpdated(p.slug, { action: "update_access" });
      respond(true, { ok: true, system: row });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to update access" });
    }
  });

  // --- Delete (operator-initiated; filesystem untouched) ---
  api.registerGatewayMethod("memory_systems.delete", async ({ params, respond }: any) => {
    const { slug } = (params ?? {}) as { slug?: string };
    if (!slug) { respond(false, { error: "missing slug" }); return; }
    try {
      const ok = deleteMemorySystem(slug);
      if (ok) emitMemorySystemsUpdated(slug, { action: "delete" });
      respond(true, { ok });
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
}
