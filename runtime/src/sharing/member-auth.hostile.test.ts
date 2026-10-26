import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createA2aTestEnvironment,
  createA2aTestKeys,
  type A2aTestEnvironment,
  type A2aTestKeys,
} from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { signA2aRequest } from "../a2a/request-auth.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { setShareFilesHooks, resetShareFilesHooksForTests } from "./files-hooks.js";
import { authorizeShareMemberRequest, verifyShareMemberSignature } from "./member-auth.js";
import { memberShareRow, ownerShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { insertShare, updateShare } from "./store.js";
import type { ShareMemberVerb } from "./types.js";

const ORIGIN = "https://me.example";
let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-member-auth-");
});

afterEach(() => {
  resetShareFilesHooksForTests();
  env.dispose();
});

async function signed(params: {
  shareId: string;
  verb: ShareMemberVerb;
  keys: A2aTestKeys;
  keyId?: string;
  body?: string;
}) {
  const url = `${ORIGIN}/__a2a__/shares/${params.shareId}/${params.verb}`;
  const body = params.body ?? JSON.stringify({ v: 1 });
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body,
    keyId: params.keyId ?? params.keys.keyId,
    privateKeyPem: params.keys.privateKeyPem,
  });
  return { shareId: params.shareId, verb: params.verb, method: "POST", url, headers, body, expectedOrigin: ORIGIN };
}

describe("only the roster is let in", () => {
  it("admits a roster member and names it", async () => {
    const jake = createA2aTestKeys();
    const row = ownerShareRow();
    await insertShare(row, [rosterRow({ keyId: jake.keyId, publicKey: jake.publicKey })]);
    const result = await authorizeShareMemberRequest(
      await signed({ shareId: row.shareId, verb: "message", keys: jake }),
    );
    expect(result).toMatchObject({ ok: true, sender: { keyId: jake.keyId } });
  });

  it("answers a stranger, an unknown share and a removed member with the same not_on_roster", async () => {
    const jake = createA2aTestKeys();
    const stranger = createA2aTestKeys();
    const row = ownerShareRow();
    await insertShare(row, [rosterRow({ keyId: jake.keyId, publicKey: jake.publicKey })]);
    const onShare = await authorizeShareMemberRequest(
      await signed({ shareId: row.shareId, verb: "message", keys: stranger }),
    );
    const elsewhere = await authorizeShareMemberRequest(
      await signed({ shareId: shareUuid(), verb: "message", keys: jake }),
    );
    getPlayerOneDb().prepare("DELETE FROM share_roster WHERE key_id = ?").run(jake.keyId);
    const removed = await authorizeShareMemberRequest(
      await signed({ shareId: row.shareId, verb: "message", keys: jake }),
    );
    for (const answer of [onShare, elsewhere, removed]) {
      expect(answer).toEqual({ ok: false, reason: "not_on_roster", status: 401 });
    }
  });

  it("answers a member after this side left with not_on_roster", async () => {
    const owner = createA2aTestKeys();
    const row = memberShareRow({ ownerKeyId: owner.keyId, ownerPublicKey: owner.publicKey, state: "active" });
    await insertShare(row, [rosterRow({ keyId: owner.keyId, publicKey: owner.publicKey, isOwner: true })]);
    await updateShare(row.localId, { state: "left" }, 2);
    expect(
      await authorizeShareMemberRequest(await signed({ shareId: row.shareId, verb: "roster", keys: owner })),
    ).toEqual({
      ok: false,
      reason: "not_on_roster",
      status: 401,
    });
  });
});

describe("a key is its id", () => {
  it("refuses a request signed by key B carrying keyid A as key_mismatch, and never consults Always", async () => {
    const jake = createA2aTestKeys();
    const mallory = createA2aTestKeys();
    const row = ownerShareRow();
    // A roster row that pairs Jake's key id with Mallory's key: what a re-keying roster would leave.
    await insertShare(row, [rosterRow({ keyId: jake.keyId, publicKey: mallory.publicKey })]);
    let consulted = false;
    setShareFilesHooks({
      readShareChatWakeState: () => {
        consulted = true;
        return null;
      },
    });
    const result = await authorizeShareMemberRequest(
      await signed({ shareId: row.shareId, verb: "message", keys: mallory, keyId: jake.keyId }),
    );
    expect(result).toEqual({ ok: false, reason: "key_mismatch", status: 401 });
    expect(consulted).toBe(false);
  });
});

describe("a share id alone names nothing", () => {
  it("refuses a member of share S under owner B on our row of S under owner A", async () => {
    const wire = shareUuid();
    const ownerA = createA2aTestKeys();
    const ownerB = createA2aTestKeys();
    const sam = createA2aTestKeys();
    await insertShare(
      memberShareRow({ shareId: wire, ownerKeyId: ownerA.keyId, ownerPublicKey: ownerA.publicKey, state: "active" }),
      [rosterRow({ keyId: ownerA.keyId, publicKey: ownerA.publicKey, isOwner: true })],
    );
    void ownerB;
    expect(
      await authorizeShareMemberRequest(await signed({ shareId: wire, verb: "message", keys: sam })),
    ).toMatchObject({
      ok: false,
      reason: "not_on_roster",
    });
  });
});

describe("state is checked only after identity", () => {
  it("answers a member's key on an ended share share_ended and on an expired one share_expired", async () => {
    const jake = createA2aTestKeys();
    const ended = ownerShareRow({ state: "ended" });
    const expired = ownerShareRow({ expiresAt: 5 });
    await insertShare(ended, [rosterRow({ keyId: jake.keyId, publicKey: jake.publicKey })]);
    await insertShare(expired, [rosterRow({ keyId: jake.keyId, publicKey: jake.publicKey })]);
    expect(
      await authorizeShareMemberRequest(await signed({ shareId: ended.shareId, verb: "message", keys: jake })),
    ).toMatchObject({
      ok: false,
      reason: "share_ended",
    });
    expect(
      await authorizeShareMemberRequest(await signed({ shareId: expired.shareId, verb: "message", keys: jake })),
    ).toMatchObject({ ok: false, reason: "share_expired" });
  });

  it("refuses our own key as self_peer", async () => {
    const self = loadA2aInstanceIdentity();
    if (!self.ok) {
      throw new Error("no identity");
    }
    const row = ownerShareRow();
    await insertShare(row, [rosterRow({ keyId: self.identity.keyId, publicKey: self.identity.publicKey })]);
    const keys = {
      keyId: self.identity.keyId,
      publicKey: self.identity.publicKey,
      privateKeyPem: self.identity.privateKeyPem,
    };
    expect(
      await authorizeShareMemberRequest(await signed({ shareId: row.shareId, verb: "message", keys })),
    ).toMatchObject({
      ok: false,
      reason: "self_peer",
    });
  });

  it("refuses a leave to a member that is not the owner", async () => {
    const owner = createA2aTestKeys();
    const jake = createA2aTestKeys();
    const row = memberShareRow({ ownerKeyId: owner.keyId, ownerPublicKey: owner.publicKey, state: "active" });
    await insertShare(row, [rosterRow({ keyId: jake.keyId, publicKey: jake.publicKey })]);
    expect(
      await authorizeShareMemberRequest(await signed({ shareId: row.shareId, verb: "leave", keys: jake })),
    ).toMatchObject({
      ok: false,
      reason: "not_owner",
    });
  });
});

describe("a signature binds its path", () => {
  it("refuses a signed message replayed to another share id or verb, and another origin", async () => {
    const jake = createA2aTestKeys();
    const row = ownerShareRow();
    const other = ownerShareRow();
    await insertShare(row, [rosterRow({ keyId: jake.keyId, publicKey: jake.publicKey })]);
    await insertShare(other, [rosterRow({ keyId: jake.keyId, publicKey: jake.publicKey })]);
    const request = await signed({ shareId: row.shareId, verb: "message", keys: jake });
    const toOtherShare = { ...request, shareId: other.shareId, url: request.url.replace(row.shareId, other.shareId) };
    expect(await authorizeShareMemberRequest(toOtherShare)).toMatchObject({ ok: false, reason: "bad_signature" });
    const toOtherVerb = { ...request, verb: "fetch" as const, url: request.url.replace("/message", "/fetch") };
    expect(await authorizeShareMemberRequest(toOtherVerb)).toMatchObject({ ok: false, reason: "bad_signature" });
    expect(
      await authorizeShareMemberRequest({ ...request, expectedOrigin: "https://elsewhere.example" }),
    ).toMatchObject({
      ok: false,
      reason: "wrong_origin",
    });
  });
});

describe("the transfer port's verifier", () => {
  it("passes a transfer GET signed by the owner and refuses one by a stranger", async () => {
    const owner = createA2aTestKeys();
    const stranger = createA2aTestKeys();
    const row = memberShareRow({ ownerKeyId: owner.keyId, ownerPublicKey: owner.publicKey, state: "active" });
    await insertShare(row, [rosterRow({ keyId: owner.keyId, publicKey: owner.publicKey, isOwner: true })]);
    const get = async (keys: A2aTestKeys) => {
      const url = `${ORIGIN}/__a2a__/transfer/set-1/manifest`;
      const headers = await signA2aRequest({
        method: "GET",
        url,
        body: "",
        keyId: keys.keyId,
        privateKeyPem: keys.privateKeyPem,
      });
      return verifyShareMemberSignature({
        shareId: row.shareId,
        method: "GET",
        url,
        headers,
        body: "",
        expectedOrigin: ORIGIN,
      });
    };
    expect(await get(owner)).toMatchObject({ ok: true, sender: { isOwner: true } });
    expect(await get(stranger)).toMatchObject({ ok: false, reason: "not_on_roster" });
  });
});
