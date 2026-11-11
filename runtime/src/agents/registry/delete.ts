/**
 * Shared agent-teardown core — the ONE implementation of "remove an agent
 * from the platform", used by both the `agent.delete` runtime RPC (UI path,
 * trashes data) and the `agent_delete` tool (confirm-locked chat path, keeps
 * data). Extracted from the RPC handler after the tool's adversarial review
 * found the tool-only reimplementation missed teardown steps the RPC already
 * had (security-group unassign, credentials unlink, profile.json + registry,
 * preloadSkills) — one list, two callers, no drift.
 *
 * The REGISTRATION prune (agent.json + tombstone + agents.list) is the step
 * that defines success and always commits first. Only after it is durable do
 * the best-effort workspace, remote, sandbox and database cleanup steps run.
 */

import * as fs from "fs/promises";
import type { DatabaseSync } from "node:sqlite";
import * as nodePath from "path";
import { playerOneStatePath, isWithin, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { partitionBindingsForDeletedAgent } from "../../config/bindings.js";
import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { deleteLinksForEntity } from "../../projects/store.js";
import { deleteAgentProfileRow } from "../agent-profiles/store.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";
import { isActiveSandboxMode } from "../sandbox/sandboxed-agents.js";
import { deleteAgentToolConfig } from "../tools/registry/agent-tool-config.js";
import { trashAgentData } from "./trash-agent-data.js";

export interface TeardownLogger {
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface TeardownStep {
  step: string;
  ok: boolean;
  note?: string;
}

export interface TeardownReport {
  steps: TeardownStep[];
  /** True when the registration prune (the defining step) completed. */
  registrationRemoved: boolean;
  /** Set when the config file was written but the live snapshot refresh failed
   *  (soft success per config-write.ts — the deletion IS durable). */
  softConfigWarning?: string;
}

/**
 * The rows a deleted agent leaves in the catalogues, removed: its workspace
 * rows (through their owner, `forgetAgentWorkspaces`: mount points, sync
 * baseline and log (#467), project links, a Fold detach, the published
 * deletion), its applied updates, its tags, its PROJECT MEMBERSHIPS and global
 * links, its contact card (which held its name), its profile row, its stored
 * tool override, and its legacy context defaults.
 *
 * THE ONE REMOVAL FOR BOTH DELETES: this teardown's step 6 and the
 * `agents.delete` RPC. The RPC removed only the workspace row (D10), so a
 * project still listed and counted the deleted agent (#875), and a re-created
 * agent of the same id inherited its memberships and tags.
 *
 * `db` is the orchestration store the caller opened, null when it could not
 * be opened, or the function that opens it: then none of its rows can be
 * removed, and this throws. A caller with no store of its own passes the
 * opener, never its result, so an open that throws is caught in here. The
 * modules are imported dynamically to match this file's deferred-db idiom:
 * agent teardown must not drag them in when the registration prune is all that
 * runs. A throw is the caller's to report.
 *
 * THE PROFILE ROW GOES WHATEVER ELSE HAPPENS. It is in 1p.db, not in the
 * orchestration store, and a profile somebody chose is the one row here that
 * decides what the next agent of this id is. So it is removed when the
 * orchestration store is missing and when a step before it throws, and it is
 * not a step among the others that an earlier failure can skip.
 */
export async function forgetDeletedAgentRows(
  store: DatabaseSync | null | (() => DatabaseSync),
  agentId: string,
): Promise<{ legacyDefaultCount: number }> {
  try {
    const db = typeof store === "function" ? store() : store;
    if (!db) {
      throw new Error("plugin database unavailable after commit");
    }
    const { forgetAgentWorkspaces } = await import("../../workspaces/manager.js");
    forgetAgentWorkspaces(agentId);
    db.prepare("DELETE FROM applied_updates WHERE agentId = ?").run(agentId);
    db.prepare("DELETE FROM agent_tags WHERE agentId = ?").run(agentId);
    deleteLinksForEntity("agent", agentId);
    // Its contact card, which held its name: an agent re-created under the same
    // id is named afresh, not after its predecessor.
    const { deleteAgentCard } = await import("../../flowdown/runtime/agent-card.js");
    deleteAgentCard(agentId);
    // What it recorded for its owner (1p.db), so an agent re-created under the
    // same id does not show its owner a predecessor's visitors.
    const { forgetSandboxSuggestions } = await import("../sandbox/suggestions/store.js");
    forgetSandboxSuggestions(agentId);
    const { cleanupDeletedAgentLegacyContextDefaults } = await import("../../context-sources/service.js");
    return { legacyDefaultCount: cleanupDeletedAgentLegacyContextDefaults(agentId).legacyDefaultCount };
  } finally {
    // Its profile row (1p.db) and its stored tool override (plugin-state), so
    // an agent re-created under the same id starts with neither: the override
    // would give it its predecessor's tool group and denied tools at the next
    // boot, and its guessed profile with them.
    try {
      deleteAgentProfileRow(agentId);
    } finally {
      await deleteAgentToolConfig(agentId);
    }
  }
}

export async function teardownAgentRegistration(params: {
  agentId: string;
  /** Preflight/provisional entry. Real deletes replace this with the exact
   *  predecessor captured from the fresh config under the write lease. */
  agentEntry: Record<string, any>;
  /** Move workspace + agent dirs to <state>/.trash (the RPC/UI behaviour).
   *  The tool path leaves data in place and reports it. */
  trashData?: boolean;
  /** Copy workspace files into the default workspace first (RPC option). */
  moveFilesToDefault?: boolean;
  /** Explicit tool opt-out for sandbox-user removal. Defaults to true. */
  deprovisionSandbox?: boolean;
  /** Create-rollback safety: abort the registration prune (and its agent.json
   *  unlink + deletion tombstone) when the id turns out to be REGISTERED in the
   *  fresh composed config read under the lock -- a concurrent create of the
   *  same id won while the failed create was rolling back, and pruning would
   *  durably delete the winner. Deletion callers leave this unset: for a real
   *  delete the prune must be unconditional. */
  abortPruneIfRegistered?: boolean;
  logger?: TeardownLogger;
}): Promise<TeardownReport> {
  const { agentId, trashData, moveFilesToDefault } = params;
  if (agentId === ENGRAM_AGENT_ID) {
    throw new Error(`${ENGRAM_AGENT_ID} is a reserved system agent and cannot be deleted`);
  }
  const log = params.logger ?? {};
  const steps: TeardownStep[] = [];
  const record = (step: string, ok: boolean, note?: string) => {
    steps.push(note ? { step, ok, note } : { step, ok });
    if (!ok) {
      log.warn?.(`agent-teardown(${agentId}): ${step} failed${note ? `: ${note}` : ""}`);
    }
  };

  // The registration is the authority for whether this agent exists. Commit
  // its root entry, agent.json removal, profile removal and tombstone as one
  // transaction before touching any workspace, remote, sandbox or database
  // state. A rejected config write must leave a fully usable agent behind.
  let registrationRemoved = false;
  let softConfigWarning: string | undefined;
  let committedAgentEntry: Record<string, any> | null = null;
  let pruneSkipReason: "concurrent_create" | "missing" | null = null;
  try {
    let removedRouteBindings = 0;
    let removedDeliveryPins = 0;
    const pruneOutcome = await mutateConfigFile(
      (fresh) => {
        const list = Array.isArray(fresh?.agents?.list) ? fresh.agents.list : [];
        const entryIndex = list.findIndex((agent: any) => agent?.id === agentId);
        // Create-rollback guard, decided under the lock against the fresh
        // composed config. A concurrent create with this id wins intact.
        if (params.abortPruneIfRegistered && entryIndex >= 0) {
          pruneSkipReason = "concurrent_create";
          return SKIP_WRITE;
        }
        if (!params.abortPruneIfRegistered) {
          if (entryIndex < 0) {
            pruneSkipReason = "missing";
            return SKIP_WRITE;
          }
          const freshEntry = list[entryIndex];
          if (freshEntry?.default === true || fresh.agents?.default === agentId) {
            throw new Error(`'${agentId}' became the default agent and cannot be deleted`);
          }
          committedAgentEntry = structuredClone(freshEntry);
          list.splice(entryIndex, 1);

          // Bindings, through the SAME rule the CLI uses. Until 2026-08-19 this
          // path removed none, while describing itself as the only sanctioned
          // way to delete an agent -- so a deleted agent's routes and delivery
          // pins survived in config, and a later agent recreated under the same
          // id inherited them silently. `partitionBindingsForDeletedAgent`
          // carries the reasoning, including why pins match on their session.
          const partition = partitionBindingsForDeletedAgent(fresh.bindings, agentId);
          removedRouteBindings = partition.removedRoutes.length;
          removedDeliveryPins = partition.removedPins.length;
          if (removedRouteBindings > 0 || removedDeliveryPins > 0) {
            fresh.bindings = partition.kept.length > 0 ? partition.kept : undefined;
          }
        }
        return committedAgentEntry ?? true;
      },
      { label: "agent-delete", agentFileDeleteIds: [agentId] },
    );
    if (pruneOutcome === SKIP_WRITE) {
      if (pruneSkipReason === "concurrent_create") {
        record(
          "registration_prune",
          true,
          "skipped: id registered under the lock (concurrent create won) -- left in place",
        );
      } else {
        record("registration_prune", false, "agent registration changed before deletion");
      }
      return { steps, registrationRemoved };
    }
    registrationRemoved = true;
    record("registration_prune", true);
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (err?.persisted === true) {
      // The registration transaction is durable; continue post-commit cleanup
      // once and report the stale runtime snapshot as a soft warning.
      registrationRemoved = true;
      softConfigWarning = msg;
      record("registration_prune", true, `soft: ${msg}`);
    } else {
      record("registration_prune", false, msg);
      return { steps, registrationRemoved };
    }
  }

  // Create rollback deliberately has no live predecessor; its provisional
  // entry names only the resources created by that failed call. A real delete
  // must use the exact predecessor captured above, never the caller's stale
  // pre-lock snapshot.
  const agentEntry = committedAgentEntry ?? params.agentEntry;
  const agentWorkspace: string =
    typeof agentEntry.workspace === "string" && agentEntry.workspace
      ? agentEntry.workspace
      : nodePath.join(resolvePlayerOneWorkspacesDir(), agentId);

  let db: DatabaseSync | null = null;
  try {
    const { getOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
    db = getOrchestrationDb();
  } catch (err) {
    record("plugin_db_open", false, String(err));
  }

  // 1) Optionally copy workspace files into the default workspace.
  if (moveFilesToDefault) {
    if (!db) {
      record("move_files_to_default", false, "plugin database unavailable after commit");
    } else {
      try {
        const defaultWsRow = db.prepare("SELECT localPath FROM workspaces WHERE isDefault = 1").get() as
          | { localPath: string }
          | undefined;
        const defaultPath = defaultWsRow?.localPath;
        if (defaultPath && agentWorkspace) {
          const destDir = nodePath.join(defaultPath, `_archived-${agentId}`);
          await fs.mkdir(destDir, { recursive: true });
          const entries = await fs.readdir(agentWorkspace, { withFileTypes: true });
          for (const entry of entries) {
            await fs
              .cp(nodePath.join(agentWorkspace, entry.name), nodePath.join(destDir, entry.name), { recursive: true })
              .catch(() => {});
          }
        }
        record("move_files_to_default", true);
      } catch (err) {
        record("move_files_to_default", false, String(err));
      }
    }
  }

  // 2) Detach Fold projects bound to the agent's workspaces.
  if (!db) {
    record("fold_detach", false, "plugin database unavailable after commit");
  } else {
    try {
      const wsRows = db.prepare("SELECT id, foldProjectId FROM workspaces WHERE agentId = ?").all(agentId) as Array<{
        id: string;
        foldProjectId: string | null;
      }>;
      const { isFoldConfigured } = await import("../../knowledge/fold-client.js");
      // The step used to record `ok` outside this work entirely, so a detach
      // that deleted nothing and one that threw on every workspace both read
      // exactly like a clean run -- which is how a Fold project left on the
      // server, and the catalogue row left pointing at it, survived a teardown
      // that "reported its fold step ok" (mai, 2026-09-04). It still never
      // fails the teardown; it says what it did, in step 6's own words.
      const bound = wsRows.filter((ws): ws is { id: string; foldProjectId: string } => Boolean(ws.foldProjectId));
      if (bound.length === 0) {
        record("fold_detach", true, "none");
      } else if (!isFoldConfigured()) {
        record("fold_detach", true, bound.map((ws) => `${ws.id} (fold project kept: fold_not_configured)`).join(", "));
      } else {
        const { foldDetach } = await import("../../knowledge/fold-manager.js");
        const notes: string[] = [];
        for (const ws of bound) {
          try {
            const outcome = await foldDetach(ws.id);
            notes.push(
              outcome.projectDeleted
                ? `${ws.id} (fold project deleted)`
                : `${ws.id} (fold project kept: ${outcome.reason ?? "unknown"})`,
            );
          } catch (err) {
            /* non-critical: the workspace row goes either way */
            notes.push(`${ws.id} (fold project kept: ${err instanceof Error ? err.message : String(err)})`);
          }
        }
        record("fold_detach", true, notes.join(", "));
      }
    } catch (err) {
      record("fold_detach", false, String(err));
    }
  }

  // 3) Disconnect workspace remotes (Google Drive etc.).
  if (!db) {
    record("workspace_remotes", false, "plugin database unavailable after commit");
  } else {
    try {
      const { workspaceRemotesDisconnect } = await import("../../workspaces/sync.js");
      const wsRows = db.prepare("SELECT id FROM workspaces WHERE agentId = ?").all(agentId) as Array<{ id: string }>;
      for (const ws of wsRows) {
        const mountRows = db
          .prepare("SELECT remoteId FROM workspace_mount_points WHERE workspaceId = ?")
          .all(ws.id) as Array<{ remoteId: string }>;
        for (const mount of mountRows) {
          try {
            await workspaceRemotesDisconnect({ remoteId: mount.remoteId, removeConfig: true });
          } catch {
            /* best effort */
          }
        }
      }
      record("workspace_remotes", true);
    } catch (err) {
      record("workspace_remotes", false, String(err));
    }
  }

  // 4) Deprovision the OS-level sandbox (oc-<id> uid, keys, sshd drop-in) for
  //    sandboxed agents. The CLI call is best-effort by design, so report
  //    "attempted" — `sandbox-agent check <id>` is the ground truth.
  // The shared classifier rather than a local mode test (#649). The hand-
  // rolled version disagreed with it in both directions: a legacy no-mode
  // block (`sandbox: {}`), which every other reader treats as an ACTIVE jail,
  // was skipped and left its OS user behind, while the "none" and "disabled"
  // opt-out spellings were deprovisioned for no reason.
  if (params.deprovisionSandbox !== false && isActiveSandboxMode(agentEntry?.sandbox)) {
    try {
      const { deprovisionSandboxUser } = await import("./create.js");
      await deprovisionSandboxUser(agentId);
      record("sandbox_deprovision", true, "attempted (best-effort) — verify with `sandbox-agent check`");
    } catch (err) {
      record("sandbox_deprovision", false, String(err));
    }
  }

  // 6) Plugin DB records.
  try {
    // Memory Space registrations first, while the workspace rows that locate
    // them are still here. A row left pointing at a workspace that teardown is
    // about to remove becomes an unresolvable root, and an unresolvable root
    // faults its Space on every Engram scan (issue #342). Ownership covers
    // agent-primary Spaces; containment covers shared Spaces registered inside
    // the agent's workspace, which carry no owner and would otherwise survive.
    const { listMemorySystems, deleteMemorySystem } = await import("../../knowledge/memory-systems.js");
    const { deleteCoordinatedMemory } = await import("../../engram/coordinator-bridge.js");
    const orphaned = listMemorySystems().filter((row) => {
      if (row.owner_agent_id === agentId) {
        return true;
      }
      if (!agentWorkspace) {
        return false;
      }
      // Through the canon API: `agentWorkspace` comes from the registry entry
      // or `resolvePlayerOneWorkspacesDir`, while `row.system_root` is PERSISTED.
      // Raw, a Space written under the other spelling was not seen as living
      // under the workspace and its row was orphaned (#643's class).
      return isWithin(agentWorkspace, row.system_root);
    });
    // The coordinator's own row goes with each Space, before the registry row
    // that locates it. Deleting an agent is the commonest way a Memory Space
    // disappears, so skipping this is how `engram_memory_settings` orphans
    // accumulated in the first place (old tracker #643).
    //
    // Its Fold project goes too, the way step 2 already deletes the workspace
    // corpus project: the files stay on disk by contract, but the index is
    // derived from them and a re-forged agent's create or attach rebuilds it.
    // Left behind it was an orphan no registry row could reach -- the heal
    // sweep reports it and a later attach at the same root creates a twin
    // (mai, 2026-09-04: eight such projects from one day's readings). A
    // project another row or workspace still claims is kept; so is one Fold
    // will not release, and the step says which.
    const { deleteFoldProjectForMemorySystem } = await import("../../knowledge/fold-manager.js");
    const unregistered: string[] = [];
    for (const row of orphaned) {
      let foldNote = "";
      if (row.fold_project_id || row.fold_project) {
        try {
          const fold = await deleteFoldProjectForMemorySystem(row);
          foldNote = fold.deleted ? " (fold project deleted)" : ` (fold project kept: ${fold.reason})`;
        } catch (err) {
          foldNote = ` (fold project kept: ${err instanceof Error ? err.message : String(err)})`;
        }
      }
      await deleteCoordinatedMemory(row.slug);
      deleteMemorySystem(row.slug);
      unregistered.push(`${row.slug}${foldNote}`);
    }
    record(
      "memory_space_registrations",
      true,
      unregistered.length ? `unregistered ${unregistered.join(", ")}` : "none",
    );
  } catch (err) {
    record("memory_space_registrations", false, String(err));
  }

  // Called with or without the plugin database: without it the step fails,
  // and the agent's profile row, which is in 1p.db, still goes.
  try {
    const legacyCleanup = await forgetDeletedAgentRows(db, agentId);
    record("plugin_db_rows", true, `${legacyCleanup.legacyDefaultCount} legacy context default(s) removed`);
  } catch (err) {
    record("plugin_db_rows", false, String(err));
  }

  // 6b) Every share that names this id, before the id can be re-used
  //     (private-repo/1p/plans/shared-documents/, lanes/fold.md F13). A public link binds to
  //     an agent by NAME, so deleting the agent fails closed (the resolver
  //     answers `local` and the link suspends itself) while deleting it and
  //     re-creating a sandboxed agent under the same id would re-point a live
  //     public address at a different agent's role and knowledge, under a
  //     consent the operator gave for the one that is gone. So the link is
  //     closed rather than suspended (`closeOpenPublicationsForAgent`): re-opening
  //     must be a fresh decision with a fresh address. The invites into its
  //     hosted chats end, and its other shares go to core's entry point once.
  //     Dynamically imported to match this file's deferred-db idiom, and
  //     best-effort like every other step after the prune.
  try {
    const { closeSharesForDeletedAgent, describeDeletedAgentShares } = await import("../../a2a/open/agent-deleted.js");
    record("shares", true, describeDeletedAgentShares(await closeSharesForDeletedAgent(agentId)));
  } catch (err) {
    record("shares", false, String(err));
  }

  // 7) Persisted profile.json. Disk is the only source of truth now -- there
  //    is no in-memory registry to unregister from -- but drop the runtime's
  //    cached copy too so a recreated agent on the same id cannot inherit the
  //    dead agent's role, domain and strengths.
  try {
    const { clearAgentProfileCache } = await import("../agent-registry.js");
    await fs.unlink(playerOneStatePath("agents", agentId, "profile.json")).catch(() => {});
    clearAgentProfileCache(agentId);
    record("registry_and_profile", true);
  } catch (err) {
    record("registry_and_profile", false, String(err));
  }

  // 8) preloadSkills entry in plugin-state.json.
  try {
    const pluginStatePath = playerOneStatePath("extensions", "team-orchestration", "plugin-state.json");
    const raw = await fs.readFile(pluginStatePath, "utf-8");
    const state = JSON.parse(raw);
    if (state.preloadSkills?.[agentId]) {
      delete state.preloadSkills[agentId];
      await fs.writeFile(pluginStatePath, JSON.stringify(state, null, 2) + "\n", "utf-8");
    }
    record("preload_skills", true);
  } catch {
    record("preload_skills", true, "no plugin-state entry");
  }

  // 9) Optional data trash (the RPC/UI path). `trashAgentData` is the one
  //    implementation, shared with the gateway RPC and the CLI command.
  if (trashData) {
    try {
      const report = await trashAgentData({ agentId, workspaceDir: agentWorkspace });
      record(
        "trash_data",
        report.failed.length === 0,
        report.failed.length > 0
          ? `${report.failed.length} path(s) could not be moved: ${report.failed.map((failure) => `${failure.path} (${failure.error})`).join("; ")}`
          : undefined,
      );
    } catch (err) {
      record("trash_data", false, String(err));
    }
  }

  return { steps, registrationRemoved, ...(softConfigWarning ? { softConfigWarning } : {}) };
}
