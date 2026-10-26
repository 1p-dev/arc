import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createA2aTestEnvironment,
  createA2aTestKeys,
  type A2aTestEnvironment,
  type A2aTestKeys,
} from "../a2a/a2a.test-helpers.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { setShareTransportForTests } from "./client.js";
import { askToJoinShare } from "./join.js";
import { memberShareRow, ownerShareRow, shareUuid } from "./sharing.test-helpers.js";
import { getShareByLocalId, insertShare } from "./store.js";

vi.mock("./agent.js", () => ({
  resolveShareAgent: vi.fn((agentId: string | null) =>
    agentId ? { ok: true, agentId, workspaceId: "ws-agent" } : { ok: false, code: "agent_not_eligible", message: "no" },
  ),
}));

let env: A2aTestEnvironment;
let owner: A2aTestKeys;
let answer: Record<string, unknown>;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-join-");
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://me.example";
  owner = createA2aTestKeys();
  answer = {
    v: 1,
    state: "waiting",
    requestId: shareUuid(),
    shareId: shareUuid(),
    owner: { keyId: owner.keyId, publicKey: owner.publicKey },
  };
  setShareTransportForTests(async () => new Response(JSON.stringify(answer), { status: 200 }));
});

afterEach(() => {
  setShareTransportForTests(undefined);
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  env.dispose();
});

const LINK = `https://owner.example/__a2a__/join/${"T".repeat(43)}`;

async function join(link = LINK) {
  return await askToJoinShare({
    link,
    agentId: "general",
    askedFromSessionKey: "agent:general:dashboard:asked-from",
    claimedSender: null,
    profile: { displayName: "Jake", installation: "Horizon" },
    now: 10,
  });
}

function shareRows() {
  return getPlayerOneDb().prepare("SELECT * FROM shares ORDER BY local_id").all();
}

describe("a share id alone names nothing (finding 1)", () => {
  it("refuses an answer naming a share id held under another owner key, and the held row is byte-identical", async () => {
    const held = memberShareRow({ shareId: answer.shareId as string, ownerKeyId: "other-owner", state: "active" });
    await insertShare(held);
    const before = shareRows();
    expect(await join()).toMatchObject({ ok: false, code: "share_conflict" });
    expect(shareRows()).toEqual(before);
  });

  it("refuses an answer naming a share id this instance owns", async () => {
    await insertShare(ownerShareRow({ shareId: answer.shareId as string }));
    const before = shareRows();
    expect(await join()).toMatchObject({ ok: false, code: "share_conflict" });
    expect(shareRows()).toEqual(before);
  });

  it("treats the same owner key and id as the same share: a left row asks again, keeping its local id", async () => {
    const held = memberShareRow({
      shareId: answer.shareId as string,
      ownerKeyId: owner.keyId,
      ownerPublicKey: owner.publicKey,
      state: "left",
    });
    await insertShare(held);
    const result = await join();
    expect(result).toMatchObject({ ok: true });
    expect(getShareByLocalId(held.localId)).toMatchObject({ state: "asked", requestId: answer.requestId });
    expect(shareRows()).toHaveLength(1);
  });
});

describe("a key is its id (finding 2)", () => {
  it("refuses an answer whose owner key id is not its key's digest", async () => {
    answer = { ...answer, owner: { keyId: owner.keyId, publicKey: createA2aTestKeys().publicKey } };
    expect(await join()).toMatchObject({ ok: false, code: "bad_answer" });
    expect(shareRows()).toHaveLength(0);
  });
});

describe("the link and the address", () => {
  it("refuses an http:// link outside the test mode and its own origin", async () => {
    expect(await join(LINK.replace("https:", "http:"))).toMatchObject({ ok: false, code: "link_unreadable" });
    expect(await join(LINK.replace("owner.example", "me.example"))).toMatchObject({ ok: false, code: "own_share" });
  });

  it("refuses without a public address of its own", async () => {
    delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
    expect(await join()).toMatchObject({ ok: false, code: "no_public_address" });
  });

  it("records an asked row and nothing else on a good answer", async () => {
    const result = await join();
    expect(result).toMatchObject({ ok: true, share: { state: "asked", role: "member", ownerKeyId: owner.keyId } });
  });
});
