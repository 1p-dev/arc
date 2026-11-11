/**
 * Taking an imported agent off the roster.
 *
 * The counterpart to `register-imported.ts` and the same two writes in the
 * other order: the canonical registration in `agents.list`, which is the only
 * thing that makes an agent exist, and the `a2a_imported_agents` row, which is
 * the only thing that says which peer it stands for.
 *
 * REMOVING IS NOT REVOKING, and `docs/access.md` keeps them apart: revoking
 * ends the authority and leaves the row visible with its state, so a person can
 * see what they ended. Removing takes the row away. An operator who removes a
 * connection means both, though, so this revokes the grant on the way out and
 * says whether it had to; leaving a live import grant behind a row nobody can
 * see is authority with no operator surface, which is the one outcome nothing
 * here may produce.
 *
 * THE ORDER IS THE RECOVERABLE ONE. Revoke, then drop the mapping, then prune
 * the registration. A failure after the mapping is gone leaves an `a2a` entry
 * with nothing behind it, which `resolveImportedA2aTarget` answers `unmapped`
 * and every dispatch path fails closed on. The reverse order would leave a
 * mapping pointing at an agent the roster no longer has, which is the state
 * `register-imported.ts` is written to avoid.
 *
 * Reuses `pruneAgentConfig`, the same writer `agents.delete` uses, so a removed
 * import loses its bindings and its agent-to-agent allowances exactly the way
 * any other removed agent does. And `removeAgentRecord`, the one removal
 * every delete uses, so it loses its project memberships, tags and applied
 * updates too: without it a project went on listing an import that had gone,
 * and the next import of the same agent, which takes the same id, inherited
 * them.
 */

import { describeRemovalFailures, removeAgentRecord } from "../../agents/agent-record/remove.js";
import { invalidateImportedAgentCache } from "../../agents/policy/imported-agents.js";
import { isA2aGrantUsable } from "../../canon/a2a-grant-state.js";
import { pruneAgentConfig } from "../../commands/agents.config.js";
import { mutateConfigFile } from "../../config/mutate.js";
import type { PlayerOneConfig } from "../../config/types.js";
import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { a2aGranteeLabel } from "../open/types.js";
import { deleteA2aImportedAgent, getA2aGrant, getA2aImportedAgent, revokeA2aGrant } from "../store/grants.js";
import { getA2aPeer } from "../store/peers.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import { authorizeA2aPairingManagement, type A2aPairingCaller } from "./authz.js";
import { appendA2aPairingNotice } from "./notices.js";

const WRITER_LABEL = "a2a-import-remove";

const log = createSubsystemLogger("a2a-pairing");

export type A2aRemoveImportedResult =
  | { ok: true; localAgentId: string; revokedGrant: boolean }
  | { ok: false; reason: "missing_scope" | "not_imported"; scope?: string };

export async function removeImportedAgent(input: {
  localAgentId: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aRemoveImportedResult> {
  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return { ok: false, reason: "missing_scope", scope: "scope" in authorized ? authorized.scope : undefined };
  }
  const registration = getA2aImportedAgent(input.localAgentId);
  if (!registration) {
    return { ok: false, reason: "not_imported" };
  }

  const grant = getA2aGrant(registration.grantId);
  let revokedGrant = false;
  if (grant && isA2aGrantUsable(grant.state)) {
    await revokeA2aGrant(grant.grantId, input.now);
    revokedGrant = true;
    const publication = getA2aPublishedAgent(grant.publicationId);
    const peer = publication ? getA2aPeer(publication.hostPeerId) : null;
    await appendA2aPairingNotice({
      kind: "revoked",
      grantId: grant.grantId,
      // The one label every operator surface uses: never a key fragment.
      peerLabel: a2aGranteeLabel(publication?.hostPeerId ?? "", peer, publication?.cardUrl),
      publication,
      direction: "import",
    });
  }

  await deleteA2aImportedAgent(input.localAgentId);

  // `agentFileDeleteIds` IS THE REMOVAL. Per-agent files are the storage model
  // -- `agentFilesMode` defaults to "only" -- so pruning the root config and
  // leaving `<state>/agents/<id>/agent.json` removes nothing: composition reads
  // the agent straight back in on the next load, for good rather than until a
  // restart, and `firstFreeAgentId` then mints `<id>-2` for the next import of
  // the same agent, climbing once per cycle. `agents.delete` has always passed
  // it; this module said it mirrored `agents.delete` and did not.
  //
  // A MUTATION OF THE FRESH CONFIG, under the config lock. It used to read a
  // write baseline and write a prune of `loadConfig()` against it, so a writer
  // that committed in between refused this write AFTER the grant was revoked
  // and the mapping dropped: the person was told "unavailable", the entry stayed
  // on the roster with nothing behind it, and trying again answered
  // `not_imported`. `pruneAgentConfig` returns every key of the config it was
  // given, so assigning its result over the fresh read is exactly the prune.
  await mutateConfigFile(
    (fresh) => {
      Object.assign(fresh, pruneAgentConfig(fresh as PlayerOneConfig, input.localAgentId).config);
      return true;
    },
    { label: WRITER_LABEL, agentFileDeleteIds: [input.localAgentId] },
  );
  invalidateImportedAgentCache();
  // Everything stored about the agent goes with it, as it does for
  // `agents.delete`: its project memberships, tags and applied updates (and a
  // workspace row, which an import never has), its profile row and its entries
  // in plugin-state.json. After the prune, which is what defines the removal;
  // a place that could not be removed is said and not thrown, because the
  // agent is already gone and a retry could only answer `not_imported`. The
  // opener, not its result: an open that throws costs only the places that
  // are in that store.
  const notRemoved = describeRemovalFailures(
    await removeAgentRecord(input.localAgentId, { store: getOrchestrationDb }),
  );
  if (notRemoved) {
    log.warn(`a2a import removal: not everything stored about ${input.localAgentId} was removed: ${notRemoved}`);
  }
  // Same announcement as `agent.delete`: a row left the roster, so every open
  // page refetches instead of holding an agent that no longer exists.
  emitAgentsUpdated({ action: "a2a_import_removed", agentId: input.localAgentId });

  return { ok: true, localAgentId: input.localAgentId, revokedGrant };
}
