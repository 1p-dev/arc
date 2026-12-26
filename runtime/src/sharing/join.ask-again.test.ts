import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { setShareTransportForTests } from "./client.js";
import { askToJoinShare } from "./join.js";
import { setShareNoticeDepsForTests } from "./notices.js";
import { shareUuid } from "./sharing.test-helpers.js";
import { runShareTransaction, updateShareInTransaction } from "./store.js";

/**
 * An ask repeated from the chat while the first still waits says so (the
 * sharing log, 2026-10-27): the first ask's notice is keyed on the owner's
 * request id, which the owner answers again, so the repeat wrote nothing.
 */

vi.mock("./agent.js", () => ({
  resolveShareAgent: vi.fn((agentId: string | null) =>
    agentId ? { ok: true, agentId, workspaceId: "ws-agent" } : { ok: false, code: "agent_not_eligible", message: "no" },
  ),
}));

const LINK = `https://owner.example/__a2a__/join/${"T".repeat(43)}`;
const CHAT = "agent:general:dashboard:asked-from";

let env: A2aTestEnvironment;
let notices: Array<{ event: unknown; reason: unknown }>;
let keys: string[];

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-ask-again-");
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://me.example";
  const owner = createA2aTestKeys();
  // The owner answers a repeat with the request it already holds.
  const answer = {
    v: 1,
    state: "waiting",
    requestId: shareUuid(),
    shareId: shareUuid(),
    owner: { keyId: owner.keyId, publicKey: owner.publicKey },
  };
  setShareTransportForTests(async () => new Response(JSON.stringify(answer), { status: 200 }));
  notices = [];
  keys = [];
  setShareNoticeDepsForTests({
    resolveSessionId: (sessionKey) => ({ sessionId: "asking-session", canonicalKey: sessionKey }),
    steer: (_sessionId, input) => {
      if (input.type === "share-notice") {
        notices.push({ event: input.data?.event, reason: input.data?.reason });
        keys.push(input.idempotencyKey ?? "");
      }
      return true;
    },
  });
});

afterEach(() => {
  setShareTransportForTests(undefined);
  setShareNoticeDepsForTests(null);
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  env.dispose();
});

async function ask(now: number) {
  return await askToJoinShare({
    link: LINK,
    agentId: "general",
    askedFromSessionKey: CHAT,
    claimedSender: null,
    profile: { displayName: "Jake", installation: "Horizon" },
    now,
  });
}

describe("asking again while the first ask waits", () => {
  it("answers alreadyAsked and tells the chat it is still waiting for the owner", async () => {
    const first = await ask(10);
    expect(first).toMatchObject({ ok: true, share: { state: "asked" } });
    expect(first).not.toHaveProperty("alreadyAsked");

    const again = await ask(20);
    expect(again).toMatchObject({ ok: true, alreadyAsked: true, share: { state: "asked" } });
    expect(notices).toEqual([
      { event: "asked", reason: 'waiting for "owner.example"' },
      { event: "asked", reason: 'already asked; still waiting for "owner.example"' },
    ]);
  });
});

describe("asking again after leaving, when the owner answers with the same request id", () => {
  it("gives the new ask's line a key of its own", async () => {
    const first = await ask(10);
    if (!first.ok) {
      throw new Error(first.message);
    }
    await runShareTransaction((database) =>
      updateShareInTransaction(database, first.share.localId, { state: "left", endedAt: 15 }, 15),
    );

    const again = await ask(20);
    expect(again).toMatchObject({ ok: true, share: { state: "asked", requestId: first.share.requestId } });
    expect(again).not.toHaveProperty("alreadyAsked");
    expect(notices).toEqual([
      { event: "asked", reason: 'waiting for "owner.example"' },
      { event: "asked", reason: 'waiting for "owner.example"' },
    ]);
    expect(new Set(keys).size).toBe(2);
  });
});
