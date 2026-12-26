import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { ownerShareRow } from "../sharing.test-helpers.js";
import { insertShare } from "../store.js";
import {
  readShareChatBudget,
  reserveShareInjectionRow,
  reserveShareRemoteTurn,
  writeShareChatBudgetLimit,
} from "./budget-store.js";
import {
  SHARE_WAKE_ANYONE,
  armShareJoinWakeRow,
  clearShareAlwaysForChat,
  clearShareAlwaysForSender,
  clearShareWakeCards,
  getShareWakeRow,
  readShareAlways,
  recordShareArrival,
  setShareAlwaysRow,
  takeShareJoinWake,
} from "./wake-cards.js";

let env: A2aTestEnvironment;
const CHAT = "agent:general:dashboard:owner-chat";
let shareA: string;
let shareB: string;
const T0 = 1_800_000_000_000;

beforeEach(async () => {
  env = createA2aTestEnvironment("sharing-wake-");
  const a = ownerShareRow();
  const b = ownerShareRow();
  shareA = a.localId;
  shareB = b.localId;
  await insertShare(a);
  await insertShare(b);
});

afterEach(() => {
  env.dispose();
});

describe("Always is per share (finding 11)", () => {
  it("anyone-Always on share A wakes nothing for a member of share B in the same chat and wakes for a member of A", async () => {
    await setShareAlwaysRow({
      sessionKey: CHAT,
      shareLocalId: shareA,
      senderKey: SHARE_WAKE_ANYONE,
      by: "operator",
      now: T0,
    });
    expect(readShareAlways(CHAT, shareA, "key-jake")).toBe(true);
    expect(readShareAlways(CHAT, shareB, "key-jake")).toBe(false);
  });

  it("removing a member clears its Always for that share only", async () => {
    await setShareAlwaysRow({ sessionKey: CHAT, shareLocalId: shareA, senderKey: "key-jake", by: "operator", now: T0 });
    await setShareAlwaysRow({ sessionKey: CHAT, shareLocalId: shareB, senderKey: "key-jake", by: "decision", now: T0 });
    expect(await clearShareAlwaysForSender(shareA, "key-jake", T0 + 1)).toBe(1);
    expect(readShareAlways(CHAT, shareA, "key-jake")).toBe(false);
    expect(readShareAlways(CHAT, shareB, "key-jake")).toBe(true);
  });

  it("a trashed chat keeps no Always (finding 25)", async () => {
    await setShareAlwaysRow({ sessionKey: CHAT, shareLocalId: shareA, senderKey: "key-jake", by: "operator", now: T0 });
    await clearShareAlwaysForChat(CHAT, T0 + 1);
    expect(readShareAlways(CHAT, shareA, "key-jake")).toBe(false);
  });
});

describe("the wake card", () => {
  it("rings the bell once per card: the first arrival makes the card, the next ones only count", async () => {
    const first = await recordShareArrival({
      sessionKey: CHAT,
      shareLocalId: shareA,
      senderKey: "key-jake",
      senderLabel: "Jake",
      kind: "message",
      bytes: 10,
      now: T0,
    });
    const second = await recordShareArrival({
      sessionKey: CHAT,
      shareLocalId: shareA,
      senderKey: "key-jake",
      senderLabel: "Jake",
      kind: "message",
      bytes: 10,
      now: T0 + 1,
    });
    expect(first.cardAppeared).toBe(true);
    expect(second.cardAppeared).toBe(false);
    expect(getShareWakeRow(CHAT, shareA, "key-jake")).toMatchObject({
      waitingMessages: 2,
      waitingBytes: 20,
      waitingSince: T0,
    });
    await clearShareWakeCards(CHAT, T0 + 5, T0 + 5);
    expect(getShareWakeRow(CHAT, shareA, "key-jake")).toMatchObject({ waitingMessages: 0, waitingSince: null });
    const again = await recordShareArrival({
      sessionKey: CHAT,
      shareLocalId: shareA,
      senderKey: "key-jake",
      senderLabel: "Jake",
      kind: "send",
      bytes: 0,
      now: T0 + 6,
    });
    expect(again.cardAppeared).toBe(true);
  });

  it("a turn start leaves the card of a sender it has not been told of, and clears the others", async () => {
    for (const senderKey of ["key-jake", "key-sam"]) {
      await recordShareArrival({
        sessionKey: CHAT,
        shareLocalId: shareA,
        senderKey,
        senderLabel: senderKey,
        kind: "message",
        bytes: 10,
        now: T0,
      });
    }
    expect(await clearShareWakeCards(CHAT, T0 + 5, T0 + 5, ["key-jake"])).toBe(1);
    expect(getShareWakeRow(CHAT, shareA, "key-jake")).toMatchObject({ waitingMessages: 1, bellSince: T0 });
    expect(getShareWakeRow(CHAT, shareA, "key-sam")).toMatchObject({ waitingMessages: 0, bellSince: null });
  });

  it("the join wake fires exactly once", async () => {
    await armShareJoinWakeRow(CHAT, shareA, T0);
    expect(await takeShareJoinWake(CHAT, shareA, T0 + 1)).toEqual({ operatorJoinId: null });
    expect(await takeShareJoinWake(CHAT, shareA, T0 + 2)).toBeNull();
    expect(readShareAlways(CHAT, shareA, "key-jake")).toBe(false);
  });
});

describe("the budget row", () => {
  it("two racing reservations count once", async () => {
    const [a, b] = await Promise.all([reserveShareRemoteTurn(CHAT, T0), reserveShareRemoteTurn(CHAT, T0)]);
    expect([a.verdict, b.verdict].toSorted()).toEqual(["later", "start"]);
    expect(readShareChatBudget(CHAT).dayCount).toBe(1);
  });

  it("the day's last turn, then held with one notice per window", async () => {
    await writeShareChatBudgetLimit(CHAT, 1, T0);
    expect((await reserveShareRemoteTurn(CHAT, T0)).verdict).toBe("start");
    const spent = await reserveShareRemoteTurn(CHAT, T0 + 61_000);
    expect(spent).toMatchObject({ verdict: "spent", noticeDue: true });
    expect(await reserveShareRemoteTurn(CHAT, T0 + 122_000)).toMatchObject({ verdict: "spent", noticeDue: false });
  });

  it("an injection is reserved in the same row: one a minute", async () => {
    expect(await reserveShareInjectionRow({ sessionKey: CHAT, senderKey: "key-jake", runId: "r1", now: T0 })).toBe(
      true,
    );
    expect(
      await reserveShareInjectionRow({ sessionKey: CHAT, senderKey: "key-jake", runId: "r1", now: T0 + 1_000 }),
    ).toBe(false);
  });
});
