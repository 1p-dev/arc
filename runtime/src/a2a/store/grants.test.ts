import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import {
  activateA2aGrant,
  createA2aGrant,
  findLatestA2aGrant,
  findLiveA2aGrant,
  getA2aGrant,
  getA2aImportedAgent,
  getA2aImportedAgentByGrant,
  listA2aGrants,
  listA2aImportedAgents,
  registerA2aImportedAgent,
  revokeA2aGrant,
} from "./grants.js";

/**
 * Grants, and the local registration an approved import gets.
 *
 * The case that bites is `refuses a second live grant for the same triple`:
 * without the partial unique index two approvals of the same thing both live,
 * and revoking "the" grant leaves the other one admitting traffic.
 *
 * The pins around it are revocation staying terminal, a fresh approval being
 * allowed only after a revocation, the two directions being independent, and
 * one registration per grant.
 */

const TRIPLE = { direction: "export", granteePeerId: "peer-a", publicationId: "pub-1" } as const;

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-grants-");
});

afterEach(() => {
  env.dispose();
});

describe("grants", () => {
  // THE ONE THAT BITES.
  it("refuses a second live grant for the same triple", async () => {
    await createA2aGrant({ ...TRIPLE, state: "active" });
    await expect(createA2aGrant({ ...TRIPLE, state: "pending" })).rejects.toThrow();
    expect(listA2aGrants()).toHaveLength(1);
  });

  it("allows a fresh approval only after the previous grant was revoked", async () => {
    const first = await createA2aGrant({ ...TRIPLE, state: "active" });
    await revokeA2aGrant(first.grantId);
    const second = await createA2aGrant({ ...TRIPLE, state: "pending" });
    expect(second.grantId).not.toBe(first.grantId);
    expect(getA2aGrant(first.grantId)?.state).toBe("revoked");
    expect(listA2aGrants()).toHaveLength(2);
  });

  it("keeps the two directions independent", async () => {
    const exported = await createA2aGrant({ ...TRIPLE, state: "active" });
    const imported = await createA2aGrant({ ...TRIPLE, direction: "import", state: "active" });
    await revokeA2aGrant(exported.grantId);
    expect(findLiveA2aGrant(TRIPLE)).toBeNull();
    expect(findLiveA2aGrant({ ...TRIPLE, direction: "import" })?.grantId).toBe(imported.grantId);
  });

  it("activates only a pending grant and never revives a revoked one", async () => {
    const grant = await createA2aGrant({ ...TRIPLE, state: "pending" });
    expect((await activateA2aGrant(grant.grantId))?.state).toBe("active");
    await revokeA2aGrant(grant.grantId);
    expect(await activateA2aGrant(grant.grantId)).toBeNull();
    expect(getA2aGrant(grant.grantId)?.state).toBe("revoked");
  });

  it("keeps the first revocation time when revoked twice", async () => {
    const grant = await createA2aGrant({ ...TRIPLE, state: "active" });
    expect((await revokeA2aGrant(grant.grantId, () => 1_000))?.revokedAtMs).toBe(1_000);
    expect((await revokeA2aGrant(grant.grantId, () => 9_000))?.revokedAtMs).toBe(1_000);
  });

  it("tells a revoked grant apart from one that never existed", async () => {
    // The caller is already authenticated at this point, so "you had access and
    // it was ended" and "you never had access" are different operator facts.
    expect(findLatestA2aGrant(TRIPLE)).toBeNull();
    const grant = await createA2aGrant({ ...TRIPLE, state: "active" });
    await revokeA2aGrant(grant.grantId);
    expect(findLatestA2aGrant(TRIPLE)?.state).toBe("revoked");
    expect(findLiveA2aGrant(TRIPLE)).toBeNull();
  });

  it("filters the list by direction and grantee", async () => {
    await createA2aGrant({ ...TRIPLE, state: "active" });
    await createA2aGrant({ ...TRIPLE, direction: "import", state: "active" });
    await createA2aGrant({ ...TRIPLE, granteePeerId: "peer-b", state: "active" });
    expect(listA2aGrants({ direction: "export" })).toHaveLength(2);
    expect(listA2aGrants({ granteePeerId: "peer-b" })).toHaveLength(1);
  });

  it("survives a restart", async () => {
    const grant = await createA2aGrant({ ...TRIPLE, state: "active" });
    env.restart();
    expect(findLiveA2aGrant(TRIPLE)?.grantId).toBe(grant.grantId);
  });
});

describe("imported registrations", () => {
  it("binds one local agent id to one grant, and is idempotent on retry", async () => {
    const grant = await createA2aGrant({ ...TRIPLE, direction: "import", state: "active" });
    const first = await registerA2aImportedAgent({ localAgentId: "acme-researcher", grantId: grant.grantId });
    const retry = await registerA2aImportedAgent({ localAgentId: "acme-researcher-2", grantId: grant.grantId });
    expect(retry.localAgentId).toBe(first.localAgentId);
    expect(listA2aImportedAgents()).toHaveLength(1);
    expect(getA2aImportedAgentByGrant(grant.grantId)?.localAgentId).toBe("acme-researcher");
    expect(getA2aImportedAgent("acme-researcher")?.grantId).toBe(grant.grantId);
  });

  it("outlives its grant's revocation so the roster can still show it", async () => {
    const grant = await createA2aGrant({ ...TRIPLE, direction: "import", state: "active" });
    await registerA2aImportedAgent({ localAgentId: "acme-researcher", grantId: grant.grantId });
    await revokeA2aGrant(grant.grantId);
    expect(getA2aImportedAgent("acme-researcher")?.grantId).toBe(grant.grantId);
  });
});
