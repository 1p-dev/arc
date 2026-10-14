/**
 * An imported agent reaches the roster as a REMOTE one, through the real
 * writer and the real storage model.
 *
 * The badge, the withheld controls and the composer's "this leaves your
 * instance" line all hang on one field, `executionKind`, and it is produced by
 * a chain nothing tested end to end: `registerImportedAgent` writes
 * `runtime: { type: "a2a" }` through the ordinary agent writer, which in
 * production puts the entry in `<state>/agents/<id>/agent.json` rather than in
 * the root document (`agentFilesMode` defaults to "only"; a vitest process
 * defaults to "off", so this case opts in), and the next composed read has to
 * bring that block back for `listAgentsForGateway` to classify the row.
 *
 * Drop the block anywhere along there and nothing fails: the agent is still
 * registered, still addressable, still in the roster. It simply looks local,
 * which is the permissive answer at every one of those four readers.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../config/config.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { listAgentsForGateway } from "../../gateway/session-utils.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { createA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { registerImportedAgent } from "./register-imported.js";

const REMOTE = createA2aTestKeys();

let env: A2aTestEnvironment;
let previousAgentFiles: string | undefined;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-roster-kind-");
  previousAgentFiles = process.env.PLAYER_ONE_AGENT_FILES;
});

afterEach(() => {
  if (previousAgentFiles === undefined) {
    delete process.env.PLAYER_ONE_AGENT_FILES;
  } else {
    process.env.PLAYER_ONE_AGENT_FILES = previousAgentFiles;
  }
  env.dispose();
});

async function completeAnImport() {
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId: "researcher",
    displayName: "Rae",
  });
  const grant = await createA2aGrant({
    direction: "import",
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  env.writeAgentsConfig([{ id: "main" }]);
  return await registerImportedAgent({ grantId: grant.grantId, peer, publication });
}

describe("an imported agent's roster row", () => {
  it("says a2a when the entry is in the root document", async () => {
    const registered = await completeAnImport();
    const row = listAgentsForGateway(loadConfig()).agents.find(
      (agent) => agent.id === registered.registration.localAgentId,
    );
    expect(row?.executionKind).toBe("a2a");
    // And the instance's own agent is still plainly local beside it, so the
    // assertion above is about this row and not about a projection that has
    // stopped answering.
    expect(listAgentsForGateway(loadConfig()).agents.find((agent) => agent.id === "main")?.executionKind).toBe(
      "embedded",
    );
  });

  it("still says a2a after the per-agent file round trip production actually uses", async () => {
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    const registered = await completeAnImport();

    // In this mode the root document carries no `agents.list` at all; the
    // entries come back from the files. Compose the way `player-one-boot` and
    // `mutateConfigFile` do, from a document with nothing in it.
    const composed = composeAgentsIntoConfig({ session: { mainKey: "main" } } as ReturnType<typeof loadConfig>);
    const rows = listAgentsForGateway(composed).agents;

    expect(rows.map((agent) => agent.id)).toContain(registered.registration.localAgentId);
    expect(rows.find((agent) => agent.id === registered.registration.localAgentId)?.executionKind).toBe("a2a");
  });
});
