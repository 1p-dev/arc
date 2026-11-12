/**
 * Tool: agent_delete — the SAFE way to remove an agent's registration.
 *
 * Directly editing 1p.json is forbidden (a bad write can break the
 * runtime), and the admin TOOL surface had create/update/inspect but no
 * delete — so test/reset workflows had no legitimate teardown path (gap
 * flagged 2026-07-03 while resetting a test agent). This tool is that path,
 * and it is deliberately CONFIRM-LOCKED and conservative:
 *
 *   - PREVIEW BY DEFAULT. Without `confirm: "<agentId>"` (the exact id,
 *     typed back) nothing is changed — the call returns what would be
 *     removed, what stays, and what will BREAK (channel bindings go dead,
 *     cron jobs fail closed until repointed or deleted).
 *   - REFUSES protected agents: `main`, the config's default agent, and
 *     core-provisioned agents (`ensureCoreAgents` re-creates those every
 *     boot, so "deleting" one just resurrects it silently).
 *   - FULL teardown via the shared core (the runtime's
 *     agents/registry/delete.ts — the same
 *     steps the agent.delete RPC runs): registration file + tombstone +
 *     agents.list, security-group + credentials symlink, fold detach,
 *     plugin DB rows, in-memory registry + profile.json, preloadSkills,
 *     and sandbox uid deprovision for jailed agents.
 *   - NEVER DESTROYS DATA: the workspace, session transcripts, and any
 *     memory systems stay on disk and are listed in the response (the RPC
 *     path is the one that trashes; this tool passes trashData: false).
 *
 * Registered in TOOLS_PROVISIONING (owner tier, never sandbox-reachable,
 * never aliasable via the NEVER_ALIASABLE floor).
 */

import * as fsSync from "node:fs";
import { isSamePath, isWithin } from "../../canon/paths.js";
import { playerOneStatePath, resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { readAgentEntryFile } from "../../config/agent-files.js";
import { partitionBindingsForDeletedAgent } from "../../config/bindings.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import { listMemorySystems } from "../../knowledge/memory-systems.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import { systemAgentRefusal } from "../policy/system-agents.js";
import { isCoreAgentId } from "../registry/agent-entry-canon.js";
import { teardownAgentRegistration } from "../registry/delete.js";

function jsonText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

function err(code: string, message: string) {
  return jsonText({ deleted: false, error: code, message });
}

/** Composed config + the agent's entry, without holding the lock (preview
 *  path; the core re-reads fresh under the lock at execute time). */
function readComposedConfig(): Record<string, any> | undefined {
  try {
    const raw = fsSync.readFileSync(resolvePlayerOneConfigPath(), "utf-8");
    return composeAgentsIntoConfig(JSON.parse(raw) as Record<string, any>);
  } catch {
    return undefined;
  }
}

function findAgentEntry(config: Record<string, any> | undefined, agentId: string): Record<string, any> | undefined {
  const fileEntry = readAgentEntryFile(agentId);
  if (fileEntry) {
    return fileEntry;
  }
  const list = config?.agents?.list;
  if (!Array.isArray(list)) {
    return undefined;
  }
  return list.find((a: any) => a?.id === agentId);
}

/**
 * What deletion will remove from `bindings`, named so the operator can see
 * WHICH routes rather than a count.
 *
 * Uses the same partition the teardown applies, so the preview cannot promise
 * something different from what happens. The previous version read `b.channel`
 * and `b.scope` against a shape that is `{agentId, match:{channel, accountId,
 * peer}}`, so every field came back undefined and it printed the literal string
 * "binding"; and it filtered on `agentId`, which delivery pins do not carry, so
 * pins were not listed at all.
 */
function bindingsForAgent(
  config: Record<string, any> | undefined,
  agentId: string,
): { routes: string[]; pins: string[] } {
  const partition = partitionBindingsForDeletedAgent(config?.bindings, agentId);
  return {
    routes: partition.removedRoutes.map((b: any) => {
      const m = b?.match ?? {};
      return [m.channel, m.accountId, m.peer?.id].filter(Boolean).join("/") || "route binding";
    }),
    // A pin names a session and a destination; both matter to an operator
    // deciding whether they still need it.
    pins: partition.removedPins.map((b: any) => {
      const d = b?.destination ?? {};
      return `${b?.sessionKey} -> ${[d.channel, d.accountId, d.to].filter(Boolean).join("/")}`;
    }),
  };
}

/** Cron jobs pinned to this agent fail closed after deletion until the operator
 *  repoints or deletes them. */
function cronJobsForAgent(agentId: string): string[] {
  try {
    const raw = fsSync.readFileSync(playerOneStatePath("cron", "jobs.json"), "utf-8");
    const store = JSON.parse(raw);
    const jobs = Array.isArray(store?.jobs) ? store.jobs : [];
    return jobs.filter((j: any) => j?.agentId === agentId).map((j: any) => String(j?.name || j?.id || "job"));
  } catch {
    return [];
  }
}

/** What deletion deliberately leaves on disk, so the response can say so. */
function describeLeftovers(agentId: string, workspace: string | undefined) {
  let workspaceExists = false;
  if (workspace) {
    try {
      workspaceExists = fsSync.statSync(workspace).isDirectory();
    } catch {
      /* absent */
    }
  }
  let sessionCount = 0;
  try {
    sessionCount = fsSync
      .readdirSync(playerOneStatePath("agents", agentId, "sessions"))
      .filter((f) => f.endsWith(".jsonl")).length;
  } catch {
    /* no sessions dir */
  }

  // Memory systems living under the agent's workspace. Rows are left intact —
  // memory is data, and rows without an agent still render on the Memories page.
  let memorySystems: string[] = [];
  if (workspace) {
    try {
      memorySystems = listMemorySystems()
        // Through the canon API: `workspace` is the agent's configured or
        // resolver-derived workspace, while both memory-system columns are
        // PERSISTED. Raw (and with no `path.resolve` on either side), a row
        // written under the other spelling was left out of the leftovers
        // report and its Memory Space was silently orphaned.
        .filter(
          (r) =>
            (isWithin(workspace, r.system_root) && !isSamePath(workspace, r.system_root)) ||
            isSamePath(r.workspace_path, workspace),
        )
        .map((r) => r.slug);
    } catch {
      /* registry unavailable — leave the list empty */
    }
  }

  return {
    workspace: workspace ?? null,
    workspace_exists: workspaceExists,
    session_transcripts: sessionCount,
    memory_systems: memorySystems,
  };
}

export function createAgentDeleteTool() {
  return {
    name: "agent_delete",
    label: "Delete Agent",
    description:
      "Safely remove an agent from the platform (the ONLY sanctioned delete path — never edit 1p.json by hand). CONFIRM-LOCKED: called without `confirm`, it changes NOTHING and returns a preview of exactly what would be removed, what stays, and what breaks (channel bindings go dead; cron jobs fail closed until repointed or deleted); to execute, call again with `confirm` set to the exact agentId. Runs the full teardown: registration + deletion tombstone, security group + credentials unlink, fold detach, plugin DB rows, agent registry + profile, preloadSkills, and sandbox uid deprovision for jailed agents. Deliberately does NOT delete data: the workspace, session transcripts, and memory systems stay on disk and are listed in the response. Refuses main, the default agent, system agents (`protected_system_agent`), and core-provisioned agents (boot re-creates those).",
    parameters: {
      type: "object",
      required: ["agentId"],
      properties: {
        agentId: { type: "string", description: "Id of the agent to delete." },
        confirm: {
          type: "string",
          description:
            "The confirm lock: must be the EXACT agentId, typed again. Omit for a no-change preview of what deletion would do.",
        },
        deprovision_sandbox: {
          type: "boolean",
          description: "For sandboxed agents: also remove the jail uid via the sandbox-agent CLI (default true).",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown> = {}) {
      const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
      if (!agentId) {
        return err("invalid_agentId", "agentId is required");
      }

      if (agentId === "main") {
        return err("protected_agent", "main is the platform's own agent and cannot be deleted.");
      }
      const systemRefusal = systemAgentRefusal(agentId, "delete");
      if (systemRefusal) {
        return err(systemRefusal.error, systemRefusal.message);
      }
      if (isCoreAgentId(agentId)) {
        return err(
          "core_agent",
          `'${agentId}' is core-provisioned: ensureCoreAgents re-creates it on every boot, so deleting it would silently resurrect. Disable/repurpose it instead.`,
        );
      }

      const config = readComposedConfig();
      const entry = findAgentEntry(config, agentId);
      if (!entry) {
        return err("not_found", `no agent registered with id '${agentId}'`);
      }
      if (entry.default === true || config?.agents?.default === agentId) {
        return err("protected_agent", `'${agentId}' is the default agent and cannot be deleted.`);
      }

      const sandboxed = isAgentJailed(agentId);
      const workspace = typeof entry.workspace === "string" ? entry.workspace : undefined;
      const leftBehind = describeLeftovers(agentId, workspace);
      const { routes: deadBindings, pins: removedPins } = bindingsForAgent(config, agentId);
      const orphanCron = cronJobsForAgent(agentId);
      const breakage = {
        channel_routes_removed: deadBindings,
        delivery_pins_removed: removedPins,
        cron_jobs_blocked_until_repointed: orphanCron,
      };
      const breakageNote =
        (deadBindings.length
          ? ` ${deadBindings.length} channel route(s) will be REMOVED, so that traffic stops reaching any agent until re-bound: ${deadBindings.join(", ")}.`
          : "") +
        (removedPins.length
          ? ` ${removedPins.length} delivery pin(s) will be removed: ${removedPins.join(", ")}.`
          : "") +
        (orphanCron.length
          ? ` ${orphanCron.length} cron job(s) will fail closed until deleted/repointed: ${orphanCron.join(", ")}.`
          : "");
      const teamNote = " Its team memberships go with it.";

      // ── The confirm lock ────────────────────────────────────────────────
      if (params.confirm !== agentId) {
        return jsonText({
          deleted: false,
          requires_confirm: true,
          agentId,
          would_remove: {
            config_entry: true,
            registration_file: playerOneStatePath("agents", agentId, "agent.json"),
            security_group_and_credentials_link: true,
            registry_profile: true,
            sandbox_user: sandboxed && params.deprovision_sandbox !== false,
          },
          breaks: breakage,
          left_behind: leftBehind,
          message:
            `Nothing was changed. This is the preview. To delete '${agentId}', call agent_delete again with confirm: "${agentId}" (the exact id).` +
            breakageNote +
            teamNote +
            ` The workspace, ${leftBehind.session_transcripts} session transcript(s)` +
            (leftBehind.memory_systems.length ? ` and memory system(s) ${leftBehind.memory_systems.join(", ")}` : "") +
            ` will stay on disk.`,
        });
      }

      // ── Execute: the shared teardown core (same steps as the agent.delete
      //    RPC), keeping data (trashData: false). ──────────────────────────
      const report = await teardownAgentRegistration({
        agentId,
        agentEntry: entry,
        trashData: false,
        deprovisionSandbox: params.deprovision_sandbox !== false,
      });

      if (!report.registrationRemoved) {
        const prune = report.steps.find((s) => s.step === "registration_prune");
        return jsonText({
          deleted: false,
          error: "registration_prune_failed",
          steps: report.steps,
          message:
            `Deletion did NOT complete: the registration prune failed (${prune?.note ?? "unknown"}). ` +
            `Earlier teardown steps may have run (see steps[]); the agent is still registered — fix the cause and retry.`,
        });
      }

      try {
        emitAgentsUpdated({ action: "agent_deleted", agentId });
      } catch {
        /* UI nudge is non-fatal */
      }

      const sandboxStep = report.steps.find((s) => s.step === "sandbox_deprovision");
      return jsonText({
        deleted: true,
        agentId,
        steps: report.steps,
        ...(report.softConfigWarning ? { warning: report.softConfigWarning } : {}),
        breaks: breakage,
        left_behind: leftBehind,
        message:
          `Deleted agent '${agentId}' — registration removed and tombstoned (a stale config write can't resurrect it).` +
          (sandboxStep
            ? ` Sandbox uid deprovision ${sandboxStep.note ?? (sandboxStep.ok ? "attempted" : "FAILED")}.`
            : "") +
          breakageNote +
          teamNote +
          ` Left on disk: workspace${leftBehind.workspace_exists ? ` at ${leftBehind.workspace}` : " (absent)"}, ` +
          `${leftBehind.session_transcripts} session transcript(s)` +
          (leftBehind.memory_systems.length ? `, memory system(s): ${leftBehind.memory_systems.join(", ")}` : "") +
          ` — trash or keep as you see fit.`,
      });
    },
  };
}
