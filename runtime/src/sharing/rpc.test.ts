import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { GATEWAY_CLIENT_MODES } from "../gateway/protocol/client-info.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { mintShareLinkDigest } from "./link.js";
import { createSharesHandlers } from "./rpc.js";
import { ownerShareRow } from "./sharing.test-helpers.js";
import { insertShare } from "./store.js";
import { SHARES_RPC_METHODS } from "./types.js";

let env: A2aTestEnvironment;
const handlers = createSharesHandlers();

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-rpc-");
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://owner.example";
});

afterEach(() => {
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  env.dispose();
});

type Call = { ok: boolean; result?: Record<string, unknown>; error?: { code?: string } };

async function call(
  method: string,
  params: Record<string, unknown>,
  mode?: string,
  scopes: string[] = ["operator.admin", "operator.write"],
): Promise<Call> {
  const respond = vi.fn();
  await handlers[method]?.({
    params,
    respond,
    client: { connect: { role: "operator", scopes, ...(mode ? { client: { mode } } : {}) } },
  } as never);
  const [ok, result, error] = respond.mock.calls[0] ?? [];
  return { ok: ok === true, result, error };
}

const NOT_A_PERSON: Array<[string, string | undefined]> = [
  ["the CLI", GATEWAY_CLIENT_MODES.CLI],
  ["a backend", GATEWAY_CLIENT_MODES.BACKEND],
  ["no mode at all", undefined],
];

function shareRows(): number {
  return Number((getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM shares").get() as { n: number }).n);
}

describe("widening by RPC needs a person's connection (finding 6)", () => {
  it.each(NOT_A_PERSON)(
    "refuses shares.create, shares.join, shares.requests.answer and shares.wake from %s and writes nothing",
    async (_label, mode) => {
      const before = shareRows();
      for (const [method, params] of [
        [SHARES_RPC_METHODS.create, { sessionKey: "agent:general:dashboard:x", documents: [{ tabId: "t1" }] }],
        [SHARES_RPC_METHODS.join, { link: "https://owner.example/__a2a__/join/AAAAAAAAAAAAAAAAAAAA" }],
        [SHARES_RPC_METHODS.requestsAnswer, { requestId: "r", answer: "approve" }],
        [SHARES_RPC_METHODS.wake, { sessionKey: "agent:general:dashboard:x" }],
      ] as const) {
        expect((await call(method, params, mode)).result, method).toMatchObject({
          ok: false,
          code: "human_confirmation_required",
        });
      }
      expect(shareRows()).toBe(before);
    },
  );

  it.each(NOT_A_PERSON)(
    "refuses a widening shares.update and shares.roster.always on from %s",
    async (_label, mode) => {
      const row = ownerShareRow({ expiresAt: Date.now() + 60_000 });
      await insertShare(row);
      expect(
        (await call(SHARES_RPC_METHODS.update, { shareId: row.shareId, expiresInDays: null }, mode)).result,
      ).toMatchObject({
        ok: false,
        code: "human_confirmation_required",
      });
      expect(
        (
          await call(
            SHARES_RPC_METHODS.rosterAlways,
            { sessionKey: "agent:general:dashboard:x", shareId: row.shareId, senderKey: "*", on: true },
            mode,
          )
        ).result,
      ).toMatchObject({ ok: false, code: "human_confirmation_required" });
    },
  );

  it("lets a person's page through the gate", async () => {
    const reply = await call(SHARES_RPC_METHODS.join, { link: "not a link" }, GATEWAY_CLIENT_MODES.UI);
    expect(reply.result).toMatchObject({ ok: false, code: "link_unreadable" });
  });

  it("refuses a write-only device declaring ui mode on human-only share methods", async () => {
    const before = shareRows();
    for (const [method, params] of [
      [SHARES_RPC_METHODS.create, { sessionKey: "agent:general:dashboard:x", documents: [{ tabId: "t1" }] }],
      [SHARES_RPC_METHODS.join, { link: "https://owner.example/__a2a__/join/AAAAAAAAAAAAAAAAAAAA" }],
      [SHARES_RPC_METHODS.requestsAnswer, { requestId: "r", answer: "approve" }],
      [SHARES_RPC_METHODS.wake, { sessionKey: "agent:general:dashboard:x" }],
    ] as const) {
      expect(
        (await call(method, params, GATEWAY_CLIENT_MODES.UI, ["operator.read", "operator.write"])).result,
        method,
      ).toMatchObject({
        ok: false,
        code: "human_confirmation_required",
      });
    }
    const row = ownerShareRow({ expiresAt: Date.now() + 60_000 });
    await insertShare(row);
    for (const [method, params] of [
      [SHARES_RPC_METHODS.rotate, { shareId: row.shareId }],
      [SHARES_RPC_METHODS.update, { sessionKey: "agent:general:dashboard:x", dailyWakeLimit: null }],
      [SHARES_RPC_METHODS.end, { shareId: row.shareId }],
    ] as const) {
      const res = await call(method, params, GATEWAY_CLIENT_MODES.UI, ["operator.read", "operator.write"]);
      expect(res.result, method).toMatchObject({ ok: false, code: "human_confirmation_required" });
      expect(res.result?.link).toBeUndefined();
    }
    expect(shareRows()).toBe(before + 1);
  });
});

describe("refusals are answers and bad params are error frames", () => {
  it("answers an unknown share share_not_found and a malformed param INVALID_REQUEST", async () => {
    expect((await call(SHARES_RPC_METHODS.get, { shareId: "nope" })).result).toMatchObject({
      ok: false,
      code: "share_not_found",
    });
    const bad = await call(SHARES_RPC_METHODS.get, { shareId: 7 });
    expect(bad.ok).toBe(false);
    expect(bad.error?.code).toBe("INVALID_REQUEST");
  });
});

describe("a link reaches only a person", () => {
  async function ownedWithLink() {
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("no identity");
    }
    const row = ownerShareRow({ ownerKeyId: identity.identity.keyId, ownerPublicKey: identity.identity.publicKey });
    await insertShare({ ...row, linkDigest: mintShareLinkDigest(row.shareId, 0) });
    return row;
  }

  it("gives no link from shares.get to a non-person or non-admin connection, and one to an owner person", async () => {
    const row = await ownedWithLink();
    const cli = await call(SHARES_RPC_METHODS.get, { shareId: row.shareId }, GATEWAY_CLIENT_MODES.CLI);
    expect(cli.result?.link).toBeUndefined();
    const readOnlyUi = await call(SHARES_RPC_METHODS.get, { shareId: row.shareId }, GATEWAY_CLIENT_MODES.UI, [
      "operator.read",
    ]);
    expect(readOnlyUi.result?.link).toBeUndefined();
    const ui = await call(SHARES_RPC_METHODS.get, { shareId: row.shareId }, GATEWAY_CLIENT_MODES.UI);
    expect(String(ui.result?.link)).toMatch(/^https:\/\/owner\.example\/__a2a__\/join\/[A-Za-z0-9_-]{43}$/);
  });

  it("carries no link in a list", async () => {
    await ownedWithLink();
    const listed = await call(SHARES_RPC_METHODS.list, {}, GATEWAY_CLIENT_MODES.UI);
    expect(JSON.stringify(listed.result)).not.toContain("/__a2a__/join/");
  });
});
