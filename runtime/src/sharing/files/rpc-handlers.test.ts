/**
 * The five methods this lane answers, driven through core's real `shares.*`
 * handlers with this lane's real hooks installed (`installShareFiles`), over a
 * real 1p.db (finding 6, A13, A14, A23, Q16).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_MODES } from "../../gateway/protocol/client-info.js";
import { ErrorCodes } from "../../gateway/protocol/index.js";
import { createSharesHandlers } from "../rpc.js";
import { findShareDocumentByName } from "../store-documents.js";
import { getShareRosterMember } from "../store-roster.js";
import { SHARES_RPC_METHODS } from "../types.js";
import { settleInboundShareSet } from "./arrival-settle.js";
import { receiveShareSend } from "./arrival.js";
import { readShareChatBudget } from "./budget-store.js";
import { setShareFilesConsumer, shareFilesConsumer } from "./consumer-instance.js";
import { installShareFiles, uninstallShareFiles } from "./install.js";
import {
  MEMBER_ID,
  MEMBER_KEY,
  landAcceptedSet,
  memberAnnouncement,
  setupShareFilesWorld,
  sha256,
  type ShareFilesWorld,
} from "./share-files.test-helpers.js";
import { readShareAlways } from "./wake-cards.js";

let world: ShareFilesWorld;
const handlers = createSharesHandlers();

afterEach(() => {
  uninstallShareFiles();
  world?.dispose();
});

async function setup() {
  world = await setupShareFilesWorld();
  const fake = shareFilesConsumer();
  installShareFiles();
  // The world's recording component stands in for the transfer component the gateway would build.
  setShareFilesConsumer(fake);
}

async function call(
  method: string,
  params: Record<string, unknown>,
  mode?: string,
  scopes: string[] = ["operator.admin", "operator.write"],
) {
  const respond = vi.fn();
  await handlers[method]?.({
    params,
    respond,
    client: { connect: { role: "operator", scopes, ...(mode ? { client: { mode } } : {}) } },
  } as never);
  const [ok, result, error] = respond.mock.calls[0] ?? [];
  return { ok: ok === true, result: result as Record<string, unknown>, error: error as { code?: string } | undefined };
}

const PERSON = GATEWAY_CLIENT_MODES.WEBCHAT;
const NOT_A_PERSON: Array<[string, string | undefined]> = [
  ["the CLI", GATEWAY_CLIENT_MODES.CLI],
  ["a backend", GATEWAY_CLIENT_MODES.BACKEND],
  ["no mode at all", undefined],
];

describe("this lane's shares.* methods", () => {
  it.each(NOT_A_PERSON)(
    "shares.wake, shares.roster.always on and a raised daily wake limit refuse %s with human_confirmation_required and write nothing",
    async (_label, mode) => {
      await setup();
      const shareId = world.share().shareId;
      for (const [method, params] of [
        [SHARES_RPC_METHODS.wake, { sessionKey: world.sessionKey }],
        [SHARES_RPC_METHODS.rosterAlways, { sessionKey: world.sessionKey, shareId, senderKey: MEMBER_KEY, on: true }],
        [SHARES_RPC_METHODS.update, { sessionKey: world.sessionKey, dailyWakeLimit: 500 }],
      ] as const) {
        expect((await call(method, params, mode)).result, method).toMatchObject({
          ok: false,
          code: "human_confirmation_required",
        });
      }
      expect(readShareAlways(world.sessionKey, world.share().localId, MEMBER_KEY)).toBe(false);
      expect(readShareChatBudget(world.sessionKey).dayLimit).toBe(100);
      expect(world.effects.turns).toEqual([]);
    },
  );

  it.each(NOT_A_PERSON)(
    "a shares.update from %s carrying shareId and a string dailyWakeLimit is INVALID_REQUEST and the limit stays 5",
    async (_label, mode) => {
      await setup();
      expect(
        (await call(SHARES_RPC_METHODS.update, { sessionKey: world.sessionKey, dailyWakeLimit: 5 }, PERSON)).result,
      ).toMatchObject({ ok: true });
      for (const params of [
        { shareId: world.share().shareId, sessionKey: world.sessionKey, dailyWakeLimit: "x" },
        { shareId: "no-such-share", sessionKey: world.sessionKey, dailyWakeLimit: "x" },
        { sessionKey: world.sessionKey, dailyWakeLimit: 50, shareId: world.share().shareId },
      ]) {
        const answer = await call(SHARES_RPC_METHODS.update, params, mode);
        expect(answer.ok).toBe(false);
        expect(answer.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
      }
      expect(readShareChatBudget(world.sessionKey).dayLimit).toBe(5);
    },
  );

  it("a person's page turns Always on, raises the limit and sends", async () => {
    await setup();
    const shareId = world.share().shareId;
    expect(
      (
        await call(
          SHARES_RPC_METHODS.rosterAlways,
          { sessionKey: world.sessionKey, shareId, senderKey: MEMBER_KEY, on: true },
          PERSON,
        )
      ).result,
    ).toMatchObject({ ok: true, always: true });
    expect(readShareAlways(world.sessionKey, world.share().localId, MEMBER_KEY)).toBe(true);
    expect(
      (await call(SHARES_RPC_METHODS.update, { sessionKey: world.sessionKey, dailyWakeLimit: 500 }, PERSON)).result,
    ).toMatchObject({
      ok: true,
    });
    const sent = await call(
      SHARES_RPC_METHODS.send,
      { sessionKey: world.sessionKey, shareId, filename: "agreement.md", note: "for review", to: "all" },
      PERSON,
    );
    expect(sent.result).toMatchObject({ ok: true, recipients: [{ outcome: "waiting" }] });
  });

  it("a chat the share is not bound to is refused share_not_found by send and sends.list", async () => {
    await setup();
    const shareId = world.share().shareId;
    const elsewhere = "agent:share-files-agent:dashboard:elsewhere";
    expect(
      (
        await call(
          SHARES_RPC_METHODS.send,
          { sessionKey: elsewhere, shareId, filename: "agreement.md", to: "all" },
          PERSON,
        )
      ).result,
    ).toMatchObject({ ok: false, code: "share_not_found" });
    expect((await call(SHARES_RPC_METHODS.sendsList, { sessionKey: elsewhere, shareId }, PERSON)).result).toMatchObject(
      {
        ok: false,
        code: "share_not_found",
      },
    );
  });

  it("shares.sends.list shows the send with its copy state, and shares.list carries the wake state", async () => {
    await setup();
    const shareId = world.share().shareId;
    await call(
      SHARES_RPC_METHODS.send,
      { sessionKey: world.sessionKey, shareId, filename: "agreement.md", note: "n", to: "all" },
      PERSON,
    );
    const listed = await call(SHARES_RPC_METHODS.sendsList, { sessionKey: world.sessionKey, shareId }, PERSON);
    expect(listed.result).toMatchObject({
      ok: true,
      sends: [{ filename: "agreement.md", direction: "sent", note: "n", sender: { self: true } }],
      copies: [{ filename: "agreement.md", copy: { size: 11 } }],
    });
    const shares = await call(SHARES_RPC_METHODS.list, { sessionKey: world.sessionKey }, PERSON);
    expect(shares.result).toMatchObject({ ok: true, wake: { cards: [], budget: { limit: 100 } } });
  });

  it("shares.sends.list answers each copy's built-on hash from the row after its settle, on the first list after a take-in (the third live journey, O7)", async () => {
    await setup();
    const share = world.share();
    const sender = getShareRosterMember(share.localId, MEMBER_ID);
    if (!sender) {
      throw new Error("no member");
    }
    const announced = memberAnnouncement(world);
    const answer = await receiveShareSend({ share, sender, body: announced.body });
    expect(answer.ok).toBe(true);
    landAcceptedSet(world, announced.setId, announced.content);
    await settleInboundShareSet(announced.setId);
    // The person takes the member's send in whole: the copy now equals it.
    world.writeFile("docs/agreement.md", announced.content);

    const listed = await call(
      SHARES_RPC_METHODS.sendsList,
      { sessionKey: world.sessionKey, shareId: share.shareId },
      PERSON,
    );
    expect(findShareDocumentByName(share.localId, "agreement.md")?.baseSha256).toBe(sha256(announced.content));
    expect(listed.result).toMatchObject({
      ok: true,
      copies: [
        {
          filename: "agreement.md",
          copy: { sha256: sha256(announced.content) },
          builtOnSha256: sha256(announced.content),
        },
      ],
    });
  });
});
