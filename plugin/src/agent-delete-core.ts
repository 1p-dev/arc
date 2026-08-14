/**
 * Shared agent-teardown core — the ONE implementation of "remove an agent
 * from the platform", used by both the `agent.delete` gateway RPC (UI path,
 * trashes data) and the `agent_delete` tool (confirm-locked chat path, keeps
 * data). Extracted from the RPC handler after the tool's adversarial review
 * found the tool-only reimplementation missed teardown steps the RPC already
 * had (security-group unassign, credentials unlink, profile.json + registry,
 * preloadSkills) — one list, two callers, no drift.
 *
 * Every step is best-effort and individually reported; the REGISTRATION
 * prune (agent.json + tombstone + agents.list) is the step that defines
 * success. The tombstone (`<state>/agents/<id>/.deleted`) is what stops
 * gateway-native config writers — which run without the plugin's config lock
 * and mirror agents.list upsert-only on every write — from silently
 * re-materialising the deleted agent's file from a stale composed list.
 * `agent_create` clears the tombstone when the id is intentionally reused.
 */

import * as fs from "fs/promises";
import * as fsSync from "node:fs";
import * as nodePath from "path";
import { getWorkspacesDir, statePath } from "./openclaw-paths.js";
import { mutateConfigFile, SKIP_WRITE } from "./config-write.js";
import { deleteLinksForEntity } from "./projects.js";
import { ENGRAM_AGENT_ID } from "./system-agent-policy.js";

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

export function agentDeletionTombstonePath(agentId: string): string {
  return statePath("agents", agentId, ".deleted");
}

/** Clear the deletion tombstone — called by agent_create when an id is intentionally reused. */
export function clearAgentDeletionTombstone(agentId: string): void {
  try {
    fsSync.unlinkSync(agentDeletionTombstonePath(agentId));
  } catch {
    // no tombstone -- fine
  }
}

export async function teardownAgentRegistration(params: {
  agentId: string;
  /** The composed agents.list entry (caller has already run the guards). */
  agentEntry: Record<string, any>;
  /** Move workspace + agent dirs to <state>/.trash (the RPC/UI behaviour).
   *  The tool path leaves data in place and reports it. */
  trashData?: boolean;
  /** Copy workspace files into the default workspace first (RPC option). */
  moveFilesToDefault?: boolean;
  /** Create-rollback safety: abort the registration prune (and its agent.json
   *  unlink + deletion tombstone) when the id turns out to be REGISTERED in the
   *  fresh composed config read under the lock -- a concurrent create of the
   *  same id won while the failed create was rolling back, and pruning would
   *  durably delete the winner. Deletion callers leave this unset: for a real
   *  delete the prune must be unconditional. */
  abortPruneIfRegistered?: boolean;
  logger?: TeardownLogger;
}): Promise<TeardownReport> {
  const { agentId, agentEntry, trashData, moveFilesToDefault } = params;
  if (agentId === ENGRAM_AGENT_ID) {
    throw new Error(`${ENGRAM_AGENT_ID} is a reserved system agent and cannot be deleted`);
  }
  const log = params.logger ?? {};
  const steps: TeardownStep[] = [];
  const record = (step: string, ok: boolean, note?: string) => {
    steps.push(note ? { step, ok, note } : { step, ok });
    if (!ok) log.warn?.(`agent-teardown(${agentId}): ${step} failed${note ? `: ${note}` : ""}`);
  };

  const agentWorkspace: string =
    typeof agentEntry.workspace === "string" && agentEntry.workspace
      ? agentEntry.workspace
      : nodePath.join(getWorkspacesDir(), agentId);

  const { getDb } = await import("./db.js");
  const db = getDb();

  // 1) Optionally copy workspace files into the default workspace.
  if (moveFilesToDefault) {
    try {
      const defaultWsRow = db.prepare("SELECT localPath FROM workspaces WHERE isDefault = 1").get() as { localPath: string } | undefined;
      const defaultPath = defaultWsRow?.localPath;
      if (defaultPath && agentWorkspace) {
        const destDir = nodePath.join(defaultPath, `_archived-${agentId}`);
        await fs.mkdir(destDir, { recursive: true });
        const entries = await fs.readdir(agentWorkspace, { withFileTypes: true });
        for (const entry of entries) {
          await fs.cp(nodePath.join(agentWorkspace, entry.name), nodePath.join(destDir, entry.name), { recursive: true }).catch(() => {});
        }
      }
      record("move_files_to_default", true);
    } catch (err) {
      record("move_files_to_default", false, String(err));
    }
  }

  // 2) Detach Fold projects bound to the agent's workspaces.
  try {
    const wsRows = db.prepare("SELECT id, foldProjectId FROM workspaces WHERE agentId = ?").all(agentId) as Array<{ id: string; foldProjectId: string | null }>;
    const { isFoldConfigured } = await import("./tools/fold-client.js");
    if (isFoldConfigured()) {
      const { foldDetach } = await import("./tools/fold-manager.js");
      for (const ws of wsRows) {
        if (ws.foldProjectId) {
          try { await foldDetach(ws.id); } catch { /* non-critical */ }
        }
      }
    }
    record("fold_detach", true);
  } catch (err) {
    record("fold_detach", false, String(err));
  }

  // 3) Disconnect workspace remotes (Google Drive etc.).
  try {
    const { workspaceRemotesDisconnect } = await import("./tools/workspace-sync.js");
    const wsRows = db.prepare("SELECT id FROM workspaces WHERE agentId = ?").all(agentId) as Array<{ id: string }>;
    for (const ws of wsRows) {
      const mountRows = db.prepare("SELECT remoteId FROM workspace_mount_points WHERE workspaceId = ?").all(ws.id) as Array<{ remoteId: string }>;
      for (const mount of mountRows) {
        try { await workspaceRemotesDisconnect({ remoteId: mount.remoteId, removeConfig: true }); } catch { /* best effort */ }
      }
    }
    record("workspace_remotes", true);
  } catch (err) {
    record("workspace_remotes", false, String(err));
  }

  // 4) Deprovision the OS-level sandbox (oc-<id> uid, keys, sshd drop-in) for
  //    sandboxed agents. The CLI call is best-effort by design, so report
  //    "attempted" — `sandbox-agent check <id>` is the ground truth.
  if (agentEntry?.sandbox?.mode && agentEntry.sandbox.mode !== "off") {
    try {
      const { deprovisionSandboxUser } = await import("./tools/agent-create.js");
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
    const { listMemorySystems, deleteMemorySystem } = await import("./memory-systems.js");
    const orphaned = listMemorySystems().filter((row) => {
      if (row.owner_agent_id === agentId) return true;
      if (!agentWorkspace) return false;
      const relative = nodePath.relative(agentWorkspace, row.system_root);
      return relative === "" || (!relative.startsWith("..") && !nodePath.isAbsolute(relative));
    });
    for (const row of orphaned) deleteMemorySystem(row.slug);
    record(
      "memory_space_registrations",
      true,
      orphaned.length ? `unregistered ${orphaned.map((row) => row.slug).join(", ")}` : "none",
    );
  } catch (err) {
    record("memory_space_registrations", false, String(err));
  }

  try {
    const wsRows = db.prepare("SELECT id FROM workspaces WHERE agentId = ?").all(agentId) as Array<{ id: string }>;
    for (const ws of wsRows) {
      db.prepare("DELETE FROM workspace_mount_points WHERE workspaceId = ?").run(ws.id);
      deleteLinksForEntity("workspace", ws.id);
    }
    db.prepare("DELETE FROM workspaces WHERE agentId = ?").run(agentId);
    db.prepare("DELETE FROM applied_updates WHERE agentId = ?").run(agentId);
    db.prepare("DELETE FROM agent_tags WHERE agentId = ?").run(agentId);
    deleteLinksForEntity("agent", agentId);
    const { cleanupDeletedAgentLegacyContextDefaults } = await import("./context-sources.js");
    const legacyCleanup = cleanupDeletedAgentLegacyContextDefaults(agentId);
    record(
      "plugin_db_rows",
      true,
      `${legacyCleanup.legacyDefaultCount} legacy context default(s) removed`,
    );
  } catch (err) {
    record("plugin_db_rows", false, String(err));
  }

  // 7) Persisted profile.json. Disk is the only source of truth now -- there
  //    is no in-memory registry to unregister from -- but drop the gateway's
  //    cached copy too so a recreated agent on the same id cannot inherit the
  //    dead agent's role, domain and strengths.
  try {
    const { clearAgentProfileCache } = await import("openclaw/plugin-sdk/agent-runtime");
    await fs.unlink(statePath("agents", agentId, "profile.json")).catch(() => {});
    clearAgentProfileCache(agentId);
    record("registry_and_profile", true);
  } catch (err) {
    record("registry_and_profile", false, String(err));
  }

  // 8) preloadSkills entry in plugin-state.json.
  try {
    const pluginStatePath = statePath("extensions", "team-orchestration", "plugin-state.json");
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

  // 9) Optional data trash (the RPC/UI path).
  if (trashData) {
    try {
      const trashBase = statePath(".trash");
      await fs.mkdir(trashBase, { recursive: true });
      const ts = Date.now();
      if (agentWorkspace) {
        await fs.rename(agentWorkspace, nodePath.join(trashBase, `ws-${agentId}-${ts}`)).catch(() => {});
      }
      await fs.rename(statePath("agents", agentId), nodePath.join(trashBase, `agent-${agentId}-${ts}`)).catch(() => {});
      record("trash_data", true);
    } catch (err) {
      record("trash_data", false, String(err));
    }
  }

  // 10) THE defining step — registration prune: agent.json + tombstone +
  //     agents.list, under the plugin config lock. The tombstone goes down
  //     with the unlink so no gateway write between here and the config
  //     persist can resurrect the file.
  let registrationRemoved = false;
  let softConfigWarning: string | undefined;
  try {
    const pruneOutcome = await mutateConfigFile((fresh) => {
      // Create-rollback guard, decided UNDER the lock against the fresh
      // composed config: if the id is registered here, a concurrent create won
      // the race -- do not prune it, unlink its agent.json, or tombstone it.
      if (params.abortPruneIfRegistered) {
        const list = Array.isArray(fresh?.agents?.list) ? fresh.agents.list : [];
        if (list.some((a: any) => a?.id === agentId)) return SKIP_WRITE;
      }
      if (Array.isArray(fresh?.agents?.list)) {
        fresh.agents.list = fresh.agents.list.filter((a: any) => a?.id !== agentId);
      }
      try {
        fsSync.unlinkSync(statePath("agents", agentId, "agent.json"));
      } catch (e: any) {
        if (e?.code !== "ENOENT") throw e;
      }
      const tomb = agentDeletionTombstonePath(agentId);
      fsSync.mkdirSync(nodePath.dirname(tomb), { recursive: true });
      fsSync.writeFileSync(tomb, `${new Date().toISOString()}\n`, "utf-8");
      return true;
    });
    if (pruneOutcome === SKIP_WRITE) {
      record("registration_prune", true, "skipped: id registered under the lock (concurrent create won) -- left in place");
    } else {
      registrationRemoved = true;
      record("registration_prune", true);
    }
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (/runtime snapshot refresh failed/.test(msg)) {
      // Soft success (config-write.ts contract): the file WAS written, so the
      // deletion is durable — the running gateway just has a stale snapshot
      // until its next config reload.
      registrationRemoved = true;
      softConfigWarning = msg;
      record("registration_prune", true, `soft: ${msg}`);
    } else {
      record("registration_prune", false, msg);
    }
  }

  return { steps, registrationRemoved, ...(softConfigWarning ? { softConfigWarning } : {}) };
}
