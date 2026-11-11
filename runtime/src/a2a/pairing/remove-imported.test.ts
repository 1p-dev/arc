/**
 * Taking an imported agent off the roster, and what has to be true afterwards.
 *
 * The pair of writes is the whole point: a registration with no mapping fails
 * closed, a mapping with no registration is a row nothing can address, and a
 * live grant behind a row nobody can see is authority with no operator surface.
 * Each of the three is asserted separately rather than through one "it worked".
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAgentProfileRow, recordChosenAgentProfile } from "../../agents/agent-profiles/store.js";
import { listAgentIds } from "../../agents/agent-scope.js";
import { isImportedAgentId } from "../../agents/policy/imported-agents.js";
import { getAgentTags, setAgentTags } from "../../agents/tags/store.js";
import {
  getAgentToolConfig,
  loadToolConfigCache,
  setAgentToolConfig,
} from "../../agents/tools/registry/agent-tool-config.js";
import { loadConfig } from "../../config/config.js";
import { createProject, listLinksForProject, listProjectsForEntity } from "../../projects/store.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { createA2aGrant, getA2aGrant, getA2aImportedAgent, registerA2aImportedAgent } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "./authz.js";
import { buildImportedLocalAgentId, registerImportedAgent } from "./register-imported.js";
import { removeImportedAgent } from "./remove-imported.js";

const OPERATOR: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };
const REMOTE = createA2aTestKeys();

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-remove-");
});

afterEach(() => {
  env.dispose();
});

function readAgentIds(): string[] {
  const raw = JSON.parse(fs.readFileSync(path.join(env.directory, "1p.json"), "utf8")) as {
    agents?: { list?: Array<{ id?: string }> };
  };
  return (raw.agents?.list ?? []).map((entry) => String(entry.id));
}

/** The same peer, publication and grant, without the hand-written roster entry. */
async function setUpImportForRegistration() {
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
  return { peer, publication, grant };
}

async function setUpImport(options?: { revoked?: boolean }) {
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
    state: options?.revoked ? "revoked" : "active",
  });
  await registerA2aImportedAgent({ localAgentId: "acme-researcher", grantId: grant.grantId });
  env.writeAgentsConfig([{ id: "main" }, { id: "acme-researcher", runtime: { type: "a2a" } }]);
  return { grant };
}

describe("removeImportedAgent", () => {
  it("takes the registration, the mapping and the access away together", async () => {
    const { grant } = await setUpImport();
    const result = await removeImportedAgent({ localAgentId: "acme-researcher", caller: OPERATOR });
    expect(result).toMatchObject({ ok: true, localAgentId: "acme-researcher", revokedGrant: true });

    expect(getA2aImportedAgent("acme-researcher")).toBeNull();
    expect(getA2aGrant(grant.grantId)?.state).toBe("revoked");
    expect(readAgentIds()).toEqual(["main"]);
    // The cache is the thing every access boundary reads, so the removal has to
    // reach it or the id stays "imported" until something else invalidates.
    expect(isImportedAgentId("acme-researcher")).toBe(false);
  });

  /**
   * PER-AGENT FILES ARE THE STORAGE MODEL in production (`agentFilesMode`
   * defaults to "only"; a vitest process defaults to "off" so fixtures stay
   * hermetic). The cases about the file opt in: without `agentFileDeleteIds`
   * the root config is pruned and `<state>/agents/<id>/agent.json` is not, and
   * composition reads the agent straight back in -- for good, not until the
   * next restart. And the delete TOMBSTONES the id, so the next write of it
   * has to revive it.
   */
  async function withAgentFiles(run: () => Promise<void>): Promise<void> {
    const previous = process.env.PLAYER_ONE_AGENT_FILES;
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    try {
      await run();
    } finally {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_AGENT_FILES;
      } else {
        process.env.PLAYER_ONE_AGENT_FILES = previous;
      }
    }
  }

  it("is gone from the roster, and frees its id for a re-import", async () => {
    await withAgentFiles(removeAndReimport);
  });

  it("comes back whole when the same agent is paired again, filed in the project the claim names (#876)", async () => {
    // THE SHAKEDOWN'S STEPS: import, remove, pair again under the same label
    // (a NEW grant, the old one revoked), and claim into a project. The same
    // local id is minted, and its file was tombstoned by the removal, so a
    // write that did not revive it left the id out of the composed roster:
    // filing failed with `project_entity_not_found:agent:<id>`, and a claim
    // with no project made an import with no roster row.
    await withAgentFiles(async () => {
      const { peer, publication, grant } = await setUpImportForRegistration();
      const first = await registerImportedAgent({ grantId: grant.grantId, peer, publication });
      const localAgentId = first.registration.localAgentId;
      await removeImportedAgent({ localAgentId, caller: OPERATOR });

      const project = createProject({ name: "Acme" });
      const again = await createA2aGrant({
        direction: "import",
        granteePeerId: peer.peerId,
        publicationId: publication.publicationId,
        state: "active",
      });
      const second = await registerImportedAgent({ grantId: again.grantId, peer, publication, projectId: project.id });

      expect(second.registration.localAgentId).toBe(localAgentId);
      // On the roster, which is what makes it exist and what dispatch reads.
      expect(listAgentIds(loadConfig())).toContain(localAgentId);
      expect(isImportedAgentId(localAgentId)).toBe(true);
      // And filed where the claim asked.
      expect(listProjectsForEntity("agent", localAgentId).map((row) => row.id)).toEqual([project.id]);
    });
  });

  it("leaves no agent file behind when filing a new import fails", async () => {
    // The rollback wrote the root entry out and left the agent's FILE, which
    // composition reads the agent back from: an agent on the roster with no
    // mapping, which every dispatch path fails closed on.
    await withAgentFiles(async () => {
      const { peer, publication, grant } = await setUpImportForRegistration();
      await expect(
        registerImportedAgent({ grantId: grant.grantId, peer, publication, projectId: "gone-project" }),
      ).rejects.toThrow();
      expect(listAgentIds(loadConfig())).toEqual(["main"]);
    });
  });

  async function removeAndReimport(): Promise<void> {
    // Registered the way the claim path registers: through `applyAgentConfig`
    // and the config writer, so the per-agent FILE exists. That file is the
    // thing a prune of the root config does not remove, and the thing
    // `composeAgentsIntoConfig` reads the agent back out of.
    const { peer, publication, grant } = await setUpImportForRegistration();
    const first = await registerImportedAgent({ grantId: grant.grantId, peer, publication });
    expect(listAgentIds(loadConfig())).toContain(first.registration.localAgentId);

    await removeImportedAgent({ localAgentId: first.registration.localAgentId, caller: OPERATOR });

    // The FILE is not the roster. `agents.delete` passes `agentFileDeleteIds`
    // so the in-process config repairs itself; without it the removed agent
    // keeps answering from `loadConfig()` until the gateway restarts, and the
    // next import of the same agent is minted `acme-researcher-2` because
    // `firstFreeAgentId` reads that same stale list.
    expect(listAgentIds(loadConfig())).not.toContain(first.registration.localAgentId);

    // And the next import of the same agent gets the id back, rather than
    // climbing to `-2` once per remove-and-re-import cycle -- and is on the
    // roster under it, rather than written and composed away by the tombstone.
    const second = await registerImportedAgent({ grantId: grant.grantId, peer, publication });
    expect(second.registration.localAgentId).toBe(first.registration.localAgentId);
    expect(listAgentIds(loadConfig())).toContain(second.registration.localAgentId);
  }

  it("takes its project memberships, tags and profile row with it, so a project stops listing it", async () => {
    // Found live on 2026-09-26 after #876: the import was gone from the roster
    // and still a member of the project it was claimed into, and the next
    // import of the same agent (the same id) inherited that and its tags. The
    // one removal `agents.delete` uses (`removeAgentRecord`, #875) now
    // runs here too.
    const { peer, publication, grant } = await setUpImportForRegistration();
    const project = createProject({ name: "Acme" });
    const made = await registerImportedAgent({ grantId: grant.grantId, peer, publication, projectId: project.id });
    const localAgentId = made.registration.localAgentId;
    setAgentTags(localAgentId, ["research"]);
    await recordChosenAgentProfile({ agentId: localAgentId, profile: "worker" });
    // The control: without the filing and the tag there is nothing to take away.
    expect(listProjectsForEntity("agent", localAgentId).map((row) => row.id)).toEqual([project.id]);
    expect(getAgentTags(localAgentId)).toContain("research");
    expect(readAgentProfileRow(localAgentId)?.provenance).toBe("chosen");

    await removeImportedAgent({ localAgentId, caller: OPERATOR });

    expect(listProjectsForEntity("agent", localAgentId)).toEqual([]);
    expect(listLinksForProject(project.id, "agent").map((link) => link.entityId)).not.toContain(localAgentId);
    expect(getAgentTags(localAgentId)).not.toContain("research");
    // Its profile row too, chosen or not: the next agent of this id starts with none.
    expect(readAgentProfileRow(localAgentId)).toBeUndefined();
  });

  it("an import is settled as any newly registered agent is: its profile row at once, and nothing an earlier agent of its id left", async () => {
    const { peer, publication, grant } = await setUpImportForRegistration();
    // What a registration taken away by hand leaves under the id this import
    // is about to be given: a tool override and a profile chosen for another.
    const expectedId = buildImportedLocalAgentId({ peer, publication });
    loadToolConfigCache();
    await setAgentToolConfig(expectedId, { group: "coordinator", deny: ["exec"] });
    await recordChosenAgentProfile({ agentId: expectedId, profile: "coordinator" });

    const made = await registerImportedAgent({ grantId: grant.grantId, peer, publication });

    expect(made.registration.localAgentId).toBe(expectedId);
    expect(getAgentToolConfig(expectedId)).toBeNull();
    // Before any restart, and the guess: nobody chose a profile for an import.
    expect(readAgentProfileRow(expectedId)).toMatchObject({ profile: "worker", provenance: "guessed" });
  });

  it("says so rather than revoking twice when the grant already ended", async () => {
    const { grant } = await setUpImport({ revoked: true });
    const result = await removeImportedAgent({ localAgentId: "acme-researcher", caller: OPERATOR });
    expect(result).toMatchObject({ ok: true, revokedGrant: false });
    expect(getA2aGrant(grant.grantId)?.state).toBe("revoked");
    expect(readAgentIds()).toEqual(["main"]);
  });

  it("is refused for an agent this instance was not given", async () => {
    await setUpImport();
    expect(await removeImportedAgent({ localAgentId: "main", caller: OPERATOR })).toEqual({
      ok: false,
      reason: "not_imported",
    });
    // And nothing was written on the way to saying no.
    expect(readAgentIds()).toEqual(["main", "acme-researcher"]);
  });

  it("is refused without the pairing scope", async () => {
    await setUpImport();
    const result = await removeImportedAgent({
      localAgentId: "acme-researcher",
      caller: { kind: "human", role: "operator", scopes: [] },
    });
    expect(result).toMatchObject({ ok: false, reason: "missing_scope" });
    expect(getA2aImportedAgent("acme-researcher")).not.toBeNull();
  });

  it("removes a second time as a plain refusal, not a crash", async () => {
    await setUpImport();
    await removeImportedAgent({ localAgentId: "acme-researcher", caller: OPERATOR });
    expect(await removeImportedAgent({ localAgentId: "acme-researcher", caller: OPERATOR })).toEqual({
      ok: false,
      reason: "not_imported",
    });
  });
});
