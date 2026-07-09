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

import { existsSync } from "node:fs";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import {
  applySettingsToRow,
  contractFilesPresent,
  countInboxFiles,
  deleteMemorySystem,
  findSleepCandidates,
  getMemorySystem,
  getMemorySystemDetail,
  listMemorySystems,
  parseAccessJson,
  readSettings,
  registerMemorySystem,
  releaseSleep,
  scanForMemorySystems,
  updateAccessJson,
  writeSettings,
  type AccessJson,
  type AccessJsonAgentEntry,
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

/** Structured log line for every state-changing memory-systems tool call.
 *  Lands in journalctl on mai under the gateway service unit. */
function log(event: string, fields: Record<string, unknown> = {}): void {
  const parts: string[] = [`[memory-systems] ${event}`];
  for (const [k, v] of Object.entries(fields)) parts.push(`${k}=${typeof v === "object" ? JSON.stringify(v) : v}`);
  console.log(parts.join(" "));
}

function logWarn(event: string, fields: Record<string, unknown> = {}): void {
  const parts: string[] = [`[memory-systems] ${event}`];
  for (const [k, v] of Object.entries(fields)) parts.push(`${k}=${typeof v === "object" ? JSON.stringify(v) : v}`);
  console.warn(parts.join(" "));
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
      "Update settings for a memory system. Writes settings.json on disk AND syncs sleep values into the registry row so the scheduler picks them up immediately. Accepts partial updates — fields you omit stay at their current values. Threshold meaning: sleep triggers when inbox file count >= threshold_files OR minutes since last sleep >= threshold_minutes, whichever fires first. The `memory_write_skill` field names a `memory-style-*` skill (e.g. 'memory-style-agent-history', 'memory-style-personal-notebook') that carries the canonical writer protocol — save_memory loads it when surfacing the filing guide. Pass an empty string or null to clear it (fall back to WRITE.md only).",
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
        memory_write_skill: {
          type: ["string", "null"],
          description:
            "Name of a `memory-style-*` skill (e.g. 'memory-style-agent-history'). When set, save_memory pulls the writer protocol from the skill alongside the system's local WRITE.md. Pass an empty string or null to clear (WRITE.md becomes the only source). Omit to leave unchanged.",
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
        let nextSkill = current.memory_write_skill;
        if (Object.prototype.hasOwnProperty.call(params, "memory_write_skill")) {
          const raw = params.memory_write_skill;
          if (raw === null || (typeof raw === "string" && raw.trim() === "")) nextSkill = null;
          else if (typeof raw === "string") nextSkill = raw.trim();
        }
        const next: MemorySystemSettings = {
          sleep: {
            threshold_files: typeof params.threshold_files === "number" ? Math.max(1, Math.floor(params.threshold_files)) : current.sleep.threshold_files,
            threshold_minutes: typeof params.threshold_minutes === "number" ? Math.max(1, Math.floor(params.threshold_minutes)) : current.sleep.threshold_minutes,
            enabled: typeof params.enabled === "boolean" ? params.enabled : current.sleep.enabled,
          },
          memory_write_skill: nextSkill,
          zones: current.zones, // preserve — this tool doesn't edit zones
        };
        writeSettings(row.system_root, next);
        applySettingsToRow(slug);
        log("settings_set", { slug, threshold_files: next.sleep.threshold_files, threshold_minutes: next.sleep.threshold_minutes, enabled: next.sleep.enabled, memory_write_skill: next.memory_write_skill });
        emitMemorySystemsUpdated(slug, { action: "settings_set" });
        return ok({ settings: next, message: `Updated sleep settings for "${slug}".` });
      } catch (e: any) {
        return err("set_failed", e?.message ?? String(e));
      }
    },
  };
}

export function createMemorySystemUpdateAccessTool() {
  return {
    name: "memory_system_update_access",
    label: "Update Memory System Access",
    description:
      "Operator-driven: edit the access.json of a memory system — grant or revoke r/w/s flags per agent, change owners, change audience. r = read, w = write, s = search-default (whether the system is auto-included in that agent's context_search fan-out). Use when the operator says things like 'give voice-bot read access to easy-kb', 'let main write to engram', 'add easy-kb to lena's searches' (set lena's s:true), 'lock everyone else out of mai-personal'. The tool validates the full access shape (audience, agents map, * fallback row required) and writes back to disk + bumps the changelog. Pass the COMPLETE access.json — partial updates aren't supported (read with memory_system_get first if you only know which flag to flip). NOTE: to simply add/remove a system from YOUR OWN search context, use memory_system_search_access instead.",
    parameters: {
      type: "object",
      required: ["slug", "access"],
      properties: {
        slug: { type: "string", description: "Memory system slug." },
        access: {
          type: "object",
          description: "Full access.json object: { audience: 'internal' | 'public', owners: string[], agents: { '*': {r,w,s}, '<agent-id>': {r,w,s}, ... } }. r = read, w = write, s = search-default (auto-include in that agent's context_search). The '*' row is required.",
        },
        actor: {
          type: "string",
          description: "Optional. Who's making the change — recorded in system/changelog.md. Defaults to 'agent'.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) return err("invalid_slug", "slug required");
        if (!params.access || typeof params.access !== "object") return err("invalid_access", "access object required");
        // Validate via the canonical parser
        const validated = parseAccessJson(JSON.stringify(params.access));
        if (!validated.ok) return err("invalid_access", validated.error);
        const actor = typeof params.actor === "string" ? params.actor.trim() : "agent";
        const row = updateAccessJson(slug, validated.value as AccessJson, actor || "agent");
        log("update_access", { slug, actor: actor || "agent", audience: row.audience, agents: Object.keys(row.access_json.agents).length });
        emitMemorySystemsUpdated(slug, { action: "update_access" });
        return ok({ system: row, message: `Access updated for "${slug}" by ${actor || "agent"}.` });
      } catch (e: any) {
        return err("update_failed", e?.message ?? String(e));
      }
    },
  };
}

/**
 * memory_system_search_access — let an agent add/remove a memory system from
 * ITS OWN context_search fan-out (its `s` / search-default flag). Read-gated:
 * an agent may only self-subscribe to an INTERNAL system it can already read
 * (named `r`, the `*` fallback `r`, or ownership). It cannot grant itself new
 * read access, and cannot touch public systems or other agents' rows — those
 * stay operator-driven via memory_system_update_access. The caller id is the
 * AUTHENTICATED agent (closed over at registration), never an LLM-supplied
 * value, so the read-gate can't be spoofed.
 */
export function createMemorySystemSearchAccessTool(agentId: string) {
  return {
    name: "memory_system_search_access",
    label: "Memory Search Subscription",
    description:
      "Add or remove a memory system from YOUR OWN context_search (its `s` / search-default flag). Use when asked to 'add <memory> to your searches' / 'start using <memory>' (include:true) or 'stop searching <memory>' (include:false). Discover systems with memory_system_list first. You can only subscribe to INTERNAL systems you can already read — to gain access to something you can't read, ask the operator. This changes ONLY your own search context; it can't grant access to other agents or to public systems (that's the operator's memory_system_update_access).",
    parameters: {
      type: "object",
      required: ["slug", "include"],
      properties: {
        slug: { type: "string", description: "Memory system slug (from memory_system_list)." },
        include: { type: "boolean", description: "true = add to your search context (s:true); false = remove (s:false)." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) return err("invalid_slug", "slug required");
        if (typeof params.include !== "boolean") return err("invalid_include", "include (boolean) required");
        const include = params.include;
        const row = getMemorySystem(slug);
        if (!row) return err("not_found", `memory system not found: ${slug}`);

        const access = row.access_json;
        const isOwner = access.owners.includes(agentId);
        const star = access.agents["*"];
        const named = access.agents[agentId];
        const canRead = isOwner || named?.r === true || star?.r === true;

        // Read-gate: self-subscribe only to internal systems you can already read.
        if (include) {
          if (row.audience !== "internal") {
            return err("not_internal", `"${slug}" is ${row.audience}; you can only self-subscribe to internal systems. Ask the operator to grant access.`);
          }
          if (!canRead) {
            return err("no_read_access", `"${slug}" exists but you don't have read access — it's owned by another agent. Ask the operator to grant you read access before you can add it to your search; don't report it as missing.`);
          }
        }

        // Write a NAMED override for this agent only. Turning ON materialises the
        // read it already has as an explicit grant; w is preserved.
        const nextEntry: AccessJsonAgentEntry = {
          r: include ? true : (named?.r ?? star?.r ?? false),
          w: named?.w ?? false,
          s: include,
        };
        const nextAccess: AccessJson = {
          ...access,
          agents: { ...access.agents, [agentId]: nextEntry },
        };
        const updated = updateAccessJson(slug, nextAccess, agentId);
        log("search_access", { slug, agent: agentId, include });
        emitMemorySystemsUpdated(slug, { action: "update_access" });
        const note = isOwner && !include
          ? ` (note: you own "${slug}", so it stays in your search regardless)`
          : "";
        return ok({ system: updated, message: `"${slug}" ${include ? "added to" : "removed from"} ${agentId}'s search context${note}.` });
      } catch (e: any) {
        return err("search_access_failed", e?.message ?? String(e));
      }
    },
  };
}

/**
 * memory_system_register — bring an existing on-disk memory system into the
 * registry without scaffolding files. Use this after the LLM has hand-written
 * the contract files (README.md / READ.md / WRITE.md / system/access.json)
 * onto an existing folder (e.g. when upgrading a legacy engram in-place via
 * the 0.2.2 upgrade prompt). For NEW memory systems built from scratch, use
 * memory_system_create — it scaffolds the directory layout AND registers in
 * one call.
 */
export function createMemorySystemRegisterTool() {
  return {
    name: "memory_system_register",
    label: "Register Memory System",
    description:
      "Register an existing on-disk memory system folder so context_search / save_memory / the Memories UI / the sleep scheduler all see it. Requires the four contract files to already exist on disk (README.md, READ.md, WRITE.md at the root + system/access.json — root-level access.json is also tolerated for legacy engrams). Idempotent: re-registering refreshes derived fields without breaking anything. Use this when an LLM has just hand-written contract files onto a legacy engram (per the 0.2.2 upgrade prompt). For NEW memory systems use memory_system_create instead.\n\n**Fold binding**: pass both the slug AND the UUID when you have them — the slug stays human-readable and feeds `fold:<slug>` source IDs; the UUID is the durable identity that survives Fold-side renames. If you only have one, the tool enriches the other from `context_sources`.",
    parameters: {
      type: "object",
      required: ["slug", "workspace_path", "system_root"],
      properties: {
        slug: {
          type: "string",
          description: "Registry slug for the memory system itself (NOT the Fold project slug). Use 'engram' for the workspace's primary internal engram; for other workspaces' engrams use '<agent>-engram' (e.g. 'lena-engram', 'coordinator-engram') because the registry slug is global. For non-engram memory systems use a kebab-case identifier matching the folder name.",
        },
        workspace_path: {
          type: "string",
          description: "Absolute path to the Easy workspace this memory belongs to (e.g. <home>/.openclaw/workspaces/main).",
        },
        system_root: {
          type: "string",
          description: "Absolute path to the memory system folder. Must contain README.md, READ.md, WRITE.md, and access.json (under system/ or at root).",
        },
        fold_project: {
          type: "string",
          description: "Fold project SLUG (e.g. 'agency-agent', 'lena'). This is the human-readable identity that feeds `fold:<slug>` source IDs everywhere else in the system, so prefer storing this. Read from `context_sources.config.slug` matching the workspace's foldProjectId. Null/omit if Fold isn't attached yet.",
        },
        fold_project_id: {
          type: "string",
          description: "Optional companion to `fold_project`: the Fold UUID (e.g. '4c4e01fd-3f1b-40e3-8d99-44d4e1c00e35'). Read from `workspaces.foldProjectId` or `context_sources.config.projectId`. Stored alongside the slug as a fallback identity in case the slug ever gets renamed Fold-side. Either value alone is enough to resolve the source at search time; passing both makes the binding more durable.",
        },
        fold_endpoint_url: {
          type: "string",
          description: "Optional. Fold endpoint URL (e.g. 'https://fold.example.com'). Read from `context_sources.config.url`. Disambiguates multi-endpoint setups. The tool will enrich this from context_sources if you pass slug or UUID without it.",
        },
        fold_token_var: {
          type: "string",
          description: "Optional. Env var name holding the Fold API token (e.g. 'FOLD_TOKEN'). Read from `context_sources.config.tokenVar`. Same enrichment behaviour as fold_endpoint_url.",
        },
        is_legacy_engram: {
          type: "boolean",
          description: "Set true when registering a legacy engram (root-level inbox/concepts/events layout, no memory/ subdir). The Memories UI and sleep agent use this flag to apply legacy-path resolution.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        const wsPath = typeof params.workspace_path === "string" ? params.workspace_path.trim() : "";
        const systemRoot = typeof params.system_root === "string" ? params.system_root.trim() : "";
        if (!slug) return err("invalid_slug", "slug required");
        if (!wsPath) return err("invalid_workspace", "workspace_path required");
        if (!systemRoot) return err("invalid_system_root", "system_root required");
        if (!contractFilesPresent(systemRoot)) {
          return err("contract_files_missing", `Contract files missing at ${systemRoot}. Need README.md, READ.md, WRITE.md, and access.json (at <root>/system/access.json or <root>/access.json). Write those first, then register.`);
        }
        let foldProject = typeof params.fold_project === "string" && params.fold_project ? params.fold_project.trim() : null;
        let foldProjectId = typeof params.fold_project_id === "string" && params.fold_project_id ? params.fold_project_id.trim() : null;
        let foldEndpointUrl = typeof params.fold_endpoint_url === "string" && params.fold_endpoint_url ? params.fold_endpoint_url.trim() : null;
        let foldTokenVar = typeof params.fold_token_var === "string" && params.fold_token_var ? params.fold_token_var.trim() : null;
        const isLegacy = params.is_legacy_engram === true;

        // Enrich the Fold binding from context_sources so the row carries the
        // full identity (slug + UUID + endpoint url + token var) even if the
        // caller only passed one or two of them.
        //
        // Resolution order:
        //   1. If UUID given → find source where config.projectId === UUID
        //      → fill in slug + url + tokenVar from it.
        //   2. Else if slug given → look up `fold:<slug>` directly → fill in
        //      UUID + url + tokenVar from its config.
        // Either path produces a row that survives slug renames AND keeps a
        // readable slug for the `fold:<slug>` source ID derivation.
        if (foldProject || foldProjectId) {
          try {
            const { listSources, getSource } = await import("../context-sources.js");
            type FoldSourceCfg = { slug?: string; projectId?: string; url?: string; tokenVar?: string };
            if (foldProjectId) {
              for (const s of listSources()) {
                if (s.type !== "fold") continue;
                const cfg = s.config as FoldSourceCfg;
                if (cfg.projectId === foldProjectId) {
                  if (!foldProject && cfg.slug) foldProject = cfg.slug;
                  if (!foldEndpointUrl && cfg.url) foldEndpointUrl = cfg.url;
                  if (!foldTokenVar && cfg.tokenVar) foldTokenVar = cfg.tokenVar;
                  break;
                }
              }
            } else if (foldProject) {
              const src = getSource(`fold:${foldProject}`);
              if (src) {
                const cfg = src.config as FoldSourceCfg;
                if (!foldProjectId && cfg.projectId) foldProjectId = cfg.projectId;
                if (!foldEndpointUrl && cfg.url) foldEndpointUrl = cfg.url;
                if (!foldTokenVar && cfg.tokenVar) foldTokenVar = cfg.tokenVar;
              }
            }
          } catch {
            // Best-effort enrichment; context_sources may not be synced yet.
          }
        }

        // Binding fields the caller didn't provide (and enrichment couldn't
        // fill) go through as ABSENT, not null: registerMemorySystem preserves
        // absent fields, so a bare re-register refreshes derived fields
        // without stripping an existing Fold binding — the tool's documented
        // idempotence. Explicit clearing is the set_fold_project RPC's job.
        const row = registerMemorySystem({
          slug,
          workspace_path: wsPath,
          system_root: systemRoot,
          fold_project: foldProject ?? undefined,
          fold_project_id: foldProjectId ?? undefined,
          fold_endpoint_url: foldEndpointUrl ?? undefined,
          fold_token_var: foldTokenVar ?? undefined,
          is_legacy_engram: params.is_legacy_engram === undefined ? undefined : isLegacy,
        });
        log("register", {
          slug,
          system_root: systemRoot,
          workspace: wsPath,
          legacy: isLegacy,
          fold_slug: foldProject,
          fold_uuid: foldProjectId,
        });
        emitMemorySystemsUpdated(slug, { action: "register" });
        return ok({ slug, system_root: systemRoot, is_legacy_engram: isLegacy, row, message: `Registered "${slug}" from ${systemRoot}.` });
      } catch (e: any) {
        return err("register_failed", e?.message ?? String(e));
      }
    },
  };
}

export function createMemorySystemSleepCandidatesTool() {
  return {
    name: "memory_system_sleep_candidates",
    label: "List Sleep Candidates",
    description:
      "List which memory systems are currently eligible for a sleep pass — i.e. their inbox file count has crossed threshold_files OR their minutes_since_last_sleep has crossed threshold_minutes (whichever comes first). Diagnostic — useful when the operator asks 'what's about to be swept?' or 'why hasn't engram slept recently?'. Returns the ranked candidate list as the scheduler sees it.",
    parameters: { type: "object", properties: {} },
    async execute() {
      try {
        const candidates = findSleepCandidates();
        const sleeping = isAnyoneSleeping();
        return ok({
          candidates,
          count: candidates.length,
          currently_sleeping: sleeping?.slug ?? null,
        });
      } catch (e: any) {
        return err("list_failed", e?.message ?? String(e));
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
        log("delete", { slug, unregistered: removed, trashed_to });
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
        log("sleep_complete", { slug, summary: summary ?? null });
        emitMemorySystemsUpdated(slug, { action: "sleep_finished", summary });
        return ok({ message: `Sleep marked complete for "${slug}"; last_sleep_at bumped, concurrency gate released.` });
      } catch (e: any) {
        return err("complete_failed", e?.message ?? String(e));
      }
    },
  };
}

export function createMemorySystemSleepTriggerTool(api?: OpenClawPluginApi | null) {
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
        log("sleep_trigger", { slug, inbox_files });
        const logger = { info: (m: string) => console.log(m), warn: (m: string) => console.warn(m) };
        // Thread the plugin api through so runSleepFor can spawn the engram
        // agent. Without it the run always bails with "no api context for
        // spawn" from the agent-tool surface (#123) -- the RPC path
        // (memory_systems.sleep_trigger) has always passed it.
        const result = await runSleepFor(
          slug,
          { slug, reason: "files", inbox_files, minutes_since_last_sleep: null },
          logger,
          api,
        );
        if (result.status === "failed") {
          logWarn("sleep_trigger.failed", { slug, message: result.message });
        }
        return ok({ result });
      } catch (e: any) {
        return err("sleep_failed", e?.message ?? String(e));
      }
    },
  };
}

/**
 * fold_relocate — move a memory system's Fold project to its new on-disk home
 * WITHOUT a re-index. Used by the `migrate-memory-systems` skill AFTER it has
 * physically moved the system directory. Re-points the existing Fold project at
 * `<new_system_root>/memory/` (metadata-only by default) and carries the
 * registry paths + Fold binding through in one call, so the row keeps its
 * fold_project_id. Never detaches/recreates — that would throw the index away.
 */
export function createFoldRelocateTool() {
  return {
    name: "fold_relocate",
    label: "Relocate Memory System Fold Project",
    description:
      "Move a memory system's Fold project to a new on-disk location WITHOUT re-indexing — preserves every memory, vector and embedding. Call this AFTER you've physically moved the system directory to its new home. It re-points the system's existing Fold project at the new indexed content dir (<new_system_root>/memory/) and updates the registry (workspace_path + system_root) while KEEPING the Fold binding (fold_project_id) — one call, no separate re-register. Default is a metadata-only move (files are at the same relative paths under the new root, so nothing is re-embedded). Set reindex:true ONLY if files may have been added/removed during the move — it runs a cheap incremental reconcile (hash-skips unchanged files), never a full re-embed. If the system has no Fold project yet it errors (fold_not_bound) — attach one at the new location instead; never detach+recreate to move it.",
    parameters: {
      type: "object",
      required: ["slug", "new_system_root"],
      properties: {
        slug: { type: "string", description: "Memory system slug to relocate." },
        new_system_root: {
          type: "string",
          description: "Absolute path to the system's NEW root — the folder you just moved it to. The Fold-indexed content is resolved as <new_system_root>/memory/.",
        },
        new_workspace_path: {
          type: "string",
          description: "Optional. Absolute path to the Easy workspace the system now belongs to (e.g. the shared 'Memory systems' workspace, or an agent's own workspace). Omit to keep the current workspace_path.",
        },
        reindex: {
          type: "boolean",
          description: "Default false (pure metadata move). Set true only if files may have changed during the move — queues a cheap incremental reconcile that hash-skips unchanged files. Never triggers a full re-embed.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        const newSystemRoot = typeof params.new_system_root === "string" ? params.new_system_root.trim() : "";
        if (!slug) return err("invalid_slug", "slug required");
        if (!newSystemRoot) return err("invalid_system_root", "new_system_root required");
        const newWorkspacePath =
          typeof params.new_workspace_path === "string" && params.new_workspace_path.trim()
            ? params.new_workspace_path.trim()
            : undefined;
        const reindex = params.reindex === true;

        const { relocateFoldForMemorySystem } = await import("./fold-manager.js");
        const out = await relocateFoldForMemorySystem({ slug, newSystemRoot, newWorkspacePath, reindex });
        log("fold_relocate", { slug, new_system_root: newSystemRoot, root_path: out.rootPath, reindex, job_id: out.jobId });
        emitMemorySystemsUpdated(slug, { action: "fold_relocate" });
        return ok({
          slug,
          system_root: newSystemRoot,
          root_path: out.rootPath,
          job_id: out.jobId,
          message: `Relocated "${slug}" Fold project to ${out.rootPath}${reindex ? " (incremental reconcile queued)" : " (metadata only — no re-index)"}. Registry paths + Fold binding updated.`,
        });
      } catch (e: any) {
        const msg = e?.message ?? String(e);
        // Map known throw reasons to stable codes so the skill can branch.
        const code =
          /fold_not_configured/.test(msg) ? "fold_not_configured"
          : /memory_system_not_found/.test(msg) ? "not_found"
          : /fold_not_bound/.test(msg) ? "fold_not_bound"
          : /new_root_missing/.test(msg) ? "new_root_missing"
          : "relocate_failed";
        return err(code, msg);
      }
    },
  };
}

/**
 * memory_system_rescan — reconcile the registry from disk. The agent-tool
 * face of the same sweep the Memories UI "Rescan" button runs: re-derives
 * every registered system's title / summary / categories / audience from its
 * contract files (Fold bindings are preserved — registerMemorySystem keeps
 * absent binding fields), then optionally discovers unregistered systems
 * across all known workspaces. Added after the 0.3.53 live run on ai.host.example.com,
 * where the update note said "rescan" and no tool existed to do it.
 */
export function createMemorySystemRescanTool() {
  return {
    name: "memory_system_rescan",
    label: "Rescan Memory Systems",
    description:
      "Reconcile the memory-system registry from disk. For every registered system (or just one, via slug) it re-reads the contract files at the CURRENT system_root and re-derives the cached title (README first heading), summary (## Summary line), categories, audience and access — the same reconcile the Memories page's Rescan button runs. Fold bindings and paths are untouched. Unless a slug is given it also sweeps every known workspace for memory systems that exist on disk but were never registered (engram-shaped and memories/<slug> layouts with contract files present) and registers them. Cheap and idempotent: no files are written, nothing is re-indexed, safe to run repeatedly. Use after editing a README title/summary by hand, after an update pass that touched contract files, or to verify every memory on disk has a registry row.",
    parameters: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          description: "Optional. Rescan only this system (refresh its derived fields from disk). Omit to rescan every registered system AND discover unregistered ones.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const one = typeof params.slug === "string" && params.slug.trim() ? params.slug.trim() : null;
        const rows = one ? [getMemorySystem(one)] : listMemorySystems();
        if (one && !rows[0]) return err("not_found", `memory system not found: ${one}`);

        const refreshed: string[] = [];
        const titles_changed: Array<{ slug: string; from: string | null; to: string | null }> = [];
        const errors: Array<{ slug: string; reason: string }> = [];
        for (const row of rows) {
          if (!row) continue;
          if (!existsSync(row.system_root)) {
            errors.push({ slug: row.slug, reason: `system_root missing on disk: ${row.system_root}` });
            continue;
          }
          try {
            // Bare re-register: refreshes derived fields; binding fields are
            // absent so registerMemorySystem preserves the row's Fold binding.
            const next = registerMemorySystem({
              slug: row.slug,
              workspace_path: row.workspace_path,
              system_root: row.system_root,
            });
            refreshed.push(row.slug);
            if ((next.title ?? null) !== (row.title ?? null)) {
              titles_changed.push({ slug: row.slug, from: row.title ?? null, to: next.title ?? null });
            }
          } catch (e: any) {
            errors.push({ slug: row.slug, reason: e?.message ?? String(e) });
          }
        }

        // Discovery sweep (full rescan only): find on-disk systems with no row.
        let discovered: string[] = [];
        let skipped_v1_engrams: string[] = [];
        let skipped_duplicates: { slug: string; path: string; registered_root: string }[] = [];
        if (!one) {
          const known = new Set(listMemorySystems().map((r) => r.slug));
          const { getDb } = await import("../db.js");
          const wsRows = getDb().prepare("SELECT localPath FROM workspaces").all() as Array<{ localPath: string | null }>;
          const paths = wsRows.map((w) => w.localPath).filter((p): p is string => typeof p === "string" && p.length > 0);
          const report = scanForMemorySystems(paths);
          discovered = report.registered.filter((s) => !known.has(s));
          skipped_v1_engrams = report.skipped_v1_engrams;
          skipped_duplicates = report.skipped_duplicates;
          for (const e of report.errors) errors.push({ slug: e.path, reason: e.reason });
        }

        log("rescan", { scope: one ?? "all", refreshed: refreshed.length, discovered: discovered.length, duplicates: skipped_duplicates.length, errors: errors.length });
        emitMemorySystemsUpdated("*", { action: "scan" });
        return ok({
          refreshed,
          titles_changed,
          discovered,
          ...(skipped_v1_engrams.length ? { skipped_v1_engrams } : {}),
          ...(skipped_duplicates.length ? { skipped_duplicates } : {}),
          ...(errors.length ? { errors } : {}),
          message:
            `Rescanned ${refreshed.length} system(s)` +
            (titles_changed.length ? `; ${titles_changed.length} title(s) refreshed` : "") +
            (discovered.length ? `; discovered + registered: ${discovered.join(", ")}` : "") +
            (skipped_duplicates.length ? `; ${skipped_duplicates.length} duplicate cop(y/ies) ignored (slug already live elsewhere — see skipped_duplicates[]; delete the orphan dir to silence this)` : "") +
            (errors.length ? `; ${errors.length} error(s) — see errors[]` : "") +
            ".",
        });
      } catch (e: any) {
        return err("rescan_failed", e?.message ?? String(e));
      }
    },
  };
}

/**
 * memory_system_attach_fold — switch on search for a memory system that has
 * no Fold project yet. The agent-tool face of the internal
 * attachFoldToMemorySystem(): creates a Fold project rooted at the system's
 * content dir (<system_root>/memory/), collision-safe on slugs (retries
 * <slug>-mem/-mem-2/... when the bare slug is taken, e.g. by the agent's own
 * workspace-corpus project), and stores the full binding on the registry row.
 * Added after the 0.3.53 live run, where the update note named the internal
 * function and the agent had no way to call it — five memories stayed
 * unsearchable.
 */
export function createMemorySystemAttachFoldTool() {
  return {
    name: "memory_system_attach_fold",
    label: "Attach Fold to Memory System",
    description:
      "Make a registered memory system searchable — and REPAIR a broken binding. Creates a Fold project rooted at the system's content dir (<system_root>/memory/) when none exists; when a binding already exists it is VERIFIED against the system's current root and healed: a stale root (system moved / re-created elsewhere) is relocated + reindexed, a deleted project is replaced, a half-binding (missing slug or id) is repaired on the row. So this is the right call for 'the memory shows unattached' or 'search finds nothing' — safe to run any time, it never duplicates a healthy binding. Slug collisions with other Fold projects (e.g. the agent's own workspace corpus) are handled automatically with a -mem suffix. Fold indexing is not instant: after attaching, give the index a little while to build before judging search results.",
    parameters: {
      type: "object",
      required: ["slug"],
      properties: {
        slug: { type: "string", description: "Memory system slug (from memory_system_list) to attach a Fold project to." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) return err("invalid_slug", "slug required");

        const { isFoldConfigured } = await import("./fold-client.js");
        if (!isFoldConfigured()) return err("fold_not_configured", "Fold is not configured on this install (no FOLD_URL).");

        const row = getMemorySystem(slug);
        if (!row) return err("not_found", `memory system not found: ${slug}`);
        // NOTE: a pre-existing binding is NOT a short-circuit. attachFold
        // verifies it against the system's current root and heals what it
        // finds (stale root → relocate + reindex; deleted project → fresh
        // attach; half-binding → row repair). The old "already bound —
        // nothing to do" early return made this tool unable to repair
        // exactly the broken states it exists for (easy-support-kb).
        const hadBinding = !!(row.fold_project || row.fold_project_id);

        const { attachFoldToMemorySystem, ensureMemorySystemIndexed } = await import("./fold-manager.js");
        const project = await attachFoldToMemorySystem(slug);
        if (!project) {
          return err("attach_failed", `Fold attach for "${slug}" did not complete — check the gateway log ([memory-systems]/[fold]) and retry.`);
        }

        // Trigger + verify initial indexing: local fold projects get no scan
        // at creation, so an attach over existing files would otherwise sit
        // at 0 memories with no one the wiser (the k8s KB failure mode).
        const indexing = await ensureMemorySystemIndexed(slug, { poll: true, timeoutMs: 15_000 });
        const indexingFailed = indexing.status === "verify_failed" || indexing.status === "error";

        log("attach_fold", { slug, fold_project: project.slug, fold_project_id: project.id, root_path: project.root_path, verified_existing: hadBinding, indexing: indexing.status });
        emitMemorySystemsUpdated(slug, { action: "attach_fold" });
        return ok({
          slug,
          fold_project: project.slug,
          fold_project_id: project.id,
          root_path: project.root_path,
          verified_existing: hadBinding,
          indexing,
          message: (hadBinding
            ? `Verified "${slug}"'s Fold binding (project "${project.slug}", root ${project.root_path}) — checked against the system's current home and repaired if it was stale.`
            : `Attached Fold project "${project.slug}" to memory system "${slug}".`)
            + (indexingFailed
              ? ` WARNING: index verification FAILED — ${indexing.error ?? "unknown"}. Search will find nothing until this is resolved.`
              : indexing.status === "verified" || indexing.status === "reindex_queued"
                ? ` Indexing was triggered (${indexing.source_files} source file(s)${indexing.memory_count != null ? `, ${indexing.memory_count} memories so far` : ""}); give it a little while before judging search results.`
                : ""),
        });
      } catch (e: any) {
        const msg = e?.message ?? String(e);
        const code = /fold_slug_exhausted/.test(msg) ? "fold_slug_exhausted" : "attach_failed";
        return err(code, msg);
      }
    },
  };
}
