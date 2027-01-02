/**
 * What is stored about an agent that has just been registered, settled once by
 * every path that registers one: `agent_create`, the `agents.create` RPC, the
 * CLI's `agents add`, an import, the backup applier, core provisioning and the
 * dev-fake agents (`agent-profiles/store.one-owner.test.ts` holds each to it).
 *
 * CALLED ONCE THE REGISTRATION IS DURABLE, and so only by the call that made
 * it: a same-id creation that lost the registration settles nothing, and the
 * winner's row and stored override stay the winner's.
 *
 * WHAT IT DOES, in this order, each step whatever the one before it did.
 *
 *  1. Takes what an earlier agent of the id left out of plugin-state.json, in
 *     one write of the file: the stored tool override, the owner, the title,
 *     the preload list and the usage count. A delete clears them
 *     (`remove.ts`), but a registration removed by hand, or deleted by a build
 *     from before that removal, leaves them, and the boot's one-time clear
 *     keeps the override on purpose (an agent whose registration cannot be
 *     read for one boot must not lose its denied tools). Left there, the next
 *     agent of the id would get its predecessor's tool group and denied tools
 *     at the next boot's sweep, and its title and place in the ranking now.
 *     `agent_create` writes the owner, the preload list and a given title
 *     before it registers, so it names those and they stay. The override is
 *     cleared here even when step 2 stores another, so a step 2 that fails
 *     leaves no override, never the earlier agent's.
 *     Then takes away the contact card an earlier agent of the id left, with
 *     its name, emoji and picture (`ensureAgentCard` keeps a card it finds).
 *     The RPC, the CLI and an import make the card after this call, so theirs
 *     is a new one. A caller that wrote the card before this call says so
 *     (`contactCardWrittenAtCreation`) and it stays: `agent_create`, when the
 *     card it made before registering was not already there, and the backup
 *     applier, whose card is the archive's.
 *     Then clears the account pool set for an earlier agent of the id
 *     (routing.db `agent_pools`): the new agent pays as its project says until
 *     somebody sets a pool for it. No creation path sets one before this call.
 *     One that could not be cleared is said to the creator, since it decides
 *     who pays.
 *  2. Stores the tool override of a profile the creator chose.
 *  2b. Writes the agent's row of `agent_harness` when it is a harness agent
 *     (`agent-harness/store.ts`), before its profile row: a harness profile
 *     with no harness row would be an agent with no prompt and no harness.
 *     For any other new agent it removes the row an earlier agent of the id
 *     left, which would otherwise make this one a harness agent. A built-in
 *     agent keeps its own, as it keeps the rest.
 *  3. Writes the agent's row of `agent_profiles` at once: the chosen profile,
 *     or what the agent is worked out to be (`agent-profiles/guess.ts`) as a
 *     guessed row, over whatever row an earlier agent of the id left. The
 *     guess is taken after step 1, since it reads the stored tool group. It
 *     is the row the next boot's fill would write, so that fill finds nothing
 *     to change, and no agent waits for a restart to have a row.
 *     Before a guessed row, the job-inspection skill (`job-debugger`) leaves
 *     the force-loaded list of a prompt-config.json the agent brings, through
 *     the fill's own removal: the fill makes it once an agent, keyed on the
 *     agent having no row that gives a profile, and this row would keep an
 *     imported or restored agent from an older instance out of it (operator,
 *     2026-11-11). The Debugger, a debugger by its id, keeps it. A removal
 *     that throws leaves no row, and none an earlier agent of the id left, so
 *     the next boot's fill makes both. A chosen profile's creation has just
 *     written that profile's skills into the file (`seedProfileSkills`), and
 *     the fill never reads a chosen row, so neither is looked at here.
 *  4. Puts a prompt-config.json found in the agent's workspace through the
 *     boot's own pass (`reconcilePromptConfigInWorkspace`): the workspace may
 *     be one an earlier agent left, or one an archive brought, and the file
 *     in it as old as that. Read time already drops a name that went, so this
 *     only keeps the file saying what is read from it.
 *
 * A BUILT-IN AGENT KEEPS WHAT IS STORED UNDER ITS ID (`keepsStoredRecord`).
 * Core provisioning registers `main`, `coordinator` and the others under fixed
 * ids whenever one is missing from the roster, and a registration file that
 * fails its schema is missing for that boot. Such an agent is the same agent
 * coming back: clearing would take the operator's denied tools off `main`
 * without a word. So nothing is cleared for it, its contact card included, a
 * row somebody chose stays, and a guessed row is written or refreshed. Its
 * row decides the job-inspection skill as it does in the fill: a row that
 * gives a profile, chosen or guessed, leaves the list as it is.
 *
 * NEVER THROWS, since the agent exists by now. What a creator has to know is
 * returned as sentences; the rest is logged.
 *
 * NOT CLEARED HERE, so a new agent of a reused id still starts with them when
 * no delete took them (`remove.ts` lists every place): its exec approvals,
 * which an operator can set for an id from the CLI before the agent is added
 * (those of agents deleted before a delete cleared them went once at boot,
 * `migrations/2026-11-11-stranded-exec-approvals.ts`); its project links and
 * tags; its sandbox suggestions; and its capability card (profile.json) on
 * the paths that write none (the RPC, the CLI, an import, the dev-fake
 * agents). On the backup path a card an earlier agent left is renamed by the
 * archive, and keeps its emoji and picture when the archive carries none.
 *
 * The section modules, the inference and the prompt-config pass are imported
 * as each is reached: the paths that call this (an import, the backup
 * applier, the CLI) load nothing of them until they have registered an agent.
 */
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { revokeOrdinaryHarnessComputerConsent } from "../agent-harness/ordinary-computer-consent.js";
import { type AgentHarnessRow, removeAgentHarness, setAgentHarness } from "../agent-harness/store.js";
import {
  type AgentProfileChoice,
  deleteAgentProfileRow,
  readAgentProfileRow,
  recordChosenAgentProfile,
  recordGuessedAgentProfile,
  writeGuessedAgentProfiles,
} from "../agent-profiles/store.js";
import { AGENT_PROFILES, type AgentProfileId } from "../agent-profiles/table.js";
import { removeAllAgentOwnMcpServers } from "../harness-mcp-own-store.js";
import type { ToolGroup } from "../tools/policy/agent-groups.js";
import type { SectionWrittenAtCreation } from "./plugin-state-sections.js";

const log = createSubsystemLogger("agent-record");

export type NewAgentRecord = {
  /** The profile the agent's creator chose for it, and the tool override that profile stores. */
  chosen?: {
    profile: AgentProfileId;
    toolOverride?: { group: ToolGroup; deny: string[]; alsoAllow?: string[]; operatorDeny?: string[] };
  };
  /** The plugin-state sections the creation wrote for this agent before it registered it. */
  storedAtCreation?: readonly SectionWrittenAtCreation[];
  /** The caller wrote the agent's contact card before this call, so the card is the new agent's and stays. */
  contactCardWrittenAtCreation?: true;
  /** A built-in agent the boot registers under its fixed id: what is stored under the id is its own. */
  keepsStoredRecord?: true;
  /** The harness a harness agent runs on, given with the chosen `harness` profile. */
  harness?: AgentHarnessRow;
};

export type SettledAgentRecord = {
  /** What could not be stored of a chosen profile, as sentences for the creator. */
  notes: string[];
};

export async function settleNewAgentRecord(agentId: string, given: NewAgentRecord = {}): Promise<SettledAgentRecord> {
  const notes: string[] = [];
  const { chosen } = given;
  // False only when the clear was attempted and failed: an earlier agent's
  // override may then still be stored under the id.
  let pluginStateCleared = true;
  if (!given.keepsStoredRecord) {
    try {
      // The tool override goes too when a profile was chosen, although the
      // step below stores another: left for that step to replace, it stayed
      // whenever that step failed.
      await clearPredecessorPluginState(agentId, given.storedAtCreation ?? []);
    } catch (error) {
      pluginStateCleared = false;
      log.warn(
        `what an earlier agent ${agentId} may have left in the plugin state file could not be cleared: ${formatErrorMessage(error)}`,
      );
    }
    if (!given.contactCardWrittenAtCreation) {
      try {
        await removePredecessorContactCard(agentId);
      } catch (error) {
        log.warn(
          `the contact card an earlier agent ${agentId} may have left could not be removed: ${formatErrorMessage(error)}`,
        );
      }
    }
  }
  if (!given.keepsStoredRecord) {
    try {
      await clearPredecessorAccountPool(agentId);
    } catch (error) {
      const reason = formatErrorMessage(error);
      log.warn(`the account pool an earlier agent ${agentId} may have left could not be cleared: ${reason}`);
      notes.push(
        `An account pool set for an earlier agent of this id could not be cleared (${reason}). If there is one, this agent may pay from it; check the account pool in the agent's Models settings.`,
      );
    }
  }
  if (chosen?.toolOverride) {
    try {
      const { setAgentToolConfig } = await import("../tools/registry/agent-tool-config.js");
      await setAgentToolConfig(agentId, {
        ...chosen.toolOverride,
        operatorDeny: chosen.toolOverride.operatorDeny ?? [],
      });
    } catch (error) {
      const reason = formatErrorMessage(error);
      log.warn(`the tool override of new agent ${agentId} (${chosen.profile} profile) could not be stored: ${reason}`);
      // What is left: no override when the clear above worked, so the next
      // boot's sweep gives the agent its group's tools without the denies.
      // When the clear failed as well (the same file, so the usual case), an
      // override an earlier agent of the id stored is still there, and that
      // sweep gives the agent that agent's tool group and denied tools.
      notes.push(
        pluginStateCleared
          ? `The agent's tool override could not be stored (${reason}). The denied tools are off it now and come back at the next restart; deny them again on its Tools tab.`
          : `The agent's tool override could not be stored (${reason}), and what an earlier agent of this id stored could not be cleared either. The denied tools are off it now. At the next restart they come back, or, if an earlier agent of this id left a tool override, the agent gets that agent's tool group and denied tools; check its Tools tab.`,
      );
    }
  }
  await settleHarnessRow(agentId, given, notes);
  if (chosen) {
    try {
      await recordChosenAgentProfile({ agentId, profile: chosen.profile });
    } catch (error) {
      const reason = formatErrorMessage(error);
      log.warn(`the ${chosen.profile} profile chosen for agent ${agentId} could not be recorded in 1p.db: ${reason}`);
      notes.push(
        AGENT_PROFILES[chosen.profile].exact
          ? `The ${chosen.profile} profile could not be recorded (${reason}), and nothing records it later. The agent has the profile's tools, and from now on it carries an ordinary worker's skills and base prompt.`
          : `The ${chosen.profile} profile could not be recorded (${reason}). The agent has the profile's tools and skills, and is otherwise treated as the profile its registration suggests.`,
      );
    }
  } else {
    try {
      await recordGuessedRow(agentId, given.keepsStoredRecord === true);
    } catch (error) {
      // A record only: the boot's fill writes it if this could not.
      log.warn(`the guessed profile of new agent ${agentId} could not be recorded: ${formatErrorMessage(error)}`);
    }
  }
  try {
    await reconcilePromptConfigFound(agentId);
  } catch (error) {
    log.warn(`the prompt-config.json of new agent ${agentId} could not be checked: ${formatErrorMessage(error)}`);
  }
  return { notes };
}

/** Step 2b: the harness agent's row, or the removal of one an earlier agent of the id left. */
async function settleHarnessRow(agentId: string, given: NewAgentRecord, notes: string[]): Promise<void> {
  if (!given.keepsStoredRecord) {
    // A new agent of the id is given none of an earlier one's own MCP servers (security review, L15).
    try {
      removeAllAgentOwnMcpServers(agentId);
    } catch (error) {
      log.warn(
        `the own MCP servers an earlier agent ${agentId} may have left could not be removed: ${formatErrorMessage(error)}`,
      );
    }
  }
  if (given.harness) {
    try {
      await setAgentHarness({ ...given.harness, agentId });
    } catch (error) {
      const reason = formatErrorMessage(error);
      log.warn(`the harness of new agent ${agentId} could not be recorded in 1p.db: ${reason}`);
      notes.push(
        `The agent's harness (${given.harness.harness}) could not be recorded (${reason}), so its chats do not run on it. Delete the agent and make it again.`,
      );
    }
    return;
  }
  if (given.keepsStoredRecord) {
    return;
  }
  try {
    removeAgentHarness(agentId);
  } catch (error) {
    log.warn(
      `the harness row an earlier agent ${agentId} may have left could not be removed: ${formatErrorMessage(error)}`,
    );
  }
  try {
    revokeOrdinaryHarnessComputerConsent({ agentId, reason: "new_agent_settled" });
  } catch (error) {
    log.warn(
      `the paired-computer consent an earlier agent ${agentId} may have left could not be removed: ${formatErrorMessage(error)}`,
    );
  }
}

/** Step 1: one write of the file, or none when no section names the agent. */
async function clearPredecessorPluginState(agentId: string, kept: readonly SectionWrittenAtCreation[]): Promise<void> {
  const [{ updatePluginStateFile }, sections] = await Promise.all([
    import("./plugin-state-file.js"),
    import("./plugin-state-sections.js"),
  ]);
  const keptKeys = new Set<string>(kept.map((name) => sections.SECTIONS_WRITTEN_AT_CREATION[name]));
  const predecessors = sections.AGENT_KEYED_SECTIONS.filter((section) => !keptKeys.has(section.key));
  const written = await updatePluginStateFile((state) => ({
    removed: sections.forgetAgentsInPluginState(state, predecessors, (id) => id === agentId),
    state,
  }));
  const cleared = Object.keys(written.removed);
  if (cleared.length === 0) {
    return;
  }
  sections.adoptPluginStateSections(written.state, predecessors);
  // The tool override is in a file the config audit does not cover, so its
  // removal says so here, as every other write of it does.
  log.info(`new agent ${agentId}: cleared what an earlier agent of the id left in plugin-state: ${cleared.join(", ")}`);
}

/** Step 1, the contact card: an agent re-created under the same id is named afresh, as after a delete (`remove.ts`). */
async function removePredecessorContactCard(agentId: string): Promise<void> {
  const { deleteAgentCard } = await import("../../flowdown/runtime/agent-card.js");
  if (deleteAgentCard(agentId)) {
    log.info(`new agent ${agentId}: removed the contact card an earlier agent of the id left`);
  }
}

/** Step 1, the account pool: a new agent does not pay from the pool set for an earlier agent of its id. */
async function clearPredecessorAccountPool(agentId: string): Promise<void> {
  const { clearAgentPool } = await import("../routing/pools-store.js");
  if (!clearAgentPool(agentId)) {
    return;
  }
  const { emitRouteEvent } = await import("../routing/events.js");
  emitRouteEvent({ type: "route.table_updated" });
  log.info(`new agent ${agentId}: cleared the account pool set for an earlier agent of the id`);
}

/**
 * Step 3 for an agent nobody chose a profile for: the job-inspection skill,
 * then the row. For a new agent a row under the id is an earlier agent's, so
 * the removal reads none. A built-in agent's row is its own.
 */
async function recordGuessedRow(agentId: string, isBuiltIn: boolean): Promise<void> {
  const [{ guessAgentProfile }, { removeDebuggerSkillsGuessedFromWords }, { loadConfig }] = await Promise.all([
    import("../agent-profiles/guess.js"),
    import("../agent-profiles/fill.js"),
    import("../../config/config.js"),
  ]);
  const guess: AgentProfileChoice = guessAgentProfile(agentId);
  const ownRow = isBuiltIn ? readAgentProfileRow(agentId) : undefined;
  if (ownRow?.provenance !== "chosen") {
    let removed: string[];
    try {
      removed = await removeDebuggerSkillsGuessedFromWords(agentId, ownRow, guess, loadConfig);
    } catch (error) {
      // The row says the removal was made (agent-profiles/fill.ts), so the
      // next boot's fill, finding none, makes both.
      if (!isBuiltIn) {
        deleteAgentProfileRow(agentId);
      }
      throw new Error(
        `the job-inspection skill could not be taken out of its prompt-config.json: ${formatErrorMessage(error)}`,
        { cause: error },
      );
    }
    if (removed.length > 0) {
      log.info(`new agent ${agentId}: took [${removed.join(", ")}] out of the prompt-config.json it brought`);
    }
  }
  if (isBuiltIn) {
    await writeGuessedAgentProfiles({ guesses: [{ agentId, ...guess }] });
    return;
  }
  await recordGuessedAgentProfile({ agentId, ...guess });
}

/** Step 4: only for a registration that names its workspace, never a guessed path. */
async function reconcilePromptConfigFound(agentId: string): Promise<void> {
  const [{ loadConfig }, promptConfig] = await Promise.all([
    import("../../config/config.js"),
    import("../prompt-config/config.js"),
  ]);
  const entry = loadConfig().agents?.list?.find((agent) => agent.id === agentId);
  if (!entry || typeof entry.workspace !== "string" || !entry.workspace) {
    return;
  }
  const outcome = await promptConfig.reconcilePromptConfigInWorkspace(
    promptConfig.promptConfigTargetOf(entry, entry.workspace),
  );
  if (outcome.error) {
    log.warn(
      `the prompt-config.json new agent ${agentId} found in its workspace was not brought up to date: ${outcome.error}`,
    );
    return;
  }
  if (outcome.changed) {
    const removed = [
      ...outcome.removedForceLoadedSkills,
      ...outcome.removedForceLoadedTools,
      ...outcome.removedHintedSkills,
    ];
    log.info(
      `new agent ${agentId}: brought the prompt-config.json found in its workspace up to date` +
        (removed.length > 0 ? `, less [${removed.join(", ")}]` : ""),
    );
  }
}
