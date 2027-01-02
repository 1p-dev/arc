/**
 * memory_system_list / get / settings_get / settings_set / sleep_trigger
 *
 * Operator-facing tools for inspecting and managing memory systems from
 * within a chat. The LLM uses these to answer "what memory systems do I
 * have?", show the current sleep cadence, change thresholds, or force a
 * sleep run for diagnostics.
 *
 * These are thin wrappers around the Memory Space registry and the runtime
 * Engram coordinator, exposed as agent tools.
 */

import * as fs from "fs/promises";
import { existsSync } from "node:fs";
import * as path from "path";
import { legacyFoldTag } from "../canon/memory-space-ref-legacy.js";
import {
  isSamePath,
  isWithin,
  relativeWithin,
  resolvePlayerOneConfigHome,
  resolvePlayerOneStateDir,
} from "../canon/paths.js";
import {
  deleteCoordinatedMemory,
  readCoordinatedMemoryState,
  readCoordinatedMemoryStates,
  readCoordinatedMemorySettings,
  triggerCoordinatedSleep,
  writeCoordinatedMemorySettings,
} from "../engram/coordinator-bridge.js";
import { AgentProtectedPathError, createAgentProtectedPathPolicy } from "../infra/agent-protected-path.js";
import { emitMemorySystemsUpdated } from "../infra/domain-events/publishers.js";
import { listGlobalMemoryAccesses } from "../memory-space-registry/attach.js";
import { MemorySpaceRefusal } from "../memory-space-registry/refusal.js";
import { listInstanceMemorySpaces } from "../memory-space-registry/registry.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { workspaceList } from "../workspaces/manager.js";
import { reservedSlugRefusal } from "./memory-space-reserved-slug.js";
import { validateLegacyMemoryAccessUpdate } from "./memory-system-access.js";
import {
  contractFilesPresent,
  countInboxFiles,
  deleteMemorySystem,
  getMemorySystem,
  getMemorySystemDetail,
  listMemorySystems,
  parseAccessJson,
  registerMemorySystem,
  scanForMemorySystems,
  updateAccessJson,
  type MemorySystemSettings,
} from "./memory-systems.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/**
 * Why an agent may not place a memory system at `systemRoot` under
 * `workspacePath`, or undefined when it may. The root is a folder of a
 * registered workspace, and `workspacePath` is the most specific workspace
 * that holds it. It is not an agent's whole workspace, and it neither is nor
 * holds another workspace's root, the gateway's state folder or config home,
 * or any path the agent file policy protects. `memory_system_delete` with
 * `trash` moves the root into its own workspace's trash, and only a root that
 * passes this.
 */
async function memorySystemRootRefusal(workspacePath: string, systemRoot: string): Promise<string | undefined> {
  if (!path.isAbsolute(workspacePath) || !path.isAbsolute(systemRoot)) {
    return "workspace_path and system_root must be absolute paths.";
  }
  if (!existsSync(workspacePath) || !existsSync(systemRoot)) {
    return "workspace_path and system_root must both exist.";
  }
  const workspaces = await workspaceList();
  let owner: (typeof workspaces)[number] | undefined;
  let ownerRemainder: string | undefined;
  for (const workspace of workspaces) {
    const remainder = relativeWithin(workspace.localPath, systemRoot);
    if (remainder !== null && (ownerRemainder === undefined || remainder.length < ownerRemainder.length)) {
      owner = workspace;
      ownerRemainder = remainder;
    }
  }
  if (!owner) {
    return `${systemRoot} is not inside a registered workspace.`;
  }
  if (!isSamePath(owner.localPath, workspacePath)) {
    return `${systemRoot} belongs to the workspace at ${owner.localPath}; pass that as workspace_path.`;
  }
  if (ownerRemainder === "" && (owner.agentId || owner.kind === "agent")) {
    return `${systemRoot} is an agent's whole workspace; a memory system is a folder inside one.`;
  }
  const heldWorkspace = workspaces.find(
    (workspace) => !isSamePath(workspace.localPath, owner.localPath) && isWithin(systemRoot, workspace.localPath),
  );
  if (heldWorkspace) {
    return `${systemRoot} holds the workspace at ${heldWorkspace.localPath}.`;
  }
  if (isWithin(systemRoot, resolvePlayerOneStateDir()) || isWithin(systemRoot, resolvePlayerOneConfigHome())) {
    return `${systemRoot} holds the gateway's state folder or config home.`;
  }
  try {
    await createAgentProtectedPathPolicy().assertFolderHoldsNoProtectedPath({ path: systemRoot, operation: "move" });
  } catch (error) {
    if (error instanceof AgentProtectedPathError) {
      return `${systemRoot} is or holds a protected gateway path.`;
    }
    throw error;
  }
  return undefined;
}

/** Structured log line for every state-changing memory-systems tool call.
 *  Lands in journalctl on mai under the runtime service unit. */
function log(event: string, fields: Record<string, unknown> = {}): void {
  const parts: string[] = [`[memory-systems] ${event}`];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(`${k}=${textFromUnknown(typeof v === "object" ? JSON.stringify(v) : v)}`);
  }
  console.log(parts.join(" "));
}

export function createMemorySystemListTool() {
  return {
    name: "memory_system_list",
    label: "List Memory Systems",
    description:
      "List every Memory Space registered on this instance, including its complete short summary, canonical kind/owner metadata and global shared access. Returns slug, summary, audience, inbox and sleep state, and Fold binding.",
    parameters: { type: "object", properties: {} },
    async execute() {
      try {
        const globalAccessByMemory = listGlobalMemoryAccesses();
        // The instance's own spaces, as the one registry of memory spaces lists them.
        const registered = listInstanceMemorySpaces().map((space) => space.system);
        const coordinated = await readCoordinatedMemoryStates(registered.map((row) => row.slug));
        const rows = registered.map((r) => {
          const { settings, coordinator, queue } = coordinated.get(r.slug)!;
          const sleepRunning = queue?.status === "launching" || queue?.status === "running";
          return {
            slug: r.slug,
            audience: r.audience,
            summary: r.summary ?? r.purpose,
            inbox_files: countInboxFiles(r),
            sleep_enabled: settings.sleep.enabled,
            sleep_running: sleepRunning,
            sleep_queue_status: queue?.status ?? null,
            sleep_session_key: queue?.sessionKey ?? null,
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
            threshold_files: settings.sleep.threshold_files,
            threshold_minutes: settings.sleep.threshold_minutes,
            fold_project: r.fold_project,
            is_legacy_engram: r.is_legacy_engram,
            space_kind: r.space_kind,
            owner_agent_id: r.owner_agent_id,
            global_access:
              r.space_kind === "shared"
                ? (globalAccessByMemory.get(r.memory_id) ?? {
                    enabled: false,
                    linkPolicy: "use" as const,
                  })
                : { enabled: false, linkPolicy: "use" as const },
          };
        });
        const runningSlugs = rows.filter((row) => row.sleep_running).map((row) => row.slug);
        return ok({
          systems: rows,
          count: rows.length,
          running_slug: runningSlugs[0] ?? null,
          running_slugs: runningSlugs,
        });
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
      "Get the full detail of a memory system: its README, READ, WRITE, access.json, settings, inbox file count, and live Fold indexing status (binding health, indexed memory count, and files fold saw but skipped, with reasons). Use to inspect a specific system before making changes, to summarise its current rules, or to answer whether its content actually indexed.",
    parameters: {
      type: "object",
      required: ["slug"],
      properties: {
        slug: { type: "string", description: "Memory system slug (e.g. 'engram', 'player-one-support')." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) {
          return err("invalid_slug", "slug required");
        }
        const detail = getMemorySystemDetail(slug);
        if (!detail) {
          return err("not_found", `memory system not found: ${slug}`);
        }
        const { settings, coordinator, queue } = await readCoordinatedMemoryState(detail.slug);
        const sleepRunning = queue?.status === "launching" || queue?.status === "running";
        const inbox_files = countInboxFiles(detail);
        // Best-effort live indexing status. "Did my content index?" is the
        // question this tool gets asked right after a write, and the registry
        // row alone cannot answer it. A fold outage must not fail the get.
        const foldStatus = await import("./fold-manager.js")
          .then(({ getMemorySystemFoldStatus }) => getMemorySystemFoldStatus(detail.slug))
          .catch(() => null);
        return ok({
          ...(foldStatus
            ? {
                fold_status: {
                  health: foldStatus.health,
                  memory_count: foldStatus.memory_count,
                  source_files: foldStatus.source_files,
                  files_skipped: foldStatus.files_skipped,
                  skipped_by_reason: foldStatus.skipped_by_reason,
                },
              }
            : {}),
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
          settings,
          inbox_files,
          sleep_running: sleepRunning,
          sleep_queue_status: queue?.status ?? null,
          sleep_session_key: queue?.sessionKey ?? null,
        });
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
      "Read a Memory Space's settings. Sleep cadence and enabled state come from the gateway coordinator; mutation zones and ownership metadata come from the Memory Space contract.",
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
        if (!slug) {
          return err("invalid_slug", "slug required");
        }
        const row = getMemorySystem(slug);
        if (!row) {
          return err("not_found", `memory system not found: ${slug}`);
        }
        const settings = await readCoordinatedMemorySettings(row.slug);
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
      "Update sleep settings for a Memory Space. Cadence and enabled state are saved in the gateway coordinator. Accepts partial updates; omitted fields keep their current values.",
    parameters: {
      type: "object",
      required: ["slug"],
      properties: {
        slug: { type: "string", description: "Memory system slug." },
        threshold_files: {
          type: "integer",
          description:
            "Inbox file count that triggers sleep (>= 1). Lower = faster turnaround; higher = larger batches per pass.",
        },
        threshold_minutes: {
          type: "integer",
          description:
            "Minutes since last sleep that make work eligible (>= 1). The separate one-hour start floor still applies.",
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
        if (!slug) {
          return err("invalid_slug", "slug required");
        }
        const row = getMemorySystem(slug);
        if (!row) {
          return err("not_found", `memory system not found: ${slug}`);
        }
        const current = await readCoordinatedMemorySettings(slug);
        const next: MemorySystemSettings = {
          sleep: {
            threshold_files:
              typeof params.threshold_files === "number"
                ? Math.max(1, Math.floor(params.threshold_files))
                : current.sleep.threshold_files,
            threshold_minutes:
              typeof params.threshold_minutes === "number"
                ? Math.max(1, Math.floor(params.threshold_minutes))
                : current.sleep.threshold_minutes,
            enabled: typeof params.enabled === "boolean" ? params.enabled : current.sleep.enabled,
          },
          // Preserve obsolete metadata so a settings-only edit never rewrites
          // an older file unnecessarily. The runtime no longer consumes it.
          memory_write_skill: current.memory_write_skill,
          zones: current.zones, // preserve — this tool doesn't edit zones
          space_kind: current.space_kind,
          owner_agent_id: current.owner_agent_id,
        };
        const settings = await writeCoordinatedMemorySettings(slug, next);
        log("settings_set", {
          slug,
          threshold_files: next.sleep.threshold_files,
          threshold_minutes: next.sleep.threshold_minutes,
          enabled: next.sleep.enabled,
        });
        emitMemorySystemsUpdated(slug, { action: "settings_set" });
        return ok({ settings, message: `Updated settings for "${slug}".` });
      } catch (e: any) {
        // A link at system/settings.json or system/ comes back with its own code and step.
        if (e instanceof MemorySpaceRefusal) {
          const refusal: MemorySpaceRefusal = e;
          return err(refusal.code, refusal.message);
        }
        return err("set_failed", e?.message ?? String(e));
      }
    },
  };
}

export function createMemorySystemUpdateAccessTool() {
  return {
    name: "memory_system_update_access",
    label: "Maintain Legacy Memory Access",
    description:
      "Operator-only compatibility maintenance for an existing access.json. Normal read/search scope comes from project or global Memory connections, and an agent's primary Memory Space follows its canonical owner. This tool may edit or remove existing named legacy rows and maintain audience, owners or the '*' fallback, but it cannot add a new named agent row. Pass the complete access.json after reading memory_system_get.",
    parameters: {
      type: "object",
      required: ["slug", "access"],
      properties: {
        slug: { type: "string", description: "Memory system slug." },
        access: {
          type: "object",
          description:
            "Complete legacy access.json. Existing named r/w/s rows may be maintained or removed; new named agent rows are rejected. The '*' row is required but does not create global Memory scope.",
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
        if (!slug) {
          return err("invalid_slug", "slug required");
        }
        if (!params.access || typeof params.access !== "object") {
          return err("invalid_access", "access object required");
        }
        const current = getMemorySystem(slug);
        if (!current) {
          return err("not_found", `memory system not found: ${slug}`);
        }
        // Validate via the canonical parser
        const validated = parseAccessJson(JSON.stringify(params.access));
        if (!validated.ok) {
          return err("invalid_access", validated.error);
        }
        const permitted = validateLegacyMemoryAccessUpdate({
          memoryId: slug,
          spaceKind: current.space_kind,
          ownerAgentId: current.owner_agent_id,
          current: current.access_json,
          next: validated.value,
        });
        if (!permitted.ok) {
          return err(permitted.code, permitted.message);
        }
        const actor = typeof params.actor === "string" ? params.actor.trim() : "agent";
        const row = updateAccessJson(slug, validated.value, actor || "agent");
        log("update_access", {
          slug,
          actor: actor || "agent",
          audience: row.audience,
          agents: Object.keys(row.access_json.agents).length,
        });
        emitMemorySystemsUpdated(slug, { action: "update_access" });
        return ok({ system: row, message: `Access updated for "${slug}" by ${actor || "agent"}.` });
      } catch (e: any) {
        // A link at a file the edit would write comes back with its own code and step.
        if (e instanceof MemorySpaceRefusal) {
          const refusal: MemorySpaceRefusal = e;
          return err(refusal.code, refusal.message);
        }
        return err("update_failed", e?.message ?? String(e));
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
      "Register an existing on-disk memory system folder so context_search, save_memory, the Memories UI and the sleep scheduler see it. Requires README.md, READ.md, WRITE.md and system/access.json (or root access.json for legacy engrams). Idempotent: re-registering refreshes derived fields. For new memory systems use memory_system_create instead. Pass both `fold_project` and `fold_project_id` when known (the slug stays readable and feeds `fold:<slug>` source IDs; the UUID survives Fold-side renames); if only one is passed, the other is enriched from `context_sources`.",
    parameters: {
      type: "object",
      required: ["slug", "workspace_path", "system_root"],
      properties: {
        slug: {
          type: "string",
          description:
            "Registry slug for the memory system itself (NOT the Fold project slug). Use 'engram' for the workspace's primary internal engram; for other workspaces' engrams use '<agent>-engram' (e.g. 'lena-engram', 'coordinator-engram') because the registry slug is global. For non-engram memory systems use a kebab-case identifier matching the folder name.",
        },
        workspace_path: {
          type: "string",
          description: "Absolute path to the Arc workspace this memory belongs to (e.g. <home>/.1p/workspaces/main).",
        },
        system_root: {
          type: "string",
          description:
            "Absolute path to the memory system folder. Must contain README.md, READ.md, WRITE.md, and access.json (under system/ or at root).",
        },
        fold_project: {
          type: "string",
          description:
            "Fold project SLUG (e.g. 'player-one', 'lena'). This is the human-readable identity that feeds `fold:<slug>` source IDs everywhere else in the system, so prefer storing this. Read from `context_sources.config.slug` matching the workspace's foldProjectId. Null/omit if Fold isn't attached yet.",
        },
        fold_project_id: {
          type: "string",
          description:
            "Optional companion to `fold_project`: the Fold UUID (e.g. '4c4e01fd-3f1b-40e3-8d99-44d4e1c00e35'). Read from `workspaces.foldProjectId` or `context_sources.config.projectId`. Stored alongside the slug as a fallback identity in case the slug ever gets renamed Fold-side. Either value alone is enough to resolve the source at search time; passing both makes the binding more durable.",
        },
        fold_endpoint_url: {
          type: "string",
          description:
            "Optional. Fold endpoint URL (e.g. 'https://fold.example.com'). Read from `context_sources.config.url`. Disambiguates multi-endpoint setups. The tool will enrich this from context_sources if you pass slug or UUID without it.",
        },
        fold_token_var: {
          type: "string",
          description:
            "Optional. Env var name holding the Fold API token (e.g. 'FOLD_TOKEN'). Read from `context_sources.config.tokenVar`. Same enrichment behaviour as fold_endpoint_url.",
        },
        is_legacy_engram: {
          type: "boolean",
          description:
            "Set true when registering a legacy engram (root-level inbox/concepts/events layout, no memory/ subdir). The Memories UI and sleep agent use this flag to apply legacy-path resolution.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        const wsPath = typeof params.workspace_path === "string" ? params.workspace_path.trim() : "";
        const systemRoot = typeof params.system_root === "string" ? params.system_root.trim() : "";
        if (!slug) {
          return err("invalid_slug", "slug required");
        }
        const reserved = reservedSlugRefusal(slug);
        if (reserved) {
          return err("memory_space_slug_reserved", reserved.message);
        }
        if (!wsPath) {
          return err("invalid_workspace", "workspace_path required");
        }
        if (!systemRoot) {
          return err("invalid_system_root", "system_root required");
        }
        if (!contractFilesPresent(systemRoot)) {
          return err(
            "contract_files_missing",
            `Contract files missing at ${systemRoot}. Need README.md, READ.md, WRITE.md, and access.json (at <root>/system/access.json or <root>/access.json). Write those first, then register.`,
          );
        }
        const rootRefusal = await memorySystemRootRefusal(wsPath, systemRoot);
        if (rootRefusal) {
          return err("invalid_system_root", rootRefusal);
        }
        let foldProject =
          typeof params.fold_project === "string" && params.fold_project ? params.fold_project.trim() : null;
        let foldProjectId =
          typeof params.fold_project_id === "string" && params.fold_project_id ? params.fold_project_id.trim() : null;
        let foldEndpointUrl =
          typeof params.fold_endpoint_url === "string" && params.fold_endpoint_url
            ? params.fold_endpoint_url.trim()
            : null;
        let foldTokenVar =
          typeof params.fold_token_var === "string" && params.fold_token_var ? params.fold_token_var.trim() : null;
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
            const { listSources, getSource } = await import("../context-sources/service.js");
            type FoldSourceCfg = { slug?: string; projectId?: string; url?: string; tokenVar?: string };
            if (foldProjectId) {
              for (const s of listSources()) {
                if (s.type !== "fold") {
                  continue;
                }
                const cfg = s.config as FoldSourceCfg;
                if (cfg.projectId === foldProjectId) {
                  if (!foldProject && cfg.slug) {
                    foldProject = cfg.slug;
                  }
                  if (!foldEndpointUrl && cfg.url) {
                    foldEndpointUrl = cfg.url;
                  }
                  if (!foldTokenVar && cfg.tokenVar) {
                    foldTokenVar = cfg.tokenVar;
                  }
                  break;
                }
              }
            } else if (foldProject) {
              const src = getSource(legacyFoldTag(foldProject));
              if (src) {
                const cfg = src.config as FoldSourceCfg;
                if (!foldProjectId && cfg.projectId) {
                  foldProjectId = cfg.projectId;
                }
                if (!foldEndpointUrl && cfg.url) {
                  foldEndpointUrl = cfg.url;
                }
                if (!foldTokenVar && cfg.tokenVar) {
                  foldTokenVar = cfg.tokenVar;
                }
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
        return ok({
          slug,
          system_root: systemRoot,
          is_legacy_engram: isLegacy,
          row,
          message: `Registered "${slug}" from ${systemRoot}.`,
        });
      } catch (e: any) {
        return err("register_failed", e?.message ?? String(e));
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
          description:
            "Default false (unregister only). Set true to also move the on-disk folder to <workspace>/.trash/memory-systems/<slug>-<timestamp>/. Recoverable. Use this when the operator says 'remove the files too' or 'I won't need it back' but still wants safety.",
        },
        delete_fold_project: {
          type: "boolean",
          description:
            "What happens to the Space's Fold search index. NO DEFAULT: leave it out and, when the Space has an index of its own, the tool deletes nothing and answers with the project, its size and both choices — put that to the operator and call again with their answer. true deletes the index with the Space; false leaves it on the Fold server. Deleting it cannot be undone: the files are untouched, but a later re-register or restore builds a NEW index from them.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) {
          return err("invalid_slug", "slug required");
        }
        const row = getMemorySystem(slug);
        if (!row) {
          return err("not_found", `memory system not found: ${slug}`);
        }
        const trash = params.trash === true;
        // The trash move takes the whole root folder, so it is checked as a
        // registration is, before anything changes.
        const trashRefusal = trash ? await memorySystemRootRefusal(row.workspace_path, row.system_root) : undefined;
        if (trashRefusal) {
          return err(
            "trash_refused",
            `${trashRefusal} Nothing was deleted; delete without trash to unregister it and leave the folder in place.`,
          );
        }

        // The Space's Fold index is a second thing to lose, and until the
        // operator ruling of 2026-09-04 this tool lost it silently: the row
        // went and the project stayed on the Fold server, reachable by nothing
        // (nine such orphans on mai from one day's readings). Deleting it by
        // default would be worse -- an index is not obviously part of "delete
        // the Space", and it cannot be undone. So when there is a project this
        // delete could actually remove and the caller has not said which way,
        // nothing happens at all and the answer is the question, for the agent
        // to put to the person. `agent_delete` does not ask: an agent's
        // primary Space goes with the agent, and there is no one left to ask.
        const foldChoice =
          params.delete_fold_project === true ? true : params.delete_fold_project === false ? false : null;
        if (foldChoice === null) {
          const { pendingFoldProjectForMemorySystem } = await import("./fold-manager.js");
          const pending = await pendingFoldProjectForMemorySystem(row);
          if (pending) {
            const size =
              pending.memory_count === null
                ? "size unknown (Fold did not answer)"
                : `${pending.memory_count.toLocaleString("en-GB")} memories`;
            return {
              ...err(
                "fold_project_decision_required",
                `"${slug}" has its own Fold search index: project "${pending.project}", ${size}. Nothing was deleted. Ask the operator whether it should go too, then call again with delete_fold_project: true to delete it with the Space, or false to leave it on the Fold server. Deleting it cannot be undone: the Space's files are untouched, and re-registering or restoring the Space later builds a NEW index from them, so this project and anything held only in it are gone.`,
              ),
              fold_project: pending.project,
              fold_project_id: pending.project_id,
              fold_memory_count: pending.memory_count,
            };
          }
        }

        // Coordinator row first, before anything on disk moves. If this fails
        // the Space is untouched and the delete can simply be retried; doing it
        // after the trash would leave a registered Space whose system_root no
        // longer exists, and an unresolvable root faults its Space on every
        // Engram scan (issue #342). Until old tracker #643 this tool made no
        // coordinator call at all, so every Space an agent deleted left an
        // `engram_memory_settings` row behind, still marked sleep-enabled.
        let coordinator: Awaited<ReturnType<typeof deleteCoordinatedMemory>>;
        try {
          coordinator = await deleteCoordinatedMemory(slug);
        } catch (e: any) {
          // Fail rather than orphan. A Space you can retry deleting beats a
          // coordinator row that nothing can ever remove, so say plainly that
          // nothing was unregistered and that the retry is the fix.
          return err(
            "coordinator_unreachable",
            `coordinator unreachable; the Space was not unregistered, delete again when the gateway is up (${e?.message ?? e})`,
          );
        }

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

        // Last, immediately before the row goes -- the same place agent
        // teardown does it, and after the trash move, so a failed move leaves
        // the Space AND its index whole and the delete simply retryable.
        let fold_project: string | null = null;
        let fold_project_deleted: boolean | null = null;
        let foldNote = "";
        if (foldChoice === true) {
          const { deleteFoldProjectForMemorySystem } = await import("./fold-manager.js");
          const outcome = await deleteFoldProjectForMemorySystem(row);
          fold_project = outcome.project;
          fold_project_deleted = outcome.deleted;
          foldNote = outcome.deleted
            ? ` Its Fold search index (${outcome.project}) was deleted.`
            : ` Its Fold search index was kept: ${outcome.reason}.`;
        } else if (foldChoice === false && (row.fold_project_id || row.fold_project)) {
          fold_project = row.fold_project || row.fold_project_id;
          fold_project_deleted = false;
          foldNote = ` Its Fold search index (${fold_project}) was kept on the Fold server.`;
        }

        const removed = deleteMemorySystem(slug);
        log("delete", {
          slug,
          unregistered: removed,
          trashed_to,
          fold_project,
          fold_project_deleted,
          coordinator_row_deleted: coordinator.memorySettingsDeleted,
          queue_item_settled: coordinator.queueItemSettled,
        });
        if (removed) {
          emitMemorySystemsUpdated(slug, { action: "delete", trashed_to });
        }
        return ok({
          slug,
          unregistered: removed,
          trashed_to,
          fold_project,
          fold_project_deleted,
          message:
            (trashed_to
              ? `"${slug}" unregistered. Files moved to ${trashed_to} (recoverable until .trash/ is purged).`
              : `"${slug}" unregistered. On-disk folder left in place at ${row.system_root}.`) + foldNote,
        });
      } catch (e: any) {
        return err("delete_failed", e?.message ?? String(e));
      }
    },
  };
}

export function createMemorySystemSleepTriggerTool() {
  return {
    name: "memory_system_sleep_trigger",
    label: "Trigger Memory System Sleep",
    description:
      "Queue a manual sleep pass for one Memory Space through the gateway Engram coordinator. The coordinator applies its concurrency, pause and fault controls. If a permanent fault switched sleep off for that Space, triggering sleep re-enables it and queues the run in one step once the cause is fixed. It does not lift a per-Space safety cooldown pause (set after an unconfirmed, no-progress or transient/unknown failure); while paused, triggering is refused until the pause expires or the operator resumes that Space on the Dashboard or Engram Settings.",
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
        if (!slug) {
          return err("invalid_slug", "slug required");
        }
        const result = await triggerCoordinatedSleep(slug);
        log("sleep_trigger", { slug, queue_id: result.queueId, status: result.status });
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
          description:
            "Absolute path to the system's NEW root — the folder you just moved it to. The Fold-indexed content is resolved as <new_system_root>/memory/.",
        },
        new_workspace_path: {
          type: "string",
          description:
            "Optional. Absolute path to the Arc workspace the system now belongs to (e.g. the shared 'Memory systems' workspace, or an agent's own workspace). Omit to keep the current workspace_path.",
        },
        reindex: {
          type: "boolean",
          description:
            "Default false (pure metadata move). Set true only if files may have changed during the move — queues a cheap incremental reconcile that hash-skips unchanged files. Never triggers a full re-embed.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        const newSystemRoot = typeof params.new_system_root === "string" ? params.new_system_root.trim() : "";
        if (!slug) {
          return err("invalid_slug", "slug required");
        }
        if (!newSystemRoot) {
          return err("invalid_system_root", "new_system_root required");
        }
        const newWorkspacePath =
          typeof params.new_workspace_path === "string" && params.new_workspace_path.trim()
            ? params.new_workspace_path.trim()
            : undefined;
        const reindex = params.reindex === true;
        // A missing Space or a root that is not there yet is the relocate's own
        // answer below; a root that is there is checked as a registration is.
        const current = getMemorySystem(slug);
        if (current && existsSync(newSystemRoot)) {
          const rootRefusal = await memorySystemRootRefusal(newWorkspacePath ?? current.workspace_path, newSystemRoot);
          if (rootRefusal) {
            return err("invalid_system_root", rootRefusal);
          }
        }

        const { relocateFoldForMemorySystem } = await import("./fold-manager.js");
        const out = await relocateFoldForMemorySystem({ slug, newSystemRoot, newWorkspacePath, reindex });
        log("fold_relocate", {
          slug,
          new_system_root: newSystemRoot,
          root_path: out.rootPath,
          reindex,
          job_id: out.jobId,
        });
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
        const refused = /^(fold_relocate_claimed|fold_relocate_not_made_here): (.*)$/s.exec(msg);
        if (refused) {
          return err(refused[1], refused[2]);
        }
        const code = /fold_not_configured/.test(msg)
          ? "fold_not_configured"
          : /memory_system_not_found/.test(msg)
            ? "not_found"
            : /fold_not_bound/.test(msg)
              ? "fold_not_bound"
              : /new_root_missing/.test(msg)
                ? "new_root_missing"
                : "relocate_failed";
        return err(code, msg);
      }
    },
  };
}

/**
/** What attaching Fold to one Space a sweep discovered came to. */
export type DiscoveredFoldAttachment = {
  slug: string;
  fold_project: string | null;
  fold_project_id: string | null;
  /** `ensureMemorySystemIndexed`'s verdict after the attach; null when no project came back. */
  indexing: import("./fold-manager.js").MemorySystemIndexOutcome["status"] | null;
  error?: string;
};

/**
 * Attach a Fold project to each Space a sweep has just registered, so a
 * discovered Space is searchable the way a created one is. A Space with no
 * Fold project is invisible to context_search whatever its access says: it
 * takes saves and answers no searches (#704). So the attach is mandatory on the
 * rescan as on create. The attach is the same idempotent one the attach
 * tool runs; the index is queued, not polled, since a sweep may find several.
 * Best-effort per Space and never throws: the registrations already happened.
 * Nothing to say when Fold is not configured.
 */
export async function attachFoldToDiscoveredMemorySystems(slugs: string[]): Promise<DiscoveredFoldAttachment[]> {
  if (slugs.length === 0) {
    return [];
  }
  const { isFoldConfigured } = await import("./fold-client.js");
  if (!isFoldConfigured()) {
    return [];
  }
  const { attachFoldToMemorySystem, ensureMemorySystemIndexed } = await import("./fold-manager.js");
  const out: DiscoveredFoldAttachment[] = [];
  for (const slug of slugs) {
    try {
      const project = await attachFoldToMemorySystem(slug);
      if (!project) {
        out.push({ slug, fold_project: null, fold_project_id: null, indexing: null, error: "attach did not complete" });
        continue;
      }
      const indexing = await ensureMemorySystemIndexed(slug, { poll: false });
      out.push({ slug, fold_project: project.slug, fold_project_id: project.id, indexing: indexing.status });
    } catch (e: any) {
      out.push({ slug, fold_project: null, fold_project_id: null, indexing: null, error: e?.message ?? String(e) });
    }
  }
  return out;
}

/**
 * memory_system_rescan — reconcile the registry from disk. The agent-tool
 * face of the same sweep the Memories UI "Rescan" button runs: re-derives
 * every registered system's title / summary / categories / audience from its
 * contract files (Fold bindings are preserved — registerMemorySystem keeps
 * absent binding fields), then optionally discovers unregistered systems
 * across all known workspaces. Added after the 0.3.53 live run on tenant-1a2b3c4e,
 * where the update note said "rescan" and no tool existed to do it.
 */
export function createMemorySystemRescanTool() {
  return {
    name: "memory_system_rescan",
    label: "Rescan Memory Systems",
    description:
      "Reconcile the memory-system registry from disk. For every registered system (or just one, via slug) it re-reads the contracts at the CURRENT system_root and re-derives the cached title and purpose from README.md, the agent-search description from complete SUMMARY.md with a legacy README fallback, plus categories, audience and access. This is the same reconciliation used by the Memories page's Rescan button. Existing Fold bindings and paths are untouched. Unless a slug is given it also sweeps every known workspace for Memory Spaces that exist on disk but have no registry row and registers them — shared Spaces under memories/, and an agent's primary at its own workspace's memory/ (reported in discovered_primaries with its owner) — and attaches a Fold project to each Space it discovered so it is searchable (fold_attached[] says what each got; a Space without Fold is invisible to context_search). A primary home whose folder disagrees with the registry is reported in skipped_primaries rather than adopted, with the reason. It is cheap and idempotent: no files are written, and only a discovered Space is indexed. Use after editing README.md or SUMMARY.md, after a maintenance pass that touched contracts, or to verify every Memory Space on disk has a registry row.",
    parameters: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          description:
            "Optional. Rescan only this system (refresh its derived fields from disk). Omit to rescan every registered system AND discover unregistered ones.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const one = typeof params.slug === "string" && params.slug.trim() ? params.slug.trim() : null;
        const rows = one ? [getMemorySystem(one)] : listMemorySystems();
        if (one && !rows[0]) {
          return err("not_found", `memory system not found: ${one}`);
        }

        const refreshed: string[] = [];
        const titles_changed: Array<{ slug: string; from: string | null; to: string | null }> = [];
        const errors: Array<{ slug: string; reason: string }> = [];
        for (const row of rows) {
          if (!row) {
            continue;
          }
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
        let discovered_primaries: { slug: string; owner_agent_id: string; path: string }[] = [];
        let skipped_primaries: { path: string; owner_agent_id: string | null; reason: string }[] = [];
        let fold_attached: DiscoveredFoldAttachment[] = [];
        if (!one) {
          const known = new Set(listMemorySystems().map((r) => r.slug));
          const { getOrchestrationDb: getDb } = await import("../player-one-db/orchestration-store.js");
          const wsRows = getDb().prepare("SELECT localPath FROM workspaces").all() as Array<{
            localPath: string | null;
          }>;
          const paths = wsRows
            .map((w) => w.localPath)
            .filter((p): p is string => typeof p === "string" && p.length > 0);
          const report = scanForMemorySystems(paths);
          discovered = report.registered.filter((s) => !known.has(s));
          skipped_v1_engrams = report.skipped_v1_engrams;
          skipped_duplicates = report.skipped_duplicates;
          // An agent primary that was missing its row (#704). Same filter as
          // `discovered`, so a Space this sweep merely refreshed is not
          // announced as a find.
          discovered_primaries = report.registered_primaries.filter((p) => !known.has(p.slug));
          skipped_primaries = report.skipped_primaries;
          for (const e of report.errors) {
            errors.push({ slug: e.path, reason: e.reason });
          }
          // A discovered Space gets its Fold project here, as it would from
          // create: registered but unbound, it takes saves and answers no
          // searches. The scanner's own `discovered` is the authority for
          // "had no row before this sweep"; `known` guards the same line.
          fold_attached = await attachFoldToDiscoveredMemorySystems(report.discovered.filter((s) => !known.has(s)));
        }

        log("rescan", {
          scope: one ?? "all",
          refreshed: refreshed.length,
          discovered: discovered.length,
          fold_attached: fold_attached.filter((f) => f.fold_project).length,
          fold_attach_failed: fold_attached.filter((f) => f.error).length,
          primaries: discovered_primaries.length,
          duplicates: skipped_duplicates.length,
          unadopted_primaries: skipped_primaries.length,
          errors: errors.length,
        });
        emitMemorySystemsUpdated("*", { action: "scan" });
        return ok({
          refreshed,
          titles_changed,
          discovered,
          ...(discovered_primaries.length ? { discovered_primaries } : {}),
          ...(fold_attached.length ? { fold_attached } : {}),
          ...(skipped_v1_engrams.length ? { skipped_v1_engrams } : {}),
          ...(skipped_duplicates.length ? { skipped_duplicates } : {}),
          ...(skipped_primaries.length ? { skipped_primaries } : {}),
          ...(errors.length ? { errors } : {}),
          message:
            `Rescanned ${refreshed.length} system(s)` +
            (titles_changed.length ? `; ${titles_changed.length} title(s) refreshed` : "") +
            (discovered.length ? `; discovered + registered: ${discovered.join(", ")}` : "") +
            (discovered_primaries.length
              ? `; ${discovered_primaries.map((p) => `${p.slug} is ${p.owner_agent_id}'s primary`).join(", ")}`
              : "") +
            (fold_attached.some((f) => f.fold_project)
              ? `; Fold attached to ${fold_attached
                  .filter((f) => f.fold_project)
                  .map((f) => `${f.slug} (${f.indexing})`)
                  .join(", ")}`
              : "") +
            (fold_attached.some((f) => f.error)
              ? `; Fold NOT attached to ${fold_attached
                  .filter((f) => f.error)
                  .map((f) => `${f.slug}: ${f.error}`)
                  .join("; ")} — run memory_system_attach_fold for it`
              : "") +
            (skipped_duplicates.length
              ? `; ${skipped_duplicates.length} duplicate cop(y/ies) ignored (slug already live elsewhere — see skipped_duplicates[]; delete the orphan dir to silence this)`
              : "") +
            (skipped_primaries.length
              ? `; ${skipped_primaries.length} agent primary home(s) left alone because the folder and the registry disagree — see skipped_primaries[] for what each one says`
              : "") +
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
        slug: {
          type: "string",
          description: "Memory system slug (from memory_system_list) to attach a Fold project to.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!slug) {
          return err("invalid_slug", "slug required");
        }

        const { isFoldConfigured } = await import("./fold-client.js");
        if (!isFoldConfigured()) {
          return err("fold_not_configured", "Fold is not configured on this install (no FOLD_URL).");
        }

        const row = getMemorySystem(slug);
        if (!row) {
          return err("not_found", `memory system not found: ${slug}`);
        }
        // NOTE: a pre-existing binding is NOT a short-circuit. attachFold
        // verifies it against the system's current root and heals what it
        // finds (stale root → relocate + reindex; deleted project → fresh
        // attach; half-binding → row repair). The old "already bound —
        // nothing to do" early return made this tool unable to repair
        // exactly the broken states it exists for (player-one-support-kb).
        const hadBinding = !!(row.fold_project || row.fold_project_id);

        const { attachFoldToMemorySystem, ensureMemorySystemIndexed } = await import("./fold-manager.js");
        const project = await attachFoldToMemorySystem(slug);
        if (!project) {
          return err(
            "attach_failed",
            `Fold attach for "${slug}" did not complete — check the gateway log ([memory-systems]/[fold]) and retry.`,
          );
        }

        // Trigger + verify initial indexing: local fold projects get no scan
        // at creation, so an attach over existing files would otherwise sit
        // at 0 memories with no one the wiser (the k8s KB failure mode).
        const indexing = await ensureMemorySystemIndexed(slug, { poll: true, timeoutMs: 15_000 });
        const indexingFailed = indexing.status === "verify_failed" || indexing.status === "error";

        log("attach_fold", {
          slug,
          fold_project: project.slug,
          fold_project_id: project.id,
          root_path: project.root_path,
          verified_existing: hadBinding,
          indexing: indexing.status,
        });
        emitMemorySystemsUpdated(slug, { action: "attach_fold" });
        return ok({
          slug,
          fold_project: project.slug,
          fold_project_id: project.id,
          root_path: project.root_path,
          verified_existing: hadBinding,
          indexing,
          message:
            (hadBinding
              ? `Verified "${slug}"'s Fold binding (project "${project.slug}", root ${project.root_path}) — checked against the system's current home and repaired if it was stale.`
              : `Attached Fold project "${project.slug}" to memory system "${slug}".`) +
            (indexingFailed
              ? ` WARNING: index verification FAILED — ${indexing.error ?? "unknown"}. Search will find nothing until this is resolved.`
              : indexing.status === "waiting"
                ? ` Fold has the indexing job and is holding it: ${indexing.job?.description ?? "it resumes by itself."} Nothing to queue.`
                : indexing.status === "indexing"
                  ? ` Fold is still indexing (job ${indexing.job_id ?? "?"}); search finds the content once the pass completes. Nothing to queue.`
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
