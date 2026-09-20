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
import { isImportedAgentId } from "../../agents/policy/imported-agents.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { createA2aGrant, getA2aGrant, getA2aImportedAgent, registerA2aImportedAgent } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import type { A2aPairingCaller } from "./authz.js";
import { removeImportedAgent } from "./remove-imported.js";

const OPERATOR: A2aPairingCaller = { kind: "human", role: "operator", scopes: ["operator.write"] };
const REMOTE = createA2aTestKeys();

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-remove-");
});

afterEach(() => {
  env.dispose();
});

function readAgentIds(): string[] {
  const raw = JSON.parse(fs.readFileSync(path.join(env.directory, "easy.json"), "utf8")) as {
    agents?: { list?: Array<{ id?: string }> };
  };
  return (raw.agents?.list ?? []).map((entry) => String(entry.id));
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
