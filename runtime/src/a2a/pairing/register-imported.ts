/**
 * Turning an approved import into a rostered agent.
 *
 * Two writes that have to agree: the canonical registration in `agents.list`,
 * which is the ONLY thing that makes an agent exist
 * (`engram/concepts/decisions/agent-registration-authority.md`), and the
 * `a2a_imported_agents` row, which is the only thing that says which peer and
 * which publication it stands for. Registration without the mapping is an
 * agent that fails closed at every dispatch; the mapping without registration
 * is a row nothing can address. Both, or neither.
 *
 * THE NAME IS THE SHARE'S, NEVER THE HOST'S OWN. See `importedAgentName`: a
 * roster row named after the other operator's internal id is the one thing the
 * share profile exists to prevent, and it is what an unreachable card used to
 * produce.
 *
 * IT LIVES ON THE AGENT'S CONTACT CARD, like every agent's name, emoji and
 * picture (operator ruling, 2026-10-27: "yes a2a agents get cards in the same
 * round"). The card is `external`, the relationship an agent another instance
 * shares with this one has, and it is made once the import is mapped; its
 * picture is the peer's (`../profile/imported-agent-picture.ts`). Removing the
 * import deletes the card (`removeAgentRecord`).
 *
 * THE LOCAL ID IS LOCAL AND IT IS STABLE. The peer's id is not used as ours --
 * `docs/access.md` is explicit that host ids are namespaced by authenticated
 * peer and canonical imported ids are local. It is derived once, from the peer
 * label and the host agent's name, and then never recomputed: a profile
 * refresh, a rename on the other side or a reconnect all find the existing
 * registration through the GRANT and leave the id alone. That is what stops a
 * retry adding a second roster row, which `docs/access.md` names as a thing
 * that must not happen.
 *
 * Reuses the ordinary agent writer (`commands/agents.config.ts`), so an
 * imported entry is written by the same code that writes every other one and
 * cannot drift into a second shape.
 *
 * EVERY WRITE HERE IS A MUTATION OF THE FRESH CONFIG, under the config lock
 * (`mutateConfigFile`). They used to read a write baseline, derive the entry
 * from `loadConfig()` and write against that baseline, so any writer that
 * committed in between -- the boot's skills enablement on a fresh instance,
 * most often -- made the claim fail with `CONFIG_WRITE_CONFLICT` and the person
 * saw "unavailable" (release battery, 2026-10-02, twice). Under the lock no
 * cooperating writer can land between the read and the write, and the id is
 * chosen against the roster the write is made on.
 */

import { settleNewAgentRecord } from "../../agents/agent-record/settle.js";
import { invalidateImportedAgentCache } from "../../agents/policy/imported-agents.js";
import {
  applyAgentConfig,
  findAgentEntryIndex,
  listAgentEntries,
  pruneAgentConfig,
} from "../../commands/agents.config.js";
import { loadConfig } from "../../config/config.js";
import { mutateConfigFile } from "../../config/mutate.js";
import type { PlayerOneConfig } from "../../config/types.js";
import { agentCardNameFromText, readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import { ensureAgentCard, renameAgentCard } from "../../flowdown/runtime/agent-card.js";
import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { A2A_NEUTRAL_SHARE_NAME } from "../profile/share-profile.js";
import { getA2aImportedAgentByGrant, registerA2aImportedAgent } from "../store/grants.js";
import type { A2aImportedAgent, A2aPeer, A2aPublishedAgent } from "../store/types.js";

const WRITER_LABEL = "a2a-import-register";

/** Longest local id we will mint. Comfortably inside what agent ids allow. */
const MAX_LOCAL_AGENT_ID_LENGTH = 48;

/**
 * A readable local id for an imported agent: `<peer>-<agent>`.
 *
 * Both halves are normalised the way every other agent id is. The peer half
 * comes from the operator's own label when there is one, so the roster reads
 * "acme-researcher" rather than a hex fingerprint; when there is not, the key
 * id's head is used, which is stable and unique and at least tells two peers
 * apart.
 */
export function buildImportedLocalAgentId(params: { peer: A2aPeer; publication: A2aPublishedAgent }): string {
  const peerPart = normalizeAgentId(params.peer.label?.trim() || `peer-${params.peer.keyId.slice(0, 8)}`);
  const agentPart = normalizeAgentId(importedAgentName(params.publication));
  const combined = [peerPart, agentPart].filter(Boolean).join("-") || `peer-${params.peer.keyId.slice(0, 8)}`;
  return combined.slice(0, MAX_LOCAL_AGENT_ID_LENGTH);
}

/**
 * The first id in the series that no agent already holds.
 *
 * A collision here is two DIFFERENT imports whose names happen to agree -- two
 * peers both called acme, or one peer's two agents with the same display name.
 * They are separate connections and must be separate rows, so the second takes
 * a suffix rather than merging into the first.
 */
function firstFreeAgentId(cfg: PlayerOneConfig, candidate: string): string {
  const entries = listAgentEntries(cfg);
  if (findAgentEntryIndex(entries, candidate) < 0) {
    return candidate;
  }
  for (let suffix = 2; suffix < 100; suffix += 1) {
    const next = `${candidate.slice(0, MAX_LOCAL_AGENT_ID_LENGTH - 3)}-${suffix}`;
    if (findAgentEntryIndex(entries, next) < 0) {
      return next;
    }
  }
  throw new Error(`a2a: could not find a free local agent id near "${candidate}"`);
}

/**
 * What this instance calls an imported agent.
 *
 * THE SHARE NAME OR A NEUTRAL ONE, AND NEVER `hostAgentId`. The host's own id
 * for its agent is the name its operator uses privately, and the operator's
 * ruling of 2026-09-20 keeps that off a shared surface: a share profile is
 * authored for the people it is shared with, and a field left empty shows a
 * neutral default rather than falling back to internal data.
 *
 * It falls back here more often than it looks. A publication whose card could
 * not be fetched at the moment of the claim -- the other instance slow, behind
 * a network fault, briefly down -- has no display name on its row, and the old
 * fallback put the host's internal id straight into this instance's roster and
 * into the local agent id derived from it. Section 04's refresh button fixes
 * the name afterwards; the id it was derived from is minted once and never
 * recomputed, which is exactly why the fallback has to be right the first time.
 */
function importedAgentName(publication: A2aPublishedAgent): string {
  return publication.displayName?.trim() || A2A_NEUTRAL_SHARE_NAME;
}

/**
 * An imported agent's `external` card, made with the share's name when it has
 * none. True when this call made it, so a caller that finds a card already
 * there announces nothing. The one place that says what an import's card is.
 */
function ensureImportedAgentCard(localAgentId: string, publication: A2aPublishedAgent): boolean {
  const hadCard = readAgentCardName(localAgentId) !== undefined;
  ensureAgentCard({ agentId: localAgentId, name: importedAgentName(publication), kind: "external" });
  return !hadCard;
}

export type RegisterImportedAgentResult = {
  registration: A2aImportedAgent;
  /** True when this call created the roster row rather than finding it. */
  created: boolean;
};

/**
 * Register an approved import, or return the registration it already has.
 *
 * Keyed on the GRANT, so a retried claim, a reconnect or a second poll all land
 * on the same row and the same local id. A registration that is found is still
 * given its card when it has none, which is how a claim whose first attempt
 * failed before the card was made finishes. The config write comes first: if it
 * fails there is no mapping either, which is the recoverable order -- the
 * reverse would leave a mapping pointing at an agent the roster does not have.
 *
 * `projectId` is the project the import happened in, and the new agent is filed
 * there in the same write as its mapping (`registerA2aImportedAgent`). The
 * caller has already checked it may use that project. If that write fails the
 * roster entry just written is taken out again, so a failure leaves no agent
 * behind at all rather than one with no mapping in the default project. An
 * import that already has a registration keeps the project it has.
 */
export async function registerImportedAgent(params: {
  grantId: string;
  peer: A2aPeer;
  publication: A2aPublishedAgent;
  projectId?: string;
  now?: () => number;
}): Promise<RegisterImportedAgentResult> {
  const existing = getA2aImportedAgentByGrant(params.grantId);
  if (existing) {
    // A FOUND REGISTRATION MAY STILL LACK ITS CARD. The card is made last, after
    // the config entry and the mapping, with nothing spanning the three: a first
    // claim that threw there, or a gateway that stopped between them, left a
    // registration with no card, and nothing else makes it (the migration ran
    // once; a picture write would make a `team` card). So a retry completes it.
    // `ensureAgentCard` keeps a card that exists, so this re-registers and
    // rewrites nothing.
    if (ensureImportedAgentCard(existing.localAgentId, params.publication)) {
      emitAgentsUpdated({ action: "a2a_import_registered", agentId: existing.localAgentId });
    }
    return { registration: existing, created: false };
  }

  const preferredId = buildImportedLocalAgentId(params);
  // `agentFileReviveIds` IS WHAT LETS A REMOVED IMPORT COME BACK (#876).
  // Removing an import deletes its agent file with `agentFileDeleteIds`, which
  // tombstones the id, and the tombstone keeps the id out of the composed
  // roster until a write revives it. The next import of the same agent mints
  // the same id, so without this its entry was written and then composed away:
  // no roster row, filing it into a project failed with
  // `project_entity_not_found`, and a claim with no project left an import
  // nothing could dispatch to. `agents.create` passes it for the same reason.
  //
  // The id is chosen on the fresh config inside the mutation, so the array is
  // filled there; the write reads it after the mutation has run.
  const reviveIds: string[] = [];
  let localAgentId = preferredId;
  await mutateConfigFile(
    (fresh) => {
      const config = fresh as PlayerOneConfig;
      localAgentId = firstFreeAgentId(config, preferredId);
      reviveIds.splice(0, reviveIds.length, localAgentId);
      // `applyAgentConfig` changes `agents` and nothing else, and returns every
      // other key as it found it, so assigning its result over the fresh read
      // is exactly that one change.
      Object.assign(
        fresh,
        applyAgentConfig(config, {
          agentId: localAgentId,
          // The discriminator, and the whole reason this agent is not a local one.
          // No sub-object: the peer and the publication have one owner, the store.
          // No name: it is the agent's contact card's, made below.
          runtime: { type: "a2a" },
        }),
      );
      return true;
    },
    { label: WRITER_LABEL, agentFileReviveIds: reviveIds },
  );
  // The registration decides what is imported, and the cache reads it.
  invalidateImportedAgentCache();
  // An import starts with nothing an earlier agent of this id left, and with
  // its guessed profile row (agents/agent-record/settle.ts).
  await settleNewAgentRecord(localAgentId);

  let registration: A2aImportedAgent;
  try {
    registration = await registerA2aImportedAgent({
      localAgentId,
      grantId: params.grantId,
      ...(params.projectId ? { projectId: params.projectId } : {}),
      now: params.now,
    });
  } catch (error) {
    await removeUnmappedEntry(localAgentId);
    throw error;
  }
  // Its name (and, once the caller stores it, its picture) on its own card.
  ensureImportedAgentCard(localAgentId, params.publication);
  // The roster just changed, so it is announced the way every other agent
  // mutation announces it -- `agents.create`, `agent.delete` and the forge all
  // call this one publisher, and the open pages refetch from it. Without it the
  // only thing that moves a page is the config-file watcher noticing the write,
  // which is a race the importer loses by seeing their new agent with no shared
  // badge until they reload.
  emitAgentsUpdated({ action: "a2a_import_registered", agentId: localAgentId });
  return { registration, created: true };
}

/**
 * Take back a roster entry this registration wrote and could not map.
 *
 * The same writer and the same file removal `remove-imported.ts` uses
 * (`pruneAgentConfig` and `agentFileDeleteIds`), so the entry leaves the way
 * every other agent does. The registration above wrote the agent's file as well
 * as the root entry, because per-agent files are the storage model, and a prune
 * of the root config alone would leave that file for composition to read the
 * agent straight back from. A failure here is not allowed to hide the error
 * that caused it.
 */
async function removeUnmappedEntry(localAgentId: string): Promise<void> {
  try {
    await mutateConfigFile(
      (fresh) => {
        Object.assign(fresh, pruneAgentConfig(fresh as PlayerOneConfig, localAgentId).config);
        return true;
      },
      { label: WRITER_LABEL, agentFileDeleteIds: [localAgentId] },
    );
    invalidateImportedAgentCache();
  } catch {
    // The caller rethrows the original failure.
  }
}

/**
 * Put a refreshed share name onto the contact card an import already has.
 *
 * WHY IT IS HERE AND NOT IN THE PROFILE SERVICE. `importedAgentName` is the one
 * rule for what an imported agent is called, and the card write beside it is
 * the one way an imported agent is renamed. A refresh that wrote the card its
 * own way would be a second owner of both, and the two would differ the first
 * time somebody changed one. A name the operator gave the card on the
 * Contacts page is replaced here, and only here: this runs on an explicit
 * Refresh card.
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It never touches the local agent id: that
 * is minted once, from the name the pairing arrived with, and recomputing it
 * would strand every session, assignment and project membership keyed on it.
 * A rename on the other side changes what this instance CALLS the agent and
 * nothing about which agent it is.
 *
 * It is also not called when a refresh could not reach the peer. That decision
 * belongs to the caller and is the reason this takes a publication rather than
 * a fetch result: the publication handed in is one a fetch just updated, so an
 * empty display name here means the other operator cleared their card, and the
 * neutral name replacing a real one is then the truth rather than a fallback.
 */
export async function renameImportedAgentEntry(params: {
  localAgentId: string;
  publication: A2aPublishedAgent;
}): Promise<{ renamed: boolean }> {
  const agentId = normalizeAgentId(params.localAgentId);
  const next = importedAgentName(params.publication);
  // No registration means no import to rename, and an unchanged name means a
  // write for nothing.
  const registered = listAgentEntries(loadConfig()).some((row) => normalizeAgentId(row.id) === agentId);
  if (!registered || readAgentCardName(agentId)?.name === agentCardNameFromText(next)) {
    return { renamed: false };
  }
  renameAgentCard({ agentId, name: next, kind: "external" });
  // The roster just changed, through the one publisher every other agent
  // mutation uses, so an open page refetches instead of showing the old name
  // until somebody reloads.
  emitAgentsUpdated({ action: "a2a_import_refreshed", agentId });
  return { renamed: true };
}
