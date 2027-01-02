/**
 * The one removal of everything stored about an agent, for every path that
 * deletes one: the teardown behind `agent.delete` and `agent_delete` (and a
 * failed creation's rollback), the `agents.delete` RPC, the removal of an
 * imported agent, and the CLI's `agents delete`.
 *
 * WHAT IT IS NOT. The registration prune (the `agents.list` entry, agent.json
 * and the deletion tombstone) defines the delete and commits first, in the
 * caller; the workspace, with the agent's prompt-config.json in it, is kept or
 * trashed by the caller's choice. Both stay where they were.
 *
 * WHAT IT IS. One list of every other place, each attempted whatever the
 * others did, each reported. Before it the list was in three callers and
 * differed in each: the teardown looked for the preload list at a path the
 * file had not been at since the plugin moved into core, so it never removed
 * one; nothing removed the owner, the title or the usage count; and the CLI
 * removed the profile row and the tool override and no catalogue row, so a
 * project went on listing the agent. What a delete leaves behind is what the
 * next agent of that id is given.
 *
 * NOT ALL OR NOTHING, and it cannot be: the places are five stores with no
 * transaction across them (the orchestration store, 1p.db, routing.db,
 * plugin-state.json and exec-approvals.json, plus the card file), and the
 * registration is already gone when this runs, so there is nothing to roll
 * back to. Within a store it is as whole as the store allows: the five
 * plugin-state sections go in one write of the file, or none do. Across stores
 * a place that fails is reported by name and the rest still go. Nothing
 * retries it: what it left stays until
 * a later delete of the id or a repair by hand.
 *
 * `store` is the orchestration store the caller opened, null when it could
 * not be opened, or the function that opens it. A caller with no store of its
 * own passes the opener, never its result, so an open that throws is caught
 * here and costs only the places that are in that store. The modules those
 * places belong to are imported as each is reached: a caller that only prunes
 * a registration must not load them.
 */
import fs from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { revokeOrdinaryHarnessComputerConsent } from "../agent-harness/ordinary-computer-consent.js";
import { getAgentHarness, removeAgentHarness } from "../agent-harness/store.js";
import { deleteAgentProfileRow } from "../agent-profiles/store.js";
import { removeAllAgentOwnMcpServers } from "../harness-mcp-own-store.js";
import { updatePluginStateFile } from "./plugin-state-file.js";
import { adoptPluginStateSections, AGENT_KEYED_SECTIONS, forgetAgentsInPluginState } from "./plugin-state-sections.js";

const log = createSubsystemLogger("agent-record");

/** Every place the removal covers, in the order it visits them. */
export const STORED_PLACES = [
  /** The agent's workspace rows, with their mount points, sync state and links (orchestration store). */
  "workspace_rows",
  /** Update notes already applied to it (orchestration store). */
  "applied_updates",
  /** Its tags (orchestration store). */
  "tags",
  /** Its project memberships and global links (1p.db). */
  "project_links",
  /** Its contact card, which holds its name (orchestration store). */
  "contact_card",
  /** What it recorded for its owner (1p.db). */
  "sandbox_suggestions",
  /** Its legacy context defaults (orchestration store), which follow the project links. */
  "legacy_context_defaults",
  /** Its row of agent_profiles (1p.db). */
  "profile_row",
  /**
   * Its own harness homes (`agents/harnesses/agent-homes.ts`: Gemini CLI's per-agent home behind Arc's endpoint, with
   * the memory, extensions and sessions Gemini CLI keeps there), in the state dir through the held walk, and on the
   * paired computer its row names when that is connected. Before its harness row, which names the computer.
   */
  "harness_homes",
  /** Its row of agent_harness (1p.db), when it is a harness agent. */
  "harness_row",
  /** Its stored paired-computer consent for unsandboxed ordinary-agent harness starts. */
  "ordinary_harness_computer_consent",
  /** Its own MCP servers (1p.db `agent_mcp_servers`), when it is a harness agent that added any. */
  "own_mcp_servers",
  /** The Vault's grants to it as a harness recipient, so a new agent of the id is given none of them. */
  "vault_harness_grants",
  /** Its memberships of teams (1p.db). */
  "team_memberships",
  /** The account pool set as its own (routing.db `agent_pools`), so a new agent of the id does not pay from it. */
  "account_pool",
  /** Its tool override, owner, title, preload list and usage count (plugin-state.json). */
  "plugin_state",
  /** Its permission mode and always-allow list (exec-approvals.json, under the config home). */
  "exec_approvals",
  /** Its card, agents/<id>/profile.json, and the cached copy. */
  "card",
] as const;

export type StoredPlace = (typeof STORED_PLACES)[number];

export type RemovalStep = { place: StoredPlace; ok: boolean; note?: string };

export type RemovalReport = { steps: RemovalStep[] };

type OpenedStore = { db: DatabaseSync } | { db: null; why: string };

function openStore(store: DatabaseSync | null | (() => DatabaseSync)): OpenedStore {
  try {
    const db = typeof store === "function" ? store() : store;
    return db ? { db } : { db: null, why: "the orchestration store is unavailable" };
  } catch (error) {
    return { db: null, why: `the orchestration store could not be opened: ${formatErrorMessage(error)}` };
  }
}

/** Never throws: a place that could not be removed is a step with `ok: false`. */
export async function removeAgentRecord(
  agentId: string,
  deps: { store: DatabaseSync | null | (() => DatabaseSync) },
): Promise<RemovalReport> {
  const steps: RemovalStep[] = [];
  const attempt = async (place: StoredPlace, remove: () => Promise<string | void> | string | void) => {
    try {
      const note = await remove();
      steps.push(note ? { place, ok: true, note } : { place, ok: true });
    } catch (error) {
      steps.push({ place, ok: false, note: formatErrorMessage(error) });
    }
  };
  const store = openStore(deps.store);
  /** A place in the orchestration store: not reached for when that store is missing. */
  const inStore = async (place: StoredPlace, remove: (db: DatabaseSync) => Promise<string | void> | string | void) =>
    await attempt(place, () => {
      if (!store.db) {
        throw new Error(store.why);
      }
      return remove(store.db);
    });

  await inStore("workspace_rows", async () => {
    const { forgetAgentWorkspaces } = await import("../../workspaces/manager.js");
    forgetAgentWorkspaces(agentId);
  });
  await inStore("applied_updates", (db) => {
    db.prepare("DELETE FROM applied_updates WHERE agentId = ?").run(agentId);
  });
  await inStore("tags", (db) => {
    db.prepare("DELETE FROM agent_tags WHERE agentId = ?").run(agentId);
  });
  await attempt("project_links", async () => {
    const { deleteLinksForEntity } = await import("../../projects/store.js");
    deleteLinksForEntity("agent", agentId);
  });
  // An agent re-created under the same id is named afresh, not after its predecessor.
  await inStore("contact_card", async () => {
    const { deleteAgentCard } = await import("../../flowdown/runtime/agent-card.js");
    deleteAgentCard(agentId);
  });
  // So a new agent of the id does not show its owner a predecessor's visitors.
  await attempt("sandbox_suggestions", async () => {
    const { forgetSandboxSuggestions } = await import("../sandbox/suggestions/store.js");
    forgetSandboxSuggestions(agentId);
  });
  // The one step that waits on another: the cleanup retires the defaults of an
  // agent whose project membership is gone, and repairs sources by that fact.
  const linksRemoved = steps.some((step) => step.place === "project_links" && step.ok);
  await inStore("legacy_context_defaults", async () => {
    if (!linksRemoved) {
      throw new Error("not attempted: its project links were not removed, and this cleanup follows them");
    }
    const { cleanupDeletedAgentLegacyContextDefaults } = await import("../../context-sources/service.js");
    return `${cleanupDeletedAgentLegacyContextDefaults(agentId).legacyDefaultCount} removed`;
  });
  // A profile somebody chose is the one row here that decides what the next
  // agent of this id is, and it is not in the store that may be missing.
  await attempt("profile_row", () => {
    deleteAgentProfileRow(agentId);
  });
  // A new agent of the id is handed none of its predecessor's harness memory or sessions (lane T's live check, 22 Nov
  // 2026). The agent's running harness work has ended before this (`registry/delete.ts`, step 0).
  await attempt("harness_homes", async () => {
    const { removeAgentHomes, removeHarnessAgentHomes } = await import("../harnesses/agent-homes.js");
    const { readMachine } = await import("../../machines/store.js");
    const { getAcpRuntimeBackend } = await import("../../acp/runtime/registry.js");
    const runtime = getAcpRuntimeBackend()?.runtime;
    const removeOnComputer = runtime?.removeAgentHomes?.bind(runtime);
    return await removeAgentHomes(agentId, {
      removeLocal: (id) => removeHarnessAgentHomes(id),
      computerOf: (id) => {
        const machine = getAgentHarness(id)?.machine;
        const record = machine ? readMachine(machine) : undefined;
        return record?.kind === "sidekick" ? { name: record.name, nodeId: record.nodeId } : undefined;
      },
      ...(removeOnComputer ? { removeOnComputer: (id, computer) => removeOnComputer({ agentId: id, computer }) } : {}),
    });
  });
  // A new agent of the id is no harness agent until it is made one.
  await attempt("harness_row", () => {
    removeAgentHarness(agentId);
  });
  // A new agent of the id must ask the operator again before running unsandboxed on a paired computer.
  await attempt("ordinary_harness_computer_consent", () => {
    const removed = revokeOrdinaryHarnessComputerConsent({ agentId, reason: "agent_deleted" });
    return removed > 0 ? `${removed} removed` : "no entry";
  });
  // A new agent of the id is given none of them.
  await attempt("own_mcp_servers", () => {
    removeAllAgentOwnMcpServers(agentId);
  });
  // A new agent of the id is a stranger to the Vault (security review of arc/ha-int, L15).
  await attempt("vault_harness_grants", async () => {
    const { getVaultService } = await import("../../vault/runtime.js");
    const removed = await (await getVaultService()).forgetHarnessRecipient(agentId);
    return removed > 0 ? `${removed} removed` : "no entry";
  });
  // A new agent of the id must not join its predecessor's teams, and a member
  // that reported to it reports to nobody rather than to a stranger. Through
  // the teams module's own removal, which also announces each team it changed.
  await attempt("team_memberships", async () => {
    const { forgetAgentTeamMemberships } = await import("../../teams/forget.js");
    const { teamIds } = await forgetAgentTeamMemberships(agentId);
    return teamIds.length > 0 ? `removed from ${teamIds.length} team${teamIds.length === 1 ? "" : "s"}` : "no entry";
  });
  // A new agent of the id pays as its project says until somebody sets a pool for it.
  await attempt("account_pool", async () => {
    const { clearAgentPool } = await import("../routing/pools-store.js");
    if (!clearAgentPool(agentId)) {
      return "no entry";
    }
    const { emitRouteEvent } = await import("../routing/events.js");
    emitRouteEvent({ type: "route.table_updated" });
    return "removed";
  });
  // One write for the five sections. The stored override would give a new
  // agent of the id its predecessor's tool group and denied tools at the next
  // boot; the others, its owner, title, preload list and place in the ranking.
  await attempt("plugin_state", async () => {
    const written = await updatePluginStateFile((state) => ({
      removed: forgetAgentsInPluginState(state, AGENT_KEYED_SECTIONS, (id) => id === agentId),
      state,
    }));
    adoptPluginStateSections(written.state, AGENT_KEYED_SECTIONS);
    const sections = Object.keys(written.removed);
    if (sections.length === 0) {
      return "no entry";
    }
    // The tool override is in a file the config audit does not cover, so its
    // removal says so here, as every other write of it does.
    log.info(`removed ${agentId} from plugin-state: ${sections.join(", ")}`);
    return `removed from ${sections.join(", ")}`;
  });
  // Through the approvals file's own owner. Left behind, a new agent of the id
  // would run under its predecessor's permission mode, with every command the
  // predecessor was always allowed.
  await attempt("exec_approvals", async () => {
    const { forgetExecApprovalsAgent } = await import("../../infra/exec-approvals.js");
    return forgetExecApprovalsAgent(agentId) ? "removed" : "no entry";
  });
  // The registration prune has usually taken the file already; the cached copy
  // is what a re-created agent of the id would otherwise be read from.
  await attempt("card", async () => {
    const { agentProfilePath, clearAgentProfileCache } = await import("../agent-registry.js");
    await fs.rm(agentProfilePath(agentId), { force: true });
    clearAgentProfileCache(agentId);
  });
  return { steps };
}

/** The places a removal could not clear, as one sentence for a log line, or undefined when it cleared them all. */
export function describeRemovalFailures(report: RemovalReport): string | undefined {
  const failed = report.steps.filter((step) => !step.ok);
  return failed.length > 0
    ? failed.map((step) => `${step.place}${step.note ? ` (${step.note})` : ""}`).join("; ")
    : undefined;
}
