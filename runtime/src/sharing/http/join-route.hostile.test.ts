import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { A2aTestKeys } from "../../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { setShareTransportForTests } from "../client.js";
import { deriveShareToken, mintShareLinkDigest } from "../link.js";
import { rotateOwnedShareLink } from "../membership.js";
import { ownerShareRow } from "../sharing.test-helpers.js";
import { answerShareRequestInTransaction } from "../store-requests.js";
import { getShareByLocalId, insertShare } from "../store.js";
import { runShareTransaction } from "../store.js";
import { startShareRouteHarness, type ShareRouteHarness } from "./share-route.test-helpers.js";

vi.mock("../../channels/operator/registry.js", () => ({
  askOperator: vi.fn(async () => ({
    requestId: "bell",
    token: "t",
    notifiedChannels: [],
    failedChannels: [],
    deduplicated: false,
  })),
  cancelOperatorRequestByDedupeKey: vi.fn(async () => ({ ok: true })),
}));

let harness: ShareRouteHarness;
let outbound: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  harness = await startShareRouteHarness();
  outbound = vi.fn(async () => new Response("{}", { status: 500 }));
  setShareTransportForTests(outbound as unknown as Parameters<typeof setShareTransportForTests>[0]);
});

afterEach(async () => {
  setShareTransportForTests(undefined);
  await harness.dispose();
});

async function ownedShare(): Promise<{ shareId: string; token: string }> {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    throw new Error("no identity");
  }
  const row = ownerShareRow({ ownerKeyId: identity.identity.keyId, ownerPublicKey: identity.identity.publicKey });
  await insertShare({ ...row, linkDigest: mintShareLinkDigest(row.shareId, 0) });
  return { shareId: row.shareId, token: deriveShareToken(row.shareId, 0) ?? "" }; // secret-scan-ok: derived in the test, not a literal
}

function askBody(keys: A2aTestKeys, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    publicKey: keys.publicKey,
    address: "https://joiner.example",
    profile: { displayName: "Jake", installation: "Horizon" },
    agent: { name: "Mai" },
    ...overrides,
  });
}

async function ask(token: string, keys: A2aTestKeys, overrides: Record<string, unknown> = {}) {
  return await harness.post({ path: `/__a2a__/join/${token}/ask`, body: askBody(keys, overrides), signer: keys });
}

function requestRows(): number {
  return Number((getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM share_requests").get() as { n: number }).n);
}

describe("the link GET is one neutral answer", () => {
  it("answers a known, rotated, unknown and malformed token with identical status, headers and bytes, none faster than the floor", async () => {
    const { shareId, token } = await ownedShare();
    const share = getShareByLocalId(shareId);
    const rotatedToken = token;
    if (share) {
      await rotateOwnedShareLink(share, "operator", Date.now());
    }
    const replies = await Promise.all(
      [rotatedToken, deriveShareToken(shareId, 1) ?? "", "A".repeat(43), "not a token!", "x"].map((t) =>
        harness.get(`/__a2a__/join/${encodeURIComponent(t)}`),
      ),
    );
    const first = replies[0];
    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(reply.body).toBe(first?.body);
      expect(reply.headers["content-type"]).toBe(first?.headers["content-type"]);
      expect(reply.headers["cache-control"]).toBe("no-store");
      expect(reply.ms).toBeGreaterThanOrEqual(14);
    }
    expect(JSON.parse(first?.body ?? "{}")).toMatchObject({ v: 1, kind: "player-one-share" });
  });
});

describe("the ask is no existence oracle", () => {
  it("answers an unknown token waiting with a stable decoy and writes nothing", async () => {
    const keys = harness.newKeys();
    const one = await ask("B".repeat(43), keys);
    const two = await ask("B".repeat(43), keys);
    expect(one.status).toBe(200);
    expect(JSON.parse(one.body)).toMatchObject({ v: 1, state: "waiting" });
    expect(JSON.parse(one.body).requestId).toBe(JSON.parse(two.body).requestId);
    expect(requestRows()).toBe(0);
  });

  it("answers a real ask with the same shape, and the same key asking again gets the same request", async () => {
    const { token } = await ownedShare();
    const keys = harness.newKeys();
    const one = JSON.parse((await ask(token, keys)).body);
    const two = JSON.parse((await ask(token, keys)).body);
    expect(Object.keys(one).toSorted()).toEqual(["owner", "requestId", "shareId", "state", "v"]);
    expect(two.requestId).toBe(one.requestId);
    expect(requestRows()).toBe(1);
  });

  it("makes no outbound call for an ask (finding 14)", async () => {
    const { token } = await ownedShare();
    await ask(token, harness.newKeys());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(outbound).not.toHaveBeenCalled();
  });
});

describe("a refusal sticks and a rotation clears the queue", () => {
  it("gives a refused key its refused request again, with no row; after rotation the first fresh ask gets a real row", async () => {
    const { shareId, token } = await ownedShare();
    const keys = harness.newKeys();
    const first = JSON.parse((await ask(token, keys)).body);
    await runShareTransaction((db) =>
      answerShareRequestInTransaction(db, first.requestId, { state: "refused", now: Date.now() }),
    );
    const again = JSON.parse((await ask(token, keys)).body);
    expect(again.requestId).toBe(first.requestId);
    expect(requestRows()).toBe(1);

    const pendingKeys = harness.newKeys();
    await ask(token, pendingKeys);
    const share = getShareByLocalId(shareId);
    if (!share) {
      throw new Error("share gone");
    }
    await rotateOwnedShareLink(share, "operator", Date.now());
    const states = getPlayerOneDb().prepare("SELECT state FROM share_requests ORDER BY created_at").all() as Array<{
      state: string;
    }>;
    expect(states.map((row) => row.state)).toEqual(["refused", "expired"]);
    const fresh = JSON.parse((await ask(deriveShareToken(shareId, 1) ?? "", keys)).body);
    expect(fresh.requestId).not.toBe(first.requestId);
    expect(requestRows()).toBe(3);
  });
});

describe("the ask is bounded before it is read", () => {
  it("refuses a body of 8 KiB plus one byte with 413", async () => {
    const { token } = await ownedShare();
    const keys = harness.newKeys();
    const reply = await ask(token, keys, { padding: "x".repeat(8 * 1024) });
    expect(reply.status).toBe(413);
  });

  it("decoys the sixth pending ask from one client address", async () => {
    const { token } = await ownedShare();
    for (let index = 0; index < 5; index += 1) {
      await ask(token, harness.newKeys());
    }
    const sixth = await ask(token, harness.newKeys());
    expect(JSON.parse(sixth.body)).toMatchObject({ state: "waiting" });
    expect(requestRows()).toBe(5);
  });

  it("answers 429 from the eleventh ask by one key in a minute", async () => {
    const keys = harness.newKeys();
    const statuses: number[] = [];
    for (let index = 0; index < 11; index += 1) {
      statuses.push((await ask("C".repeat(43), keys)).status);
    }
    expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

describe("the ask proves its key", () => {
  it("refuses an unsigned ask, one signed by another key, a replayed nonce, a long nonce and our own key", async () => {
    const { token } = await ownedShare();
    const keys = harness.newKeys();
    const other = harness.newKeys();
    const path = `/__a2a__/join/${token}/ask`;
    expect((await harness.post({ path, body: askBody(keys), signer: null })).status).toBe(401);
    expect((await harness.post({ path, body: askBody(keys), signer: other })).status).toBe(401);
    const nonce = "n".repeat(20);
    expect((await harness.post({ path, body: askBody(keys), signer: keys, nonce })).status).toBe(200);
    expect((await harness.post({ path, body: askBody(keys), signer: keys, nonce })).status).toBe(401);
    expect((await harness.post({ path, body: askBody(keys), signer: keys, nonce: "m".repeat(129) })).status).toBe(401);
    const self = loadA2aInstanceIdentity();
    if (!self.ok) {
      throw new Error("no identity");
    }
    const selfKeys = {
      keyId: self.identity.keyId,
      publicKey: self.identity.publicKey,
      privateKeyPem: self.identity.privateKeyPem,
    };
    const own = await harness.post({ path, body: askBody(selfKeys), signer: selfKeys });
    expect(own.status).toBe(403);
    expect(JSON.parse(own.body)).toEqual({ error: "self_peer" });
  });

  it("refuses an http:// address outside the test mode", async () => {
    const { token } = await ownedShare();
    const reply = await ask(token, harness.newKeys(), { address: "http://joiner.example" });
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body)).toEqual({ error: "bad_address" });
  });

  it("refuses an address on this instance's own host, any port, with no row and whatever the token (Fable review, LAN-2)", async () => {
    const { token } = await ownedShare();
    // The harness listens on 127.0.0.1 and names itself so.
    for (const askToken of [token, "D".repeat(43)]) {
      const reply = await ask(askToken, harness.newKeys(), { address: "https://127.0.0.1:5001" });
      expect(reply.status).toBe(400);
      expect(JSON.parse(reply.body)).toEqual({ error: "bad_address" });
    }
    expect(requestRows()).toBe(0);
  });
});

describe("odd paths do not route", () => {
  it.each([
    ["/__a2a__/join/%2e%2e/ask", "POST", 404],
    [`/__a2a__/join/${"D".repeat(43)}/ask/x`, "POST", 404],
    [`/__a2a__/join/${"D".repeat(43)}//ask`, "POST", 404],
    [`/__a2a__/join/${"D".repeat(43)}/ask`, "GET", 405],
    [`/__a2a__/join/${"D".repeat(43)}`, "POST", 405],
  ])("%s by %s answers %s", async (path, method, status) => {
    const keys = harness.newKeys();
    const reply =
      method === "GET" ? await harness.get(path) : await harness.post({ path, body: askBody(keys), signer: keys });
    expect(reply.status).toBe(status);
  });
});
