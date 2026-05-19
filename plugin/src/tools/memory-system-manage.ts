/**
 * memory_system_list / get / settings_get / settings_set / sleep_trigger
 *
 * Operator-facing tools for inspecting and managing memory systems from
 * within a chat. The LLM uses these to answer "what memory systems do I
 * have?", show the current sleep cadence, change thresholds, or force a
 * sleep run for diagnostics.
 *
 * These are thin wrappers around the in-process functions in
 * memory-systems.ts + memory-systems-sleep.ts — same logic the gateway
 * RPCs call, just exposed as agent tools.
 */

import * as fs from "fs/promises";
import * as path from "path";

import {
  applySettingsToRow,
  countInboxFiles,
  deleteMemorySystem,
  getMemorySystem,
  getMemorySystemDetail,
  listMemorySystems,
  readSettings,
  releaseSleep,
  writeSettings,
  type MemorySystemSettings,
} from "../memory-systems.js";
import { clearCurrentSleep, isAnyoneSleeping, runSleepFor } from "../memory-systems-sleep.js";
import { emitMemorySystemsUpdated } from "../events/publishers.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

export function createMemorySystemListTool() {
  return {
    name: "memory_system_list",
    label: "List Memory Systems",
    description:
      "List every memory system registered on this instance. Returns slug, audience, purpose, inbox file count, sleep state (enabled / running / last_sleep_at), and category names. Use to answer 'what memory systems do I have?' or to pick which one to manage.",
    parameters: { type: "object", properties: {} },
    async execute() {
      try {
        const sleeping = isAnyoneSleeping();
        const rows = listMemorySystems().map((r) => ({
          slug: r.slug,
          audience: r.audience,
          purpose: r.purpose,
          system_root: r.system_root,
          inbox_files: countInboxFiles(r.system_root),
          categories: r.categories,
          sleep_enabled: r.sleep_enabled,
          sleep_running: sleeping?.slug === r.slug,
          last_sleep_at: r.last_sleep_at,
          threshold_files: r.threshold_files,
          threshold_minutes: r.threshold_minutes,
          fold_project: r.fold_project,
          is_legacy_engram: r.is_legacy_engram,
        }));
        return ok({ systems: rows, count: rows.length, running_slug: sleeping?.slug ?? null });
      } catch (e: any) {
        return err("list_failed", e?.message ?? String(e));
      }
    },
  };
}

export function createMemorySystemGetTool() {
  return {
    name: "memory_system_get",
    label: "Get Memory System Detail",
    description:
      "Get the full detail of a memory system: its README, READ, WRITE, access.json, settings, and inbox file count. Use to inspect a specific system before making changes or to summarise its current rules.",
    parameters: {
      type: "object",
      required: ["slug"],
      properties: {
        slug: { type: "string", description: "Memory system slug (e.g. 'engram', 'easy-support')." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) return err("invalid_slug", "slug required");
        const detail = getMemorySystemDetail(slug);
        if (!detail) return err("not_found", `memory system not found: ${slug}`);
        const settings = readSettings(detail.system_root);
        const inbox_files = countInboxFiles(detail.system_root);
        return ok({ system: detail, settings, inbox_files });
      } catch (e: any) {
        return err("get_failed", e?.message ?? String(e));
      }
    },
  };
}

export function createMemorySystemSettingsGetTool() {
  return {
    name: "memory_system_settings_get",
    label: "Get Memory System Settings",
    description:
      "Read the on-disk settings.json for a memory system. Currently returns the sleep config (threshold_files, threshold_minutes, enabled). Use when an operator asks 'how often does this sleep?' or before changing thresholds.",
    parameters: {
      type: "object",
      required: ["slug"],
      properties: {
        slug: { type: "string", description: "Memory system slug." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) return err("invalid_slug", "slug required");
        const row = getMemorySystem(slug);
        if (!row) return err("not_found", `memory system not found: ${slug}`);
        const settings = readSettings(row.system_root);
        return ok({ settings, system_root: row.system_root });
      } catch (e: any) {
        return err("get_failed", e?.message ?? String(e));
      }
    },
  };
}

export function createMemorySystemSettingsSetTool() {
  return {
    name: "memory_system_settings_set",
    label: "Set Memory System Settings",
    description:
      "Update the sleep settings for a memory system. Writes settings.json on disk AND syncs the values into the registry row so the scheduler picks them up immediately. Accepts partial updates — fields you omit stay at their current values. Threshold meaning: sleep triggers when inbox file count >= threshold_files OR minutes since last sleep >= threshold_minutes, whichever fires first.",
    parameters: {
      type: "object",
      required: ["slug"],
      properties: {
        slug: { type: "string", description: "Memory system slug." },
        threshold_files: {
          type: "integer",
          description: "Inbox file count that triggers sleep (>= 1). Lower = faster turnaround; higher = larger batches per pass.",
        },
        threshold_minutes: {
          type: "integer",
          description: "Minutes since last sleep that also trigger one (>= 1). Lower = more frequent periodic sweeps; higher = less.",
        },
        enabled: {
          type: "boolean",
          description: "If false, sleep is disabled for this system. The scheduler skips it entirely.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) return err("invalid_slug", "slug required");
        const row = getMemorySystem(slug);
        if (!row) return err("not_found", `memory system not found: ${slug}`);
        const current = readSettings(row.system_root);
        const next: MemorySystemSettings = {
          sleep: {
            threshold_files: typeof params.threshold_files === "number" ? Math.max(1, Math.floor(params.threshold_files)) : current.sleep.threshold_files,
            threshold_minutes: typeof params.threshold_minutes === "number" ? Math.max(1, Math.floor(params.threshold_minutes)) : current.sleep.threshold_minutes,
            enabled: typeof params.enabled === "boolean" ? params.enabled : current.sleep.enabled,
          },
        };
        writeSettings(row.system_root, next);
        applySettingsToRow(slug);
        emitMemorySystemsUpdated(slug, { action: "settings_set" });
        return ok({ settings: next, message: `Updated sleep settings for "${slug}".` });
      } catch (e: any) {
        return err("set_failed", e?.message ?? String(e));
      }
    },
  };
}

export function createMemorySystemDeleteTool() {
  return {
    name: "memory_system_delete",
    label: "Delete Memory System",
    description:
      "Remove a memory system. Two modes: (1) default — unregister only: drops the registry row, leaves the on-disk folder in place. The operator can re-register it later or clean up manually. (2) `trash: true` — also moves <root>/ to <workspace>/.trash/memory-systems/<slug>-<timestamp>/ as a safety net (recoverable; the operator can purge .trash/ separately). Never hard-deletes files. Always confirm with the operator BEFORE calling this — it's destructive. The operator may explicitly say 'delete X' or 'remove X'; never infer the intent.",
    parameters: {
      type: "object",
      required: ["slug"],
      properties: {
        slug: { type: "string", description: "Memory system slug to delete." },
        trash: {
          type: "boolean",
          description: "Default false (unregister only). Set true to also move the on-disk folder to <workspace>/.trash/memory-systems/<slug>-<timestamp>/. Recoverable. Use this when the operator says 'remove the files too' or 'I won't need it back' but still wants safety.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) return err("invalid_slug", "slug required");
        const row = getMemorySystem(slug);
        if (!row) return err("not_found", `memory system not found: ${slug}`);
        const trash = params.trash === true;

        let trashed_to: string | null = null;
        if (trash) {
          try {
            const ts = new Date().toISOString().replace(/[:.]/g, "-");
            const trashRoot = path.join(row.workspace_path, ".trash", "memory-systems");
            const dest = path.join(trashRoot, `${slug}-${ts}`);
            await fs.mkdir(trashRoot, { recursive: true });
            await fs.rename(row.system_root, dest);
            trashed_to = dest;
          } catch (e: any) {
            return err("trash_failed", `failed to move ${row.system_root} to trash: ${e?.message ?? e}`);
          }
        }

        const removed = deleteMemorySystem(slug);
        if (removed) emitMemorySystemsUpdated(slug, { action: "delete", trashed_to });
        return ok({
          slug,
          unregistered: removed,
          trashed_to,
          message: trashed_to
            ? `"${slug}" unregistered. Files moved to ${trashed_to} (recoverable until .trash/ is purged).`
            : `"${slug}" unregistered. On-disk folder left in place at ${row.system_root}.`,
        });
      } catch (e: any) {
        return err("delete_failed", e?.message ?? String(e));
      }
    },
  };
}

export function createMemorySystemSleepCompleteTool() {
  return {
    name: "memory_system_sleep_complete",
    label: "Complete Memory System Sleep",
    description:
      "Called by the engram agent when it's finished a sleep run. Releases the global sleep lock, bumps last_sleep_at, appends the summary to <root>/system/sleep-log.md, and emits an updated event so the UI refreshes. Pass the slug and a structured summary (counts of files processed/remaining + a short notes string).",
    parameters: {
      type: "object",
      required: ["slug"],
      properties: {
        slug: { type: "string", description: "Memory system slug just consolidated." },
        summary: {
          type: "object",
          description: "Optional structured summary of the sleep run: { processed, remaining, created_files, merged_files, notes }.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) return err("invalid_slug", "slug required");
        const row = getMemorySystem(slug);
        if (!row) return err("not_found", `memory system not found: ${slug}`);
        const summary = (params.summary && typeof params.summary === "object" ? params.summary : undefined) as Record<string, unknown> | undefined;
        releaseSleep(slug, summary);
        clearCurrentSleep(slug);
        emitMemorySystemsUpdated(slug, { action: "sleep_finished", summary });
        return ok({ message: `Sleep marked complete for "${slug}"; last_sleep_at bumped, concurrency gate released.` });
      } catch (e: any) {
        return err("complete_failed", e?.message ?? String(e));
      }
    },
  };
}

export function createMemorySystemSleepTriggerTool() {
  return {
    name: "memory_system_sleep_trigger",
    label: "Trigger Memory System Sleep",
    description:
      "Force a sleep / consolidation pass on a memory system NOW, regardless of thresholds. Useful for diagnostics or when the operator says 'sweep this'. Returns the result (completed / skipped / failed) and inbox count at the time. Only one sleep runs at a time across all systems.",
    parameters: {
      type: "object",
      required: ["slug"],
      properties: {
        slug: { type: "string", description: "Memory system slug to sweep." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) return err("invalid_slug", "slug required");
        const row = getMemorySystem(slug);
        if (!row) return err("not_found", `memory system not found: ${slug}`);
        const inbox_files = countInboxFiles(row.system_root);
        const logger = { info: (m: string) => console.log(m), warn: (m: string) => console.warn(m) };
        const result = await runSleepFor(
          slug,
          { slug, reason: "files", inbox_files, minutes_since_last_sleep: null },
          logger,
        );
        return ok({ result });
      } catch (e: any) {
        return err("sleep_failed", e?.message ?? String(e));
      }
    },
  };
}
