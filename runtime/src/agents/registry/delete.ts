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
 *
 * What is STORED about the agent (its catalogue rows, profile row, team
 * memberships, the five plugin-state sections, its exec approvals and its
 * card) is not listed here:
 * it is removed by the one removal every delete shares, `agent-record/remove.ts`.
 */

import type { DatabaseSync } from "node:sqlite";
import * as nodePath from "path";
import { isWithin, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { partitionBindingsForDeletedAgent } from "../../config/bindings.js";
import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { removeAgentRecord } from "../agent-record/remove.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";
import { isEffectiveSandboxActive } from "../sandbox/sandboxed-agents.js";
import { archiveAgentFiles } from "./archive-agent-files.js";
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
  let committedDefaultSandbox: unknown;
  let pruneSkipReason: "concurrent_create" | "missing" | null = null;
  try {
    let removedRouteBindings = 0;
    let removedDeliveryPins = 0;
    const pruneOutcome = await mutateConfigFile(
      (fresh) => {
        committedDefaultSandbox = fresh?.agents?.defaults?.sandbox;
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

  // 0) What the agent's chats have running ends, as a stop ends it: the
  //    harnesses they started, with every process of a running turn and their
  //    key files, and the seat keys made for the agent (`gateway/chat-work-end.ts`).
  //    Not on a create rollback, whose agent never had a chat.
  if (!params.abortPruneIfRegistered) {
    try {
      const { endWorkOfRemovedAgent } = await import("../../gateway/chat-work-end.js");
      const ended = await endWorkOfRemovedAgent(normalizeAgentId(agentId));
      record("running_work", true, ended.length > 0 ? `ended ${ended.length}` : "none");
    } catch (err) {
      record("running_work", false, String(err));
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
          const archived = await archiveAgentFiles({ agentWorkspace, defaultWorkspace: defaultPath, agentId });
          const leftOut =
            archived.sharedFilesLeftOut > 0 ? `${archived.sharedFilesLeftOut} hard-linked files left out` : "";
          if (archived.notCopied.size > 0) {
            const reasons = [...archived.notCopied].map(([reason, count]) => `${count} ${reason}`).join(", ");
            record(
              "move_files_to_default",
              false,
              [`entries not copied: ${reasons}`, leftOut].filter(Boolean).join("; "),
            );
          } else {
            record("move_files_to_default", true, leftOut || undefined);
          }
        } else {
          record("move_files_to_default", true);
        }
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
      // Each drive once, however many folders it is mounted on; one whose row is gone has nothing left to disconnect.
      const remotes = db
        .prepare(
          `SELECT id, provider, label, connectionRefId FROM workspace_remotes WHERE id IN (
             SELECT m.remoteId FROM workspace_mount_points m JOIN workspaces w ON w.id = m.workspaceId
             WHERE w.agentId = ?)
           ORDER BY id`,
        )
        .all(agentId) as Array<{ id: string; provider: string; label: string | null; connectionRefId: string | null }>;
      const kept: string[] = [];
      const failed: string[] = [];
      for (const remote of remotes) {
        const name = remote.label ? `${remote.label} (${remote.provider})` : remote.provider;
        if (remote.connectionRefId) {
          // A project's own connection: the disconnect refuses it to a caller outside that project, as this one is.
          kept.push(name);
          continue;
        }
        try {
          await workspaceRemotesDisconnect({ remoteId: remote.id, removeConfig: true });
        } catch (err) {
          failed.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const notes = [
        ...(failed.length > 0 ? [`still connected, the disconnect failed: ${failed.join("; ")}`] : []),
        ...(kept.length > 0 ? [`left connected, they belong to a project: ${kept.join(", ")}`] : []),
      ];
      record("workspace_remotes", failed.length === 0, notes.join(". ") || undefined);
    } catch (err) {
      record("workspace_remotes", false, String(err));
    }
  }

  // 4) Deprovision the OS-level sandbox (oc-<id> uid, keys, sshd drop-in) for
  //    sandboxed agents. The CLI call is best-effort by design, so report
  //    "attempted" — `sandbox-agent check <id>` is the ground truth.
  // The shared effective-mode classifier rather than a local mode test (#649).
  // A mode-less entry block inherits `agents.defaults.sandbox`
  // (resolving to "off" when defaults also omit a mode), and explicit opt-out
  // spellings ("off", "none", "disabled") are not deprovisioned for no reason.
  if (params.deprovisionSandbox !== false && isEffectiveSandboxActive(agentEntry, committedDefaultSandbox)) {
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

  // 6a) Everything stored about the agent, through the one removal every
  //    delete shares: its catalogue rows, its profile row, its team
  //    memberships, its entries in the five plugin-state sections, its permission mode and always-allow list,
  //    and its card with the cached copy. One step
  //    in this report for each place, named `stored_<place>`. Called with or
  //    without the plugin database: without it the places in that database
  //    fail by name and every other place still goes. After the Memory Space
  //    step, which needs the workspace rows this removes.
  for (const step of (await removeAgentRecord(agentId, { store: db })).steps) {
    record(`stored_${step.place}`, step.ok, step.note);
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

  // 7) Optional data trash (the RPC/UI path). `trashAgentData` is the one
  //    implementation, shared with the gateway RPC and the CLI command.
  if (trashData) {
    try {
      // A configured `agentDir` outside the state directory goes too, as the
      // `agents.delete` RPC and the CLI's own delete take it; one inside the
      // state directory or the workspace has moved with its parent.
      const report = await trashAgentData({
        agentId,
        workspaceDir: agentWorkspace,
        extraDirs: [typeof agentEntry.agentDir === "string" ? agentEntry.agentDir : undefined],
      });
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
