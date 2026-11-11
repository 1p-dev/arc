/**
 * The boot step that keeps a `guessed` row in `agent_profiles` for every
 * registered agent nobody chose a profile for: the one-time fill for an
 * instance from before profiles were stored, and the refresh after it.
 *
 * An agent with no row gets the profile and worker kind it is worked out to
 * have today (`guess.ts`). A guessed row that says something else is
 * refreshed, so a boot of an older image and back, or a change to the agent's
 * registration, cannot leave a stale guess behind. A guessed row whose agent
 * is no longer registered is removed: an older image deletes an agent without
 * knowing this table. A chosen row is never written, refreshed or removed
 * here, whatever it says and whether or not its agent is registered.
 *
 * It runs after core agents are provisioned (gateway/player-one-boot.ts), so
 * the tool sweep has settled the facts the guess reads. One read of the table
 * decides what to write, and a boot with nothing to change writes nothing.
 * The writes are one transaction on the write slot.
 */

import { getAllAgentProfiles } from "../registry/profiles.js";
import { guessAgentProfile, listRegisteredAgentIds } from "./guess.js";
import { type AgentProfileEntry, listStoredAgentProfileRows, writeGuessedAgentProfiles } from "./store.js";

export type FillGuessedAgentProfilesResult = {
  /** Rows written, refreshed or removed. */
  changed: number;
  /** Agents whose guess threw, and why; the others are still filled. */
  failed: Array<{ agentId: string; reason: string }>;
  /** The registrations could not be read, so nothing was done. */
  registryUnreadable: boolean;
};

export async function fillGuessedAgentProfiles(): Promise<FillGuessedAgentProfilesResult> {
  const registered = listRegisteredAgentIds();
  if (registered === null) {
    return { changed: 0, failed: [], registryUnreadable: true };
  }
  const rows = new Map(listStoredAgentProfileRows().map((row) => [row.agentId, row]));
  // One read of the registered cards for the whole pass: the worker kind is
  // guessed from the card, and looking each up alone reads the registry anew.
  const cards = new Map(getAllAgentProfiles().map((card) => [card.agentId, card]));
  const guesses: AgentProfileEntry[] = [];
  const failed: FillGuessedAgentProfilesResult["failed"] = [];
  for (const agentId of registered) {
    const row = rows.get(agentId);
    if (row?.provenance === "chosen") {
      continue;
    }
    try {
      const guess = guessAgentProfile(agentId, cards.get(agentId));
      if (!row || row.profile !== guess.profile || row.workerKind !== (guess.workerKind ?? null)) {
        guesses.push({ agentId, ...guess });
      }
    } catch (error) {
      failed.push({ agentId, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const registeredIds = new Set(registered);
  const gone = [...rows.values()]
    .filter((row) => row.provenance === "guessed" && !registeredIds.has(row.agentId))
    .map((row) => row.agentId);
  const changed = await writeGuessedAgentProfiles({ guesses, gone });
  return { changed, failed, registryUnreadable: false };
}
