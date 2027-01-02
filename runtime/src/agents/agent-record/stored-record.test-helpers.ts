/**
 * For the tests of each delete path (the teardown, the `agents.delete` RPC,
 * the CLI): give an agent an entry in every place the one removal covers, and
 * ask every place whether it still names the agent. One list, so a path's test
 * cannot pass by not looking at a place.
 */
import fs from "node:fs";
import path from "node:path";
import { readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import { ensureAgentCard } from "../../flowdown/runtime/agent-card.js";
import { loadExecApprovals, saveExecApprovals } from "../../infra/exec-approvals.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { createProject, ensureEntityLinked, listProjectsForEntity } from "../../projects/store.js";
import { listTeamMemberAgentIds } from "../../teams/store.js";
import { teamAgentKey } from "../../teams/validate.js";
import { createTeam } from "../../teams/write.js";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "../agent-harness/store.js";
import { readAgentProfileRow, recordChosenAgentProfile } from "../agent-profiles/store.js";
import { agentProfilePath } from "../agent-registry.js";
import { listAgentOwnMcpServers, putAgentOwnMcpServer } from "../harness-mcp-own-store.js";
import { harnessAgentHomes } from "../harnesses/agent-homes.js";
import { persistPreloadSkills } from "../registry/preload-skills.js";
import { getAgentTitle, setAgentTitle } from "../registry/title.js";
import { readAgentPool, writeAgentPool } from "../routing/pools-store.js";
import { getAgentOwner, setAgentOwner } from "../sandbox/ownership.js";
import { countPendingSandboxSuggestions } from "../sandbox/suggestions/store.js";
import { getAgentTags, setAgentTags } from "../tags/store.js";
import { getAgentToolConfig, setAgentToolConfig } from "../tools/registry/agent-tool-config.js";
import { AGENT_USAGE_STATE_KEY } from "../usage/rpc.js";
import { pluginStateFilePath, updatePluginStateFile } from "./plugin-state-file.js";
import { AGENT_KEYED_SECTIONS } from "./plugin-state-sections.js";

/** An entry for the agent in all five sections of plugin-state.json, through each section's own writer. */
export async function seedPluginStateRecord(agentId: string): Promise<void> {
  await setAgentToolConfig(agentId, { group: "worker", deny: ["exec"] });
  await setAgentOwner(agentId, "main");
  await setAgentTitle(agentId, "Researcher");
  await persistPreloadSkills(agentId, ["github"]);
  await updatePluginStateFile((state) => {
    state[AGENT_USAGE_STATE_KEY] = {
      ...(state[AGENT_USAGE_STATE_KEY] as Record<string, unknown> | undefined),
      [agentId]: { count: 3, lastUsedAt: 1_700_000_000_000 },
    };
  });
}

/** A permission mode and an always-allowed command of the agent's own, in the approvals file under the config home. */
export function seedExecApprovals(agentId: string): void {
  const file = loadExecApprovals();
  saveExecApprovals({
    ...file,
    agents: {
      ...file.agents,
      [agentId]: { mode: "everything", allowlist: [{ id: `allow-${agentId}`, pattern: "/usr/bin/rg" }] },
    },
  });
}

/** Whether the approvals file holds an entry of the agent's own. */
export function execApprovalsName(agentId: string): boolean {
  return Object.hasOwn(loadExecApprovals().agents ?? {}, agentId);
}

/**
 * The plugin-state entries, the agent's exec approvals, and the rows a delete
 * has to take from the two databases: a chosen profile, a tag, an applied
 * update, a project membership and a contact card. Needs the orchestration
 * store and 1p.db to open.
 */
/** What a Gemini CLI session leaves in the agent's own home: its memory and a saved session. */
export function seedHarnessAgentHomes(agentId: string): void {
  for (const home of harnessAgentHomes(agentId)) {
    fs.mkdirSync(path.join(home.dir, ".gemini", "tmp", "chats"), { recursive: true });
    fs.writeFileSync(path.join(home.dir, ".gemini", "GEMINI.md"), `- ${agentId}'s own memory\n`);
    fs.writeFileSync(path.join(home.dir, ".gemini", "tmp", "chats", "session-1.json"), "{}");
  }
}

export async function seedStoredRecord(agentId: string): Promise<void> {
  await seedPluginStateRecord(agentId);
  seedHarnessAgentHomes(agentId);
  seedExecApprovals(agentId);
  await recordChosenAgentProfile({ agentId, profile: "worker" });
  await setAgentHarness(defaultAgentHarnessRow(agentId, "claude"));
  await putAgentOwnMcpServer({
    agentId,
    name: "notes",
    entry: { command: "npx", args: ["notes-mcp"] },
    approval: "none",
  });
  setAgentTags(agentId, ["research"]);
  writeAgentPool(agentId, "studio");
  getOrchestrationDb()
    .prepare("INSERT OR REPLACE INTO applied_updates (filename, type, agentId, appliedAt) VALUES (?, ?, ?, ?)")
    .run("0001-example.md", "note", agentId, "2026-11-11T00:00:00.000Z");
  ensureEntityLinked("agent", agentId, [createProject({ name: `Project of ${agentId}` }).id]);
  ensureAgentCard({ agentId, name: "Researcher" });
  const made = await createTeam(
    { name: `Team of ${agentId}`, members: [{ agentId }] },
    {
      now: () => "2026-11-11T00:00:00.000Z",
      agents: () => ({ isRegistered: () => true, jailStatus: () => "not_jailed", profile: () => "worker" }),
      newId: () => `team-of-${agentId}`,
    },
  );
  if (!made.ok) {
    throw new Error(`seed: the team was refused (${made.code})`);
  }
}

/** The sections of plugin-state.json on disk that hold an entry for the agent. */
export function pluginStateSectionsNaming(agentId: string): string[] {
  let state: Record<string, unknown> = {};
  try {
    state = JSON.parse(fs.readFileSync(pluginStateFilePath(), "utf8")) as Record<string, unknown>;
  } catch {
    // No file names nobody.
  }
  return AGENT_KEYED_SECTIONS.map((section) => section.key).filter((key) => {
    const section = state[key];
    return Boolean(section) && typeof section === "object" && agentId in (section as Record<string, unknown>);
  });
}

/** Every place that still names the agent, by place. Empty after a delete that left nothing. */
export function storedRecordLeftovers(agentId: string): string[] {
  const db = getOrchestrationDb();
  const count = (table: string) =>
    Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE agentId = ?`).get(agentId) as { n: number } | undefined)
        ?.n ?? 0,
    );
  const places: Array<[string, boolean]> = [
    ...pluginStateSectionsNaming(agentId).map((key): [string, boolean] => [`plugin_state.${key}`, true]),
    ["cache.toolConfig", getAgentToolConfig(agentId) !== null],
    ["cache.ownerAgent", getAgentOwner(agentId) !== null],
    ["cache.agentTitle", getAgentTitle(agentId) !== null],
    ["profile_row", readAgentProfileRow(agentId) !== undefined],
    ["harness_row", getAgentHarness(agentId) !== undefined],
    ["own_mcp_servers", listAgentOwnMcpServers(agentId).length > 0],
    ["harness_homes", harnessAgentHomes(agentId).some((home) => fs.existsSync(home.dir))],
    ["tags", getAgentTags(agentId).length > 0],
    ["applied_updates", count("applied_updates") > 0],
    ["workspace_rows", count("workspaces") > 0],
    ["project_links", listProjectsForEntity("agent", agentId).length > 0],
    ["contact_card", readAgentCardName(agentId) !== undefined],
    ["sandbox_suggestions", countPendingSandboxSuggestions(agentId) > 0],
    ["exec_approvals", execApprovalsName(agentId)],
    ["team_memberships", listTeamMemberAgentIds().includes(teamAgentKey(agentId) ?? agentId)],
    ["account_pool", readAgentPool(agentId) !== undefined],
    ["card", fs.existsSync(agentProfilePath(agentId))],
  ];
  return places.filter(([, named]) => named).map(([place]) => place);
}
