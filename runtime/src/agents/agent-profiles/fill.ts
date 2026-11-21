/**
 * The boot step that gives every registered agent a row in `agent_profiles`
 * when it has none that decides its profile, and says which agents' rows
 * decide another profile than the facts alone would.
 *
 * WHAT IT WRITES. An agent whose row gives no profile (no row, a guessed
 * `public` one, or one naming a profile this image does not know; `row.ts`)
 * gets the profile and worker kind it is worked out to have (`guess.ts`) as a
 * guessed row: the one-time fill for an instance from before profiles were
 * stored, and the catch for an agent whose row could not be written when it
 * was registered (`agent-record/settle.ts` writes it then). A row that gives a
 * profile is the agent's profile (`resolve.ts`) and is not written here,
 * chosen or guessed. A guessed row whose agent is no longer registered is
 * removed. A chosen row is never written or removed here, whatever it says
 * and whether or not its agent is registered.
 *
 * WHAT IT REPORTS. Before anything is written, every registered agent whose
 * guessed row decides another profile than its facts alone give
 * (`rowsDiffer`), for the boot to log with the count. Until the row decided,
 * the facts did, so these are the agents whose profile the row changed: a
 * registration edited by hand since its row was written, say. Nothing is done
 * about them.
 *
 * The same pass undoes one thing creation used to do. It read an agent's card
 * for words such as "testing", "qa" or "bug", called a match a debugger, and
 * wrote the debugger's core skills into the new agent's prompt-config.json, so
 * a QA tester or a throwaway test agent carried the skill for inspecting
 * Player One jobs on every call (operator, 2026-11-11). No kind is read from
 * words now (`declaredWorkerKind` in worker-kinds.ts), but a list already
 * written is the agent's own and outranks the defaults. So when a worker's row is written
 * here, those skills leave its force-loaded list. That is once an agent: the
 * row then says what it is, and an operator who wants the skill on an agent
 * adds it in the Prompt tab afterwards and it stays. The built-in Debugger is
 * a debugger by its id and is never touched. The removal comes before the
 * row, so one that fails is tried again on the next boot. An agent registered
 * by this build has its row from that moment, so the settling makes the same
 * removal when it writes that row (`agent-record/settle.ts`): an import or a
 * restore brings the prompt-config.json of an agent from before the rows were
 * written, and the fill would never reach it.
 *
 * NEVER A GUESS FOR A HARNESS AGENT. An agent with a row of `agent_harness`
 * is a harness agent, and its profile is `harness`, always chosen
 * (`table.ts`). One whose profile row is missing or guessed (its settling
 * could not write it) is given its chosen `harness` row here, never the
 * worker's the guess would give it.
 *
 * It runs after core agents are provisioned (gateway/player-one-boot.ts), so
 * the tool sweep has settled the facts the guess reads. One read of the table
 * decides what to write; the cards are read only when there is a row to
 * write, and a boot with nothing to change writes nothing. The writes are one
 * transaction on the write slot.
 */

import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { listAgentHarnesses } from "../agent-harness/store.js";
import { resolveAgentWorkspaceDir } from "../agent-scope.js";
import { removeForceLoadedSkillsFromConfig } from "../prompt-config/config.js";
import type { AgentProfile } from "../registry/builtin-profiles.js";
import { getAllAgentProfiles } from "../registry/profiles.js";
import { guessAgentProfile, listRegisteredAgentIds } from "./guess.js";
import { resolveAgentProfileIdFromRow } from "./resolve.js";
import { profileOfRow, type StoredProfileRow } from "./row.js";
import {
  type AgentProfileChoice,
  type AgentProfileEntry,
  agentProfileRowKey,
  listStoredAgentProfileRows,
  recordChosenAgentProfile,
  writeGuessedAgentProfiles,
} from "./store.js";
import type { AgentProfileId } from "./table.js";
import { WORKER_KINDS } from "./worker-kinds.js";

/** An agent whose guessed row decides another profile than its facts alone give. */
export type AgentProfileRowDifference = { agentId: string; row: AgentProfileId; facts: AgentProfileId };

export type FillGuessedAgentProfilesResult = {
  /** Rows written or removed. */
  changed: number;
  /** Agents whose guess threw, and why; the others are still filled. */
  failed: Array<{ agentId: string; reason: string }>;
  /** The registrations could not be read, so nothing was done. */
  registryUnreadable: boolean;
  /** Agents whose saved force-loaded list lost the debugger's core skills. */
  debuggerSkillsRemoved: string[];
  /** Registered agents looked at. */
  agents: number;
  /** Agents whose guessed row decides another profile than their facts, as the rows were before this pass. */
  rowsDiffer: AgentProfileRowDifference[];
};

/**
 * Was this worker made a debugger by the words on its card? True for a worker
 * that is not one now and has no row that gives it a profile: no row at all
 * (an agent from before profiles were stored), or a guessed `public` one,
 * which the removal never followed (an earlier build recorded the instance's
 * default jail as the agent's own).
 */
export function wasGuessedDebuggerFromWords(row: StoredProfileRow | undefined, guess: AgentProfileChoice): boolean {
  return guess.profile === "worker" && guess.workerKind !== "debugger" && (!row || profileOfRow(row) === undefined);
}

/**
 * Take the debugger's core skills out of the agent's saved force-loaded list
 * when the words on its card made it a debugger (`wasGuessedDebuggerFromWords`).
 * Returns the names removed. The config is read only for an agent that
 * counts. Run by the fill below and by the settling of a new registration.
 */
export async function removeDebuggerSkillsGuessedFromWords(
  agentId: string,
  row: StoredProfileRow | undefined,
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
    return { changed: 0, failed: [], registryUnreadable: true, debuggerSkillsRemoved: [], agents: 0, rowsDiffer: [] };
  }
  const rows = new Map(listStoredAgentProfileRows().map((row) => [row.agentId, row]));
  // One read of the registered cards for the whole pass, and only on a pass
  // that has a row to write: the worker kind is the card's domain's, and
  // looking each up alone reads the registry anew.
  let cards: Map<string, AgentProfile> | undefined;
  const cardOf = (agentId: string) =>
    (cards ??= new Map(getAllAgentProfiles().map((card) => [card.agentId, card]))).get(agentId);
  const guesses: AgentProfileEntry[] = [];
  const failed: FillGuessedAgentProfilesResult["failed"] = [];
  const debuggerSkillsRemoved: string[] = [];
  const rowsDiffer: AgentProfileRowDifference[] = [];
  // Read once, and only on a pass that has such a row to write.
  let config: PlayerOneConfig | undefined;
  const harnessAgents = new Set(listAgentHarnesses().map((harness) => harness.agentId));
  const harnessProfiles: string[] = [];
  for (const agentId of registered) {
    // Rows are keyed by the id as a turn spells it; the registration may not be.
    const row = rows.get(agentProfileRowKey(agentId));
    if (row?.provenance === "chosen") {
      continue;
    }
    if (harnessAgents.has(agentProfileRowKey(agentId))) {
      harnessProfiles.push(agentId);
      continue;
    }
    try {
      if (row && profileOfRow(row)) {
        const byRow = resolveAgentProfileIdFromRow(agentId, row);
        const facts = resolveAgentProfileIdFromRow(agentId, undefined);
        if (byRow !== facts) {
          rowsDiffer.push({ agentId, row: byRow, facts });
        }
        continue;
      }
      const guess = guessAgentProfile(agentId, cardOf(agentId));
      if (row && row.profile === guess.profile && row.workerKind === (guess.workerKind ?? null)) {
        // A guessed public row for an agent that is public all the same.
        continue;
      }
      const removed = await removeDebuggerSkillsGuessedFromWords(agentId, row, guess, () => (config ??= loadConfig()));
      if (removed.length > 0) {
        debuggerSkillsRemoved.push(agentId);
      }
      guesses.push({ agentId, ...guess });
    } catch (error) {
      failed.push({ agentId, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const registeredIds = new Set(registered.map(agentProfileRowKey));
  const gone = [...rows.values()]
    .filter((row) => row.provenance === "guessed" && !registeredIds.has(row.agentId))
    .map((row) => row.agentId);
  let changed = await writeGuessedAgentProfiles({ guesses, gone });
  for (const agentId of harnessProfiles) {
    try {
      await recordChosenAgentProfile({ agentId, profile: "harness" });
      changed += 1;
    } catch (error) {
      failed.push({ agentId, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { changed, failed, registryUnreadable: false, debuggerSkillsRemoved, agents: registered.length, rowsDiffer };
}
