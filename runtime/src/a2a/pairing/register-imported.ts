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
 */

import { applyAgentConfig, findAgentEntryIndex, listAgentEntries } from "../../commands/agents.config.js";
import { loadConfig } from "../../config/config.js";
import { readConfigFileSnapshotForWrite, writeConfigFile } from "../../config/io.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import { invalidateImportedAgentCache } from "../../agents/policy/imported-agents.js";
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
  const agentPart = normalizeAgentId(params.publication.displayName?.trim() || params.publication.hostAgentId);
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
function firstFreeAgentId(cfg: ReturnType<typeof loadConfig>, candidate: string): string {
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

export type RegisterImportedAgentResult = {
  registration: A2aImportedAgent;
  /** True when this call created the roster row rather than finding it. */
  created: boolean;
};

/**
 * Register an approved import, or return the registration it already has.
 *
 * Keyed on the GRANT, so a retried claim, a reconnect or a second poll all land
 * on the same row and the same local id. The config write comes first: if it
 * fails there is no mapping either, which is the recoverable order -- the
 * reverse would leave a mapping pointing at an agent the roster does not have.
 */
export async function registerImportedAgent(params: {
  grantId: string;
  peer: A2aPeer;
  publication: A2aPublishedAgent;
  now?: () => number;
}): Promise<RegisterImportedAgentResult> {
  const existing = getA2aImportedAgentByGrant(params.grantId);
  if (existing) {
    return { registration: existing, created: false };
  }

  const cfg = loadConfig();
  const localAgentId = firstFreeAgentId(cfg, buildImportedLocalAgentId(params));

  const baseline = await readConfigFileSnapshotForWrite({ writerLabel: WRITER_LABEL });
  const nextConfig = applyAgentConfig(cfg, {
    agentId: localAgentId,
    name: params.publication.displayName?.trim() || params.publication.hostAgentId,
    // The discriminator, and the whole reason this agent is not a local one.
    // No sub-object: the peer and the publication have one owner, the store.
    runtime: { type: "a2a" },
  });
  // `baseline.writeOptions` is the concurrency check: the write refuses if the
  // file moved since the read, which is the same protection `agents.create`
  // takes on a tree several sessions are editing.
  await writeConfigFile(nextConfig, baseline.writeOptions);
  // The registration decides what is imported, and the cache reads it.
  invalidateImportedAgentCache();

  const registration = await registerA2aImportedAgent({
    localAgentId,
    grantId: params.grantId,
    now: params.now,
  });
  // The roster just changed, so it is announced the way every other agent
  // mutation announces it -- `agents.create`, `agent.delete` and the forge all
  // call this one publisher, and the open pages refetch from it. Without it the
  // only thing that moves a page is the config-file watcher noticing the write,
  // which is a race the importer loses by seeing their new agent with no shared
  // badge until they reload.
  emitAgentsUpdated({ action: "a2a_import_registered", agentId: localAgentId });
  return { registration, created: true };
}
