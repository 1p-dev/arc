import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "./a2a.test-helpers.js";
import { A2A_REMOTE_DISPATCH_AVAILABLE } from "./contract.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "./conversation/return-route.js";
import { loadA2aInstanceIdentity, resolveA2aIdentityPath, rotateA2aInstanceIdentity } from "./identity.js";
import { signA2aRequest } from "./request-auth.js";
import {
  authenticateA2aPeerRequest,
  authorizeA2aRequest,
  ensureSelfA2aPeer,
  lookupA2aGrantForTarget,
  resolveImportedA2aTarget,
  revokeA2aGrantById,
} from "./service.js";
import { openA2aContext } from "./store/contexts.js";
import {
  a2aGrantReturnOrigin,
  activateA2aGrant,
  createA2aGrant,
  getA2aGrant,
  registerA2aImportedAgent,
  revokeA2aGrant,
} from "./store/grants.js";
import { upsertA2aPeer } from "./store/peers.js";
import { upsertA2aPublishedAgent } from "./store/publications.js";
import { setA2aTransport, type A2aTransport } from "./transport/types.js";

/**
 * The four frozen contracts, against the real store and the real signature
 * profile.
 *
 * The case that BITES is `refuses a peer whose grant was revoked`: drop the
 * grant recheck from `authorizeA2aRequest` and a revoked peer keeps talking for
 * as long as it holds a key, which is exactly what revocation is for.
 *
 * The regression pins around it are the ways that defect arrives: a peer with
 * no grant at all, a grant a human has not approved yet, a grant for a
 * DIFFERENT published agent of the same peer, a request signed by our own key,
 * a replay that survives a restart, and an a2a registration whose store mapping
 * is missing (which must fail, never run locally).
 */

const REMOTE = createA2aTestKeys();
const OTHER_PEER = createA2aTestKeys();

/** The self peer, or an explicit failure: every caller here expects success. */
async function selfPeer() {
  const result = await ensureSelfA2aPeer();
  if (!result.ok) {
    throw new Error(`self peer unavailable: ${result.reason}`);
  }
  return result.peer;
}

const HOST_AGENT = "researcher";
const REQUEST_URL = `https://host.example/a2a/${HOST_AGENT}`;
const EXPECTED_ORIGIN = "https://host.example";
const BODY = JSON.stringify({ jsonrpc: "2.0", method: "message/send", params: {} });

let env: A2aTestEnvironment;

function writeAgentsConfig(agents: Array<Record<string, unknown>>): void {
  env.writeAgentsConfig(agents);
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-service-");
});

afterEach(() => {
  env.dispose();
});

/** The publishing side: our agent is offered, one peer is approved for it. */
async function setUpExportGrant(options?: { activate?: boolean; hostAgentId?: string }) {
  const self = await selfPeer();
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: self.peerId,
    hostAgentId: options?.hostAgentId ?? HOST_AGENT,
  });
  const grant = await createA2aGrant({
    direction: "export",
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: options?.activate === false ? "pending" : "active",
  });
  return { self, peer, publication, grant };
}

async function callAs(signer: { keyId: string; privateKeyPem: string }, overrides?: { url?: string; nonce?: string }) {
  const url = overrides?.url ?? REQUEST_URL;
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body: BODY,
    keyId: signer.keyId,
    privateKeyPem: signer.privateKeyPem,
    nonce: overrides?.nonce,
  });
  return await authorizeA2aRequest({
    method: "POST",
    url,
    headers,
    body: BODY,
    targetAgentId: HOST_AGENT,
    expectedOrigin: EXPECTED_ORIGIN,
  });
}

describe("authorizeA2aRequest", () => {
  it("admits an approved peer and names the local agent from the grant", async () => {
    const { peer, grant } = await setUpExportGrant();
    const result = await callAs(REMOTE);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.authorized.peer.peerId).toBe(peer.peerId);
    expect(result.authorized.grant.grantId).toBe(grant.grantId);
    expect(result.authorized.localAgentId).toBe(HOST_AGENT);
  });

  // THE ONE THAT BITES.
  it("refuses a peer whose grant was revoked", async () => {
    const { grant } = await setUpExportGrant();
    await revokeA2aGrantById(grant.grantId);
    expect(await callAs(REMOTE)).toEqual({ ok: false, reason: "grant_revoked", status: 403 });
  });

  it("refuses a peer with no grant at all (regression pin: no approval)", async () => {
    const self = await selfPeer();
    await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    await upsertA2aPublishedAgent({ hostPeerId: self.peerId, hostAgentId: HOST_AGENT });
    expect(await callAs(REMOTE)).toEqual({ ok: false, reason: "no_grant", status: 403 });
  });

  it("refuses a grant no human has approved (regression pin: pending)", async () => {
    await setUpExportGrant({ activate: false });
    expect(await callAs(REMOTE)).toEqual({ ok: false, reason: "grant_pending", status: 403 });
  });

  it("refuses a key this instance has never paired with (regression pin: wrong peer)", async () => {
    await setUpExportGrant();
    expect(await callAs(OTHER_PEER)).toMatchObject({ ok: false, reason: "unknown_peer", status: 401 });
  });

  it("refuses a paired peer with a grant for a different published agent", async () => {
    // Approval of one agent authorizes nothing else the same peer can reach.
    const self = await selfPeer();
    const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    const other = await upsertA2aPublishedAgent({ hostPeerId: self.peerId, hostAgentId: "planner" });
    await upsertA2aPublishedAgent({ hostPeerId: self.peerId, hostAgentId: HOST_AGENT });
    const grant = await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: other.publicationId,
      state: "active",
    });
    expect(grant.state).toBe("active");
    expect(await callAs(REMOTE)).toEqual({ ok: false, reason: "no_grant", status: 403 });
  });

  it("refuses an import grant presented as admission for an incoming call", async () => {
    // Transport direction is not authorization direction. Our own approval to
    // CALL this peer never lets them call us.
    const self = await selfPeer();
    const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peerId, hostAgentId: HOST_AGENT });
    await createA2aGrant({
      direction: "import",
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
      state: "active",
    });
    expect(await callAs(REMOTE)).toEqual({ ok: false, reason: "no_grant", status: 403 });
  });

  it("refuses a request signed by this instance's own key", async () => {
    // A public URL never grants access, including to the same owner.
    await setUpExportGrant();
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("identity unavailable");
    }
    expect(await callAs({ keyId: identity.identity.keyId, privateKeyPem: identity.identity.privateKeyPem })).toEqual({
      ok: false,
      reason: "self_peer",
      status: 403,
    });
  });

  it("ignores a caller-supplied agent id in the body (regression pin: forged caller id)", async () => {
    // The executing agent comes from the grant. A peer naming main, an operator
    // or another agent in its payload changes nothing.
    const { peer } = await setUpExportGrant();
    const forged = JSON.stringify({
      jsonrpc: "2.0",
      method: "message/send",
      params: { agentId: "main", callerAgentId: "main", peerId: "somebody-else" },
    });
    const headers = await signA2aRequest({
      method: "POST",
      url: REQUEST_URL,
      body: forged,
      keyId: REMOTE.keyId,
      privateKeyPem: REMOTE.privateKeyPem,
    });
    const result = await authorizeA2aRequest({
      method: "POST",
      url: REQUEST_URL,
      headers,
      body: forged,
      targetAgentId: HOST_AGENT,
      expectedOrigin: EXPECTED_ORIGIN,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.authorized.localAgentId).toBe(HOST_AGENT);
    expect(result.authorized.peer.peerId).toBe(peer.peerId);
  });

  it("refuses a request addressed to an authority this instance does not answer for", async () => {
    // A signature binds the authority the VERIFIER reconstructed. Without this
    // comparison, a second hostname pointed at this instance, or a proxy that
    // rewrites Host, lets a peer's signature verify for a host it never meant.
    await setUpExportGrant();
    const url = "https://other.example/a2a/researcher";
    const headers = await signA2aRequest({
      method: "POST",
      url,
      body: BODY,
      keyId: REMOTE.keyId,
      privateKeyPem: REMOTE.privateKeyPem,
    });
    const result = await authorizeA2aRequest({
      method: "POST",
      url,
      headers,
      body: BODY,
      targetAgentId: HOST_AGENT,
      expectedOrigin: EXPECTED_ORIGIN,
    });
    expect(result).toMatchObject({ ok: false, reason: "wrong_origin", status: 401 });
  });

  it("compares origins in one normal form", async () => {
    // Case, the default port and a trailing path must not decide an audience.
    const { peer } = await setUpExportGrant();
    expect(peer.isSelf).toBe(false);
    const headers = await signA2aRequest({
      method: "POST",
      url: REQUEST_URL,
      body: BODY,
      keyId: REMOTE.keyId,
      privateKeyPem: REMOTE.privateKeyPem,
    });
    const result = await authorizeA2aRequest({
      method: "POST",
      url: REQUEST_URL,
      headers,
      body: BODY,
      targetAgentId: HOST_AGENT,
      expectedOrigin: "HTTPS://Host.Example:443/",
    });
    expect(result.ok).toBe(true);
  });

  it("refuses when this instance has no readable configured origin", async () => {
    await setUpExportGrant();
    const headers = await signA2aRequest({
      method: "POST",
      url: REQUEST_URL,
      body: BODY,
      keyId: REMOTE.keyId,
      privateKeyPem: REMOTE.privateKeyPem,
    });
    const result = await authorizeA2aRequest({
      method: "POST",
      url: REQUEST_URL,
      headers,
      body: BODY,
      targetAgentId: HOST_AGENT,
      expectedOrigin: "",
    });
    expect(result).toMatchObject({ ok: false, reason: "wrong_origin" });
  });

  it("refuses a route naming an agent this instance has not published", async () => {
    const self = await selfPeer();
    const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peerId, hostAgentId: HOST_AGENT });
    await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
      state: "active",
    });
    const url = "https://host.example/a2a/ghost";
    const headers = await signA2aRequest({
      method: "POST",
      url,
      body: BODY,
      keyId: REMOTE.keyId,
      privateKeyPem: REMOTE.privateKeyPem,
    });
    const result = await authorizeA2aRequest({
      method: "POST",
      url,
      headers,
      body: BODY,
      targetAgentId: "ghost",
      expectedOrigin: EXPECTED_ORIGIN,
    });
    expect(result).toEqual({ ok: false, reason: "unknown_publication", status: 403 });
  });

  it("refuses a replay, and still refuses it after a restart (regression pin: restart)", async () => {
    await setUpExportGrant();
    const headers = await signA2aRequest({
      method: "POST",
      url: REQUEST_URL,
      body: BODY,
      keyId: REMOTE.keyId,
      privateKeyPem: REMOTE.privateKeyPem,
    });
    const replay = async () =>
      await authorizeA2aRequest({
        method: "POST",
        url: REQUEST_URL,
        headers,
        body: BODY,
        targetAgentId: HOST_AGENT,
        expectedOrigin: EXPECTED_ORIGIN,
      });

    expect((await replay()).ok).toBe(true);
    expect(await replay()).toMatchObject({ ok: false, reason: "replayed_nonce" });

    // The gateway restarts. An in-memory nonce set would reopen the window here.
    env.restart();
    expect(await replay()).toMatchObject({ ok: false, reason: "replayed_nonce" });
  });
});

/**
 * The authentication half, called ON ITS OWN, which is how a file transfer
 * calls it (`files/transfer-authority.ts`).
 *
 * WHY IT EXISTS. `authorizeA2aRequest` asks for an agent WE published, and a
 * host fetching a set of files from an importer is a paired peer that uses no
 * publication of the importer's. So the first case is the reason: a paired peer
 * is ADMITTED here with no publication and no grant anywhere in the store, and
 * `authorizeA2aRequest` refuses the very same request. Admission says who is
 * calling and never that they may; the transfer asks that separately.
 *
 * Each refusal below was SEEN RED against a mutation of its own statement in
 * `authenticateA2aPeerRequest` (the lane record has the battery).
 */
describe("authenticateA2aPeerRequest", () => {
  const FILE_URL = `${EXPECTED_ORIGIN}/__files__/xfer_${"a".repeat(64)}/manifest`;

  async function authenticateAs(
    signer: { keyId: string; privateKeyPem: string },
    overrides?: { url?: string; signedAtMs?: number },
  ) {
    const url = overrides?.url ?? FILE_URL;
    const headers = await signA2aRequest({
      method: "GET",
      url,
      body: "",
      keyId: signer.keyId,
      privateKeyPem: signer.privateKeyPem,
      ...(overrides?.signedAtMs === undefined ? {} : { now: () => overrides.signedAtMs as number }),
    });
    return await authenticateA2aPeerRequest({ method: "GET", url, headers, body: "", expectedOrigin: EXPECTED_ORIGIN });
  }

  it("admits a paired peer that uses no publication of ours", async () => {
    await selfPeer();
    const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
    const result = await authenticateAs(REMOTE);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.authenticated.peer.peerId).toBe(peer.peerId);
    expect(result.authenticated.signature.keyId).toBe(REMOTE.keyId);
    // The positive control: nothing is published, so the conversation door
    // refuses the same signer. The admission above owes nothing to a grant.
    expect(await callAs(REMOTE)).toEqual({ ok: false, reason: "unknown_publication", status: 403 });
  });

  it("refuses this instance's own key", async () => {
    await selfPeer();
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("identity unavailable");
    }
    expect(
      await authenticateAs({ keyId: identity.identity.keyId, privateKeyPem: identity.identity.privateKeyPem }),
    ).toEqual({ ok: false, reason: "self_peer", status: 403 });
  });

  it("refuses a key no pairing ever stored", async () => {
    await selfPeer();
    await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    expect(await authenticateAs(OTHER_PEER)).toEqual({ ok: false, reason: "unknown_peer", status: 401 });
  });

  it("refuses a signature that is no longer fresh", async () => {
    await selfPeer();
    await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    expect(await authenticateAs(REMOTE, { signedAtMs: Date.now() - 60 * 60_000 })).toEqual({
      ok: false,
      reason: "stale_signature",
      status: 401,
    });
  });

  it("refuses the same signed request a second time", async () => {
    await selfPeer();
    await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    const headers = await signA2aRequest({
      method: "GET",
      url: FILE_URL,
      body: "",
      keyId: REMOTE.keyId,
      privateKeyPem: REMOTE.privateKeyPem,
    });
    const once = async () =>
      await authenticateA2aPeerRequest({
        method: "GET",
        url: FILE_URL,
        headers,
        body: "",
        expectedOrigin: EXPECTED_ORIGIN,
      });
    expect((await once()).ok).toBe(true);
    expect(await once()).toEqual({ ok: false, reason: "replayed_nonce", status: 401 });
  });

  it("refuses a request a paired peer signed for another origin", async () => {
    await selfPeer();
    await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    // Correctly signed, by a paired peer, for the address it names: only the
    // comparison with the origin THIS instance answers for can refuse it.
    const elsewhere = `https://elsewhere.example/__files__/xfer_${"a".repeat(64)}/manifest`;
    expect(await authenticateAs(REMOTE, { url: elsewhere })).toMatchObject({
      ok: false,
      reason: "wrong_origin",
      status: 401,
    });
  });
});

describe("grant lookup and revoke", () => {
  it("returns only the live grant for the exact triple", async () => {
    const { peer, publication, grant } = await setUpExportGrant();
    expect(
      lookupA2aGrantForTarget({
        direction: "export",
        granteePeerId: peer.peerId,
        publicationId: publication.publicationId,
      })?.grantId,
    ).toBe(grant.grantId);
    expect(
      lookupA2aGrantForTarget({
        direction: "import",
        granteePeerId: peer.peerId,
        publicationId: publication.publicationId,
      }),
    ).toBeNull();
  });

  it("leaves the opposite-direction grant of a reciprocal pair intact", async () => {
    // A imports B's researcher and B imports A's planner. Two grants, two ids;
    // revoking one says nothing about the other.
    const self = await selfPeer();
    const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    const ours = await upsertA2aPublishedAgent({ hostPeerId: self.peerId, hostAgentId: "planner" });
    const theirs = await upsertA2aPublishedAgent({ hostPeerId: peer.peerId, hostAgentId: "researcher" });
    const exported = await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: ours.publicationId,
      state: "active",
    });
    const imported = await createA2aGrant({
      direction: "import",
      granteePeerId: self.peerId,
      publicationId: theirs.publicationId,
      state: "active",
    });

    await revokeA2aGrantById(exported.grantId);

    expect(getA2aGrant(exported.grantId)?.state).toBe("revoked");
    expect(getA2aGrant(imported.grantId)?.state).toBe("active");
    expect(
      lookupA2aGrantForTarget({
        direction: "import",
        granteePeerId: self.peerId,
        publicationId: theirs.publicationId,
      })?.grantId,
    ).toBe(imported.grantId);
  });

  it("never revives a revoked grant", async () => {
    const { grant } = await setUpExportGrant({ activate: false });
    await revokeA2aGrantById(grant.grantId);
    expect(await activateA2aGrant(grant.grantId)).toBeNull();
    expect(getA2aGrant(grant.grantId)?.state).toBe("revoked");
  });

  it("is idempotent and keeps the first revocation time", async () => {
    const { grant } = await setUpExportGrant();
    const first = await revokeA2aGrantById(grant.grantId, () => 1_000);
    const second = await revokeA2aGrantById(grant.grantId, () => 2_000);
    expect(first?.revokedAtMs).toBe(1_000);
    expect(second?.revokedAtMs).toBe(1_000);
  });
});

describe("resolveImportedA2aTarget", () => {
  /** A bound transport that refuses everything: presence is the fact here. */
  const NO_TRANSPORT_DOUBLE: A2aTransport = {
    send: async () => ({ status: "refused", reason: "peer_unreachable" }),
    stream: async () => ({ status: "refused", reason: "peer_unreachable" }),
    resubscribe: async () => ({ status: "refused", reason: "peer_unreachable" }),
    cancel: async () => ({ status: "refused", reason: "peer_unreachable" }),
    fetchTask: async () => ({ status: "absent" as const }),
  };

  afterEach(() => {
    setA2aTransport(null);
  });

  async function setUpImport(options?: { activate?: boolean }) {
    const self = await selfPeer();
    const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
    const publication = await upsertA2aPublishedAgent({
      hostPeerId: peer.peerId,
      hostAgentId: "researcher",
      displayName: "Rae",
    });
    const grant = await createA2aGrant({
      direction: "import",
      granteePeerId: self.peerId,
      publicationId: publication.publicationId,
      state: options?.activate === false ? "pending" : "active",
    });
    await registerA2aImportedAgent({ localAgentId: "acme-researcher", grantId: grant.grantId });
    writeAgentsConfig([{ id: "acme-researcher", runtime: { type: "a2a" } }, { id: "main" }]);
    return { peer, publication, grant };
  }

  it("resolves an approved import to its peer, publication and grant", async () => {
    const { peer, publication, grant } = await setUpImport();
    const resolved = resolveImportedA2aTarget("acme-researcher");
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.target.peer.peerId).toBe(peer.peerId);
    expect(resolved.target.publication.publicationId).toBe(publication.publicationId);
    expect(resolved.target.publication.hostAgentId).toBe("researcher");
    expect(resolved.target.grant.grantId).toBe(grant.grantId);
    // Authorised and dispatchable, since section 02 chunk B landed the adapter
    // and the paired proof that a message crosses. The tripwire that used to be
    // here -- an assertion that the constant was false -- did its job: it
    // failed the moment the flip landed, which is when this expectation
    // changed.
    //
    // AND THE ROW NOW ASKS THE THIRD FACT. It used to claim reachable on the
    // grant and the build's constant alone, which is a badge a person acts on
    // in a process that never installed the routes. Binding a transport is
    // what makes the claim true, so the case binds one.
    expect(A2A_REMOTE_DISPATCH_AVAILABLE).toBe(true);
    setA2aTransport(NO_TRANSPORT_DOUBLE);
    const bound = resolveImportedA2aTarget("acme-researcher");
    expect(bound.ok && bound.target.dispatchable).toBe(true);
    expect(bound.ok ? bound.target.reason : "set").toBeUndefined();
  });

  it("does not say reachable in a process with no transport bound", async () => {
    // The roster row over-claimed and only the DISPATCH decision was truthful,
    // which is the half nobody reads. Found by the independent review of
    // section 02 chunk B (F10).
    await setUpImport();
    setA2aTransport(null);

    const resolved = resolveImportedA2aTarget("acme-researcher");

    expect(resolved.ok && resolved.target.dispatchable).toBe(false);
    expect(resolved.ok && resolved.target.reason).toBe("no_transport");
  });

  it("keeps a revoked import in the roster but not dispatchable", async () => {
    // Registration existence and dispatch eligibility are separate claims: the
    // row stays visible with its state, and nothing may be sent through it.
    const { grant } = await setUpImport();
    await revokeA2aGrantById(grant.grantId);
    const resolved = resolveImportedA2aTarget("acme-researcher");
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.target.dispatchable).toBe(false);
    expect(resolved.target.reason).toBe("grant_revoked");
  });

  it("marks an unapproved import not dispatchable", async () => {
    await setUpImport({ activate: false });
    const resolved = resolveImportedA2aTarget("acme-researcher");
    expect(resolved.ok && resolved.target.dispatchable).toBe(false);
    expect(resolved.ok && resolved.target.reason).toBe("grant_pending");
  });

  it("fails an a2a registration with no store mapping rather than running it locally", async () => {
    writeAgentsConfig([{ id: "stranded", runtime: { type: "a2a" } }]);
    expect(resolveImportedA2aTarget("stranded")).toEqual({ ok: false, reason: "unmapped" });
  });

  it("does not claim an ordinary local agent", async () => {
    writeAgentsConfig([{ id: "main" }, { id: "wanda", runtime: { type: "acp" } }]);
    expect(resolveImportedA2aTarget("main")).toEqual({ ok: false, reason: "not_imported" });
    expect(resolveImportedA2aTarget("wanda")).toEqual({ ok: false, reason: "not_imported" });
    expect(resolveImportedA2aTarget("no-such-agent")).toEqual({ ok: false, reason: "not_imported" });
  });

  it("does not create a second registration when an import is retried", async () => {
    const { grant } = await setUpImport();
    const again = await registerA2aImportedAgent({ localAgentId: "acme-researcher-2", grantId: grant.grantId });
    expect(again.localAgentId).toBe("acme-researcher");
  });
});

describe("the instance's own peer row", () => {
  it("creates one row for the instance key and reuses it", async () => {
    const first = await selfPeer();
    const second = await selfPeer();
    expect(second.peerId).toBe(first.peerId);
    expect(second.isSelf).toBe(true);
    const identity = loadA2aInstanceIdentity();
    expect(identity.ok && identity.identity.keyId).toBe(first.keyId);
  });

  it("moves the existing row onto a rotated key rather than adding a second self", async () => {
    const before = await selfPeer();
    const rotated = rotateA2aInstanceIdentity();
    const after = await selfPeer();
    expect(after.peerId).toBe(before.peerId);
    expect(after.keyId).toBe(rotated.keyId);
    expect(after.keyId).not.toBe(before.keyId);
  });

  // THE ONE THAT BITES for F2.
  it("refuses every request rather than minting a key over a damaged file", async () => {
    // A truncated identity file used to read as "no identity", so the instance
    // generated a replacement and silently revoked every peer's approval.
    await setUpExportGrant();
    fs.writeFileSync(resolveA2aIdentityPath(), "{");
    const denied = await callAs(REMOTE);
    expect(denied).toMatchObject({ ok: false, reason: "identity_unavailable", status: 503 });
    expect(denied.ok === false && denied.detail).toMatch(/left untouched/);
    // The file is still exactly what it was, so a person can restore it.
    expect(fs.readFileSync(resolveA2aIdentityPath(), "utf8")).toBe("{");
    expect((await ensureSelfA2aPeer()).ok).toBe(false);
  });
});

/**
 * A host cannot call back about an agent we imported.
 *
 * There was once an arm here that would have let it, for proactive messages
 * from the hosting side. It never went live and was removed: a late reply is
 * fetched by the importer, over its own outbound exchange, after a contentless
 * poke (`conversation/reply-poke.ts`). What is left to pin is that the removal
 * left no door: the genuine host of a live import, naming a conversation that
 * really exists, is answered exactly as a stranger naming an agent nobody
 * published.
 */
describe("a host calling back about an agent we imported", () => {
  const IMPORTED_LOCAL_ID = "acme-researcher";
  const RETURN_URL = `https://host.example/a2a/${IMPORTED_LOCAL_ID}`;

  it("is refused as an unknown publication, even as the genuine host of a live conversation", async () => {
    const self = await selfPeer();
    const host = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
    const publication = await upsertA2aPublishedAgent({
      hostPeerId: host.peerId,
      hostAgentId: HOST_AGENT,
      cardUrl: "https://acme.example/__a2a__/agent/researcher",
    });
    const grant = await createA2aGrant({
      direction: "import",
      granteePeerId: self.peerId,
      publicationId: publication.publicationId,
      state: "active",
      returnOrigin: "https://host.example",
    });
    await registerA2aImportedAgent({ localAgentId: IMPORTED_LOCAL_ID, grantId: grant.grantId });
    writeAgentsConfig([{ id: IMPORTED_LOCAL_ID, runtime: { type: "a2a" } }]);
    await openA2aContext({
      grantId: grant.grantId,
      role: "client",
      peerContextId: "their-context-1",
      localSessionKey: "agent:acme-researcher:main",
      localAgentId: IMPORTED_LOCAL_ID,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });

    const headers = await signA2aRequest({
      method: "POST",
      url: RETURN_URL,
      body: BODY,
      keyId: REMOTE.keyId,
      privateKeyPem: REMOTE.privateKeyPem,
    });
    const result = await authorizeA2aRequest({
      method: "POST",
      url: RETURN_URL,
      headers,
      body: BODY,
      targetAgentId: IMPORTED_LOCAL_ID,
      expectedOrigin: EXPECTED_ORIGIN,
    });

    expect(result).toMatchObject({ ok: false, reason: "unknown_publication", status: 403 });
  });
});

describe("the return address on a grant", () => {
  it("is readable for a live grant and gone with a revoked one", async () => {
    const self = await selfPeer();
    const host = await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: host.peerId, hostAgentId: HOST_AGENT });
    const grant = await createA2aGrant({
      direction: "import",
      granteePeerId: self.peerId,
      publicationId: publication.publicationId,
      state: "active",
      // Deliberately unnormalised: the store owns the one spelling.
      returnOrigin: "HTTPS://Host.Example:443/some/path",
    });
    expect(a2aGrantReturnOrigin(grant.grantId)).toBe("https://host.example");

    await revokeA2aGrant(grant.grantId);
    // A revoked grant authorises nothing, and an address on a dead grant is
    // exactly the stale reach that has to fail closed.
    expect(a2aGrantReturnOrigin(grant.grantId)).toBeNull();
  });

  it("is absent when the requester had no public URL to give", async () => {
    const self = await selfPeer();
    const host = await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: host.peerId, hostAgentId: HOST_AGENT });
    const grant = await createA2aGrant({
      direction: "import",
      granteePeerId: self.peerId,
      publicationId: publication.publicationId,
      state: "active",
    });
    // Legitimate, not a failure: in-task answers come back on the requester's
    // own outbound exchange, so it can hold a conversation and simply cannot be
    // sent a later follow-up.
    expect(a2aGrantReturnOrigin(grant.grantId)).toBeNull();
  });
});
