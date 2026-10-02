/**
 * An import's config write, with another writer committing in the middle of it.
 *
 * The release battery failed twice on 2026-10-02 with `a2a.pair.claim`
 * answering `UNAVAILABLE: ConfigWriteConflictError: Config changed during write
 * acquisition` (team-room run 37019120741, pairing-lifecycle run 37061065122).
 * The gateway log named the other writer: `writer=skills-sync`, the boot's
 * skills enablement, committing on a fresh instance after the gateway had
 * started serving and while the person's claim was between reading the config
 * and writing it. Both passed on a re-run; for a customer it is a pairing that
 * fails at random with "unavailable" because something else wrote config.
 *
 * THE INTERLEAVING IS FORCED, NOT HOPED FOR. The background writer is started
 * the first time anything reads a config write baseline, which is the moment
 * the import has looked at the config and not yet written it. It is started and
 * not awaited: the config lock's queue position is taken synchronously in the
 * call, so the order the two writers reach the lock is fixed by this test and
 * not by timing. No sleeps.
 *
 * What has to be true afterwards is both changes, not either: the import's
 * roster entry AND the other writer's key.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as io from "../../config/io.js";
import { mutateConfigFile } from "../../config/mutate.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { createA2aGrant, getA2aGrant, getA2aImportedAgent } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "./authz.js";
import { registerImportedAgent } from "./register-imported.js";
import { removeImportedAgent } from "./remove-imported.js";

const OPERATOR: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };
const REMOTE = createA2aTestKeys();

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-import-race-");
});

afterEach(() => {
  vi.restoreAllMocks();
  env.dispose();
});

type StoredConfig = {
  agents?: { list?: Array<{ id?: string; runtime?: { type?: string } }> };
  skills?: { entries?: Record<string, { enabled?: boolean }> };
};

function readStoredConfig(): StoredConfig {
  return JSON.parse(fs.readFileSync(path.join(env.directory, "easy.json"), "utf8")) as StoredConfig;
}

/** What `skills-sync` did on the failing boots: one more `skills.entries` key, under the config lock. */
async function backgroundSkillsWrite(): Promise<void> {
  await mutateConfigFile(
    (config) => {
      config.skills = {
        ...config.skills,
        entries: { ...config.skills?.entries, "channel-discord": { enabled: true } },
      };
      return true;
    },
    { label: "skills-sync" },
  );
}

/**
 * Start `writer` the first time a config write baseline is read, and hand back
 * a way to wait for it. The first reader is the writer under test.
 */
function startWriterOnFirstBaselineRead(writer: () => Promise<void>): { landed: () => Promise<void> } {
  const realRead = io.readConfigFileSnapshotForWrite;
  let started: Promise<void> | null = null;
  vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
    const result = await realRead(...args);
    started ??= writer();
    return result;
  });
  return {
    landed: async () => {
      expect(started, "the interleaved writer never started").not.toBeNull();
      await started;
    },
  };
}

async function setUpApprovedImport() {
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

describe("an import's config write while another writer commits", () => {
  it("registers the claim and keeps the other writer's key, instead of refusing as unavailable", async () => {
    const { peer, publication, grant } = await setUpApprovedImport();
    const background = startWriterOnFirstBaselineRead(backgroundSkillsWrite);

    const registered = await registerImportedAgent({ grantId: grant.grantId, peer, publication });
    await background.landed();

    expect(registered.created).toBe(true);
    const stored = readStoredConfig();
    expect(stored.agents?.list?.map((entry) => entry.id)).toEqual(["main", registered.registration.localAgentId]);
    expect(stored.agents?.list?.[1]?.runtime).toEqual({ type: "a2a" });
    expect(stored.skills?.entries?.["channel-discord"]).toEqual({ enabled: true });
  });

  it("removes an import and keeps the other writer's key, rather than stranding the roster entry", async () => {
    const { peer, publication, grant } = await setUpApprovedImport();
    const { registration } = await registerImportedAgent({ grantId: grant.grantId, peer, publication });
    const background = startWriterOnFirstBaselineRead(backgroundSkillsWrite);

    // The removal revokes and unmaps BEFORE it writes the config, so a refused
    // write here was the worst case: the person saw "unavailable", the entry
    // stayed on the roster with nothing behind it, and a second try answered
    // `not_imported`.
    const removed = await removeImportedAgent({ localAgentId: registration.localAgentId, caller: OPERATOR });
    await background.landed();

    expect(removed).toMatchObject({ ok: true, localAgentId: registration.localAgentId, revokedGrant: true });
    expect(getA2aImportedAgent(registration.localAgentId)).toBeNull();
    expect(getA2aGrant(grant.grantId)?.state).toBe("revoked");
    const stored = readStoredConfig();
    expect(stored.agents?.list?.map((entry) => entry.id)).toEqual(["main"]);
    expect(stored.skills?.entries?.["channel-discord"]).toEqual({ enabled: true });
  });
});
