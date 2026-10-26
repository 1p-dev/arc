/**
 * Two admission classes, two functions, and nothing that crosses between them.
 *
 * This is the single decision the whole design rests on: a paired publication
 * cannot be reached the open way and an open publication cannot be reached the
 * paired way. Everything else in section 08 is an elaboration of it, so it gets
 * its own file and both directions are proved rather than argued.
 *
 * The measurement is deliberately falsifying in each direction. For the paired
 * arm it is not enough to show that an anonymous caller has no signature: the
 * case forces the hardest version, an AUTHENTICATED peer with a valid signature
 * against a publication whose only live grant is the open one, and then the
 * harder version still, a peer row forged straight into the database carrying
 * the reserved literal as its id. For the open arm it is a real token against a
 * publication that has only a paired grant.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { createA2aTestKeys } from "../a2a.test-helpers.js";
import { signA2aRequest } from "../request-auth.js";
import { authorizeA2aRequest } from "../service.js";
import { createA2aGrant, listA2aGrants } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { admitOpenA2aRequest } from "./admission.js";
import { openTheLink, startOpenTestHarness, type OpenTestHarness } from "./open.test-helpers.js";
import { mintA2aOpenServerSecret } from "./server-secret.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "./types.js";

const REMOTE = createA2aTestKeys();
const EXPECTED_ORIGIN = "https://host.example";
const BODY = JSON.stringify({ jsonrpc: "2.0", method: "message/send", params: {} });

let harness: OpenTestHarness;

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "a2a-open-two-classes-" });
});

afterEach(() => {
  harness.dispose();
});

/** A signed request at the paired route, for the agent this harness published. */
async function callPairedRoute(signer: { keyId: string; privateKeyPem: string }) {
  const url = `${EXPECTED_ORIGIN}/__a2a__/agent/${harness.agentId}`;
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body: BODY,
    keyId: signer.keyId,
    privateKeyPem: signer.privateKeyPem,
  });
  return await authorizeA2aRequest({
    method: "POST",
    url,
    headers,
    body: BODY,
    targetAgentId: harness.agentId,
    expectedOrigin: EXPECTED_ORIGIN,
  });
}

describe("a paired authorization can never succeed against an open grant", () => {
  it("refuses an authenticated peer whose publication is open to everyone", async () => {
    await openTheLink(harness);
    // A real peer, a real key, a valid signature, and the publication really is
    // open. The one thing it does not have is a grant of its own.
    await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
    const result = await callPairedRoute(REMOTE);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("no_grant");
    }
  });

  it("refuses even a peer row forged with the reserved literal as its id", async () => {
    await openTheLink(harness);
    // The store mints UUIDs and gives a caller no way to choose one, so this
    // row cannot arise in production. Writing it straight into the database is
    // the only way to ask whether anything downstream would have admitted it,
    // and the answer must be no: the guard in the paired arm is a line of code
    // rather than an accident of two id shapes.
    getPlayerOneDb()
      .prepare(
        `INSERT INTO a2a_peers (peer_id, key_id, public_key, label, is_self, created_at, updated_at)
         VALUES (?, ?, ?, 'forged', 0, 1, 1)`,
      )
      .run(A2A_OPEN_GRANTEE_PEER_ID, REMOTE.keyId, REMOTE.publicKey);

    const result = await callPairedRoute(REMOTE);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("no_grant");
    }
  });

  it("still admits an ordinary peer with an ordinary grant (the control)", async () => {
    // Without this the two cases above would pass against an authorization that
    // refuses everybody, which is the shape a guard-shaped regression takes.
    await openTheLink(harness);
    const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
    await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: harness.publicationId,
      state: "active",
    });
    const result = await callPairedRoute(REMOTE);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.authorized.peer.peerId).toBe(peer.peerId);
      expect(result.authorized.grant.granteePeerId).not.toBe(A2A_OPEN_GRANTEE_PEER_ID);
    }
  });
});

describe("an open admission can never succeed against a paired grant", () => {
  it("refuses a real token against a publication that was never opened", async () => {
    const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
    await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: harness.publicationId,
      state: "active",
    });
    // A well-formed token of exactly the kind the confirmation mints. There is
    // no open row for it to find, and the open path reaches a publication ONLY
    // through its open row, so there is no branch that could serve the paired
    // grant above.
    const minted = mintA2aOpenServerSecret();
    const result = await admitOpenA2aRequest({ token: minted.secret }); // secret-scan-ok: a derived or random test value, not a literal
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("unknown_open_token");
    }
    expect(listA2aGrants({ granteePeerId: A2A_OPEN_GRANTEE_PEER_ID })).toHaveLength(0);
  });

  it("admits only the token of the link it belongs to", async () => {
    const opened = await openTheLink(harness);
    // The control: that token works here.
    expect((await admitOpenA2aRequest({ token: opened.token })).ok).toBe(true);
    // And a token from another minting does not, in the same environment, which
    // is what tells a real lookup apart from one that admits anything of the
    // right shape.
    const stranger = mintA2aOpenServerSecret().secret;
    expect(stranger).not.toBe(opened.token);
    expect((await admitOpenA2aRequest({ token: stranger })).ok).toBe(false);
  });
});
