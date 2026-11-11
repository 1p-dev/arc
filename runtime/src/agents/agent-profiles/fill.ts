/**
 * The boot step that keeps a `guessed` row in `agent_profiles` for every
 * registered agent nobody chose a profile for: the one-time fill for an
 * instance from before profiles were stored, and the refresh after it. An
 * agent registered since has its row already (`agent-record/settle.ts`), the
 * same guess, so this finds nothing to write for it.
 *
 * An agent with no row gets the profile and worker kind it is worked out to
 * have today (`guess.ts`). A guessed row that says something else is
 * refreshed, so a boot of an older image and back, or a change to the agent's
 * registration, cannot leave a stale guess behind. A guessed row whose agent
 * is no longer registered is removed: an older image deletes an agent without
 * knowing this table. A chosen row is never written, refreshed or removed
 * here, whatever it says and whether or not its agent is registered.
 *
 * The same pass undoes one thing creation used to do. It read an agent's card
 * for words such as "testing", "qa" or "bug", called a match a debugger, and
 * wrote the debugger's core skills into the new agent's prompt-config.json, so
 * a QA tester or a throwaway test agent carried the skill for inspecting
 * Player One jobs on every call (operator, 2026-11-11). The inference no
 * longer answers "debugger" from words, but a list already written is the
 * agent's own and outranks the defaults. So when a worker's row is written
 * here for the first time, or refreshed from a guessed "debugger" to another
 * kind, those skills leave its force-loaded list. A guessed `public` row
 * refreshed to a worker's counts as the first: the agent had no worker row
 * before. That is once an agent: the row then says what it is, and an
 * operator who wants the skill on an agent adds it in the Prompt tab
 * afterwards and it stays. The built-in Debugger is a debugger by its id and
 * is never touched. The removal comes before the row, so one that fails is
 * tried again on the next boot. An agent registered by
 * this build has its row from that moment, so the settling makes the same
 * removal when it writes that row (`agent-record/settle.ts`): an import or a
 * restore brings the prompt-config.json of an agent from before the rows were
 * written, and the fill would never reach it.
 *
 * It runs after core agents are provisioned (gateway/player-one-boot.ts), so
 * the tool sweep has settled the facts the guess reads. One read of the table
 * decides what to write, and a boot with nothing to change writes nothing.
 * The writes are one transaction on the write slot.
 */

import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { resolveAgentWorkspaceDir } from "../agent-scope.js";
import { removeForceLoadedSkillsFromConfig } from "../prompt-config/config.js";
import { getAllAgentProfiles } from "../registry/profiles.js";
import { guessAgentProfile, listRegisteredAgentIds } from "./guess.js";
import {
  type AgentProfileChoice,
  type AgentProfileEntry,
  agentProfileRowKey,
  listStoredAgentProfileRows,
  writeGuessedAgentProfiles,
} from "./store.js";
import { WORKER_KINDS } from "./worker-kinds.js";

export type FillGuessedAgentProfilesResult = {
  /** Rows written, refreshed or removed. */
  changed: number;
  /** Agents whose guess threw, and why; the others are still filled. */
  failed: Array<{ agentId: string; reason: string }>;
  /** The registrations could not be read, so nothing was done. */
  registryUnreadable: boolean;
  /** Agents whose saved force-loaded list lost the debugger's core skills. */
  debuggerSkillsRemoved: string[];
};

/**
 * Was this worker made a debugger by the words on its card? True for a worker
 * that is not one now and either has no worker row yet or has a guessed row
 * that says "debugger". No worker row is no row at all (an agent from before
 * profiles were stored) or a `public` one, which the removal never followed:
 * an earlier build recorded the instance's default jail as the agent's own,
 * and this one refreshes that row to the agent's worker row.
 */
export function wasGuessedDebuggerFromWords(
  row: { readonly profile: string; readonly workerKind?: string | null } | undefined,
  guess: AgentProfileChoice,
): boolean {
  return (
    guess.profile === "worker" &&
    guess.workerKind !== "debugger" &&
    (!row || row.profile === "public" || row.workerKind === "debugger")
  );
}

/**
 * Take the debugger's core skills out of the agent's saved force-loaded list
 * when the words on its card made it a debugger (`wasGuessedDebuggerFromWords`).
 * Returns the names removed. The config is read only for an agent that
 * counts. Run by the fill below and by the settling of a new registration.
 */
export async function removeDebuggerSkillsGuessedFromWords(
  agentId: string,
  row: { readonly profile: string; readonly workerKind?: string | null } | undefined,
  guess: AgentProfileChoice,
  config: () => PlayerOneConfig,
): Promise<string[]> {
  if (!wasGuessedDebuggerFromWords(row, guess)) {
    return [];
  }
  const { removed } = await removeForceLoadedSkillsFromConfig(
    resolveAgentWorkspaceDir(config(), agentId),
    WORKER_KINDS.debugger.domainSkills,
  );
  return removed;
}

export async function fillGuessedAgentProfiles(): Promise<FillGuessedAgentProfilesResult> {
  const registered = listRegisteredAgentIds();
  if (registered === null) {
    return { changed: 0, failed: [], registryUnreadable: true, debuggerSkillsRemoved: [] };
  }
  const rows = new Map(listStoredAgentProfileRows().map((row) => [row.agentId, row]));
  // One read of the registered cards for the whole pass: the worker kind is
  // guessed from the card, and looking each up alone reads the registry anew.
  const cards = new Map(getAllAgentProfiles().map((card) => [card.agentId, card]));
  const guesses: AgentProfileEntry[] = [];
  const failed: FillGuessedAgentProfilesResult["failed"] = [];
  const debuggerSkillsRemoved: string[] = [];
  // Read once, and only on a pass that has such a row to write.
  let config: PlayerOneConfig | undefined;
  for (const agentId of registered) {
    // Rows are keyed by the id as a turn spells it; the registration may not be.
    const row = rows.get(agentProfileRowKey(agentId));
    if (row?.provenance === "chosen") {
      continue;
    }
    try {
      const guess = guessAgentProfile(agentId, cards.get(agentId));
      if (!row || row.profile !== guess.profile || row.workerKind !== (guess.workerKind ?? null)) {
        const removed = await removeDebuggerSkillsGuessedFromWords(
          agentId,
          row,
          guess,
          () => (config ??= loadConfig()),
        );
        if (removed.length > 0) {
          debuggerSkillsRemoved.push(agentId);
        }
        guesses.push({ agentId, ...guess });
      }
    } catch (error) {
      failed.push({ agentId, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const registeredIds = new Set(registered.map(agentProfileRowKey));
  const gone = [...rows.values()]
    .filter((row) => row.provenance === "guessed" && !registeredIds.has(row.agentId))
    .map((row) => row.agentId);
  const changed = await writeGuessedAgentProfiles({ guesses, gone });
  return { changed, failed, registryUnreadable: false, debuggerSkillsRemoved };
}
