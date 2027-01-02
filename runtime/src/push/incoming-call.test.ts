import { describe, expect, it, vi } from "vitest";
import type { PushRegistration } from "../infra/push-registrations.js";
import type { PushVoipToken } from "../infra/push-voip-tokens.js";
import { CALL_RING_SECONDS, callTargets, createIncomingCalls, type IncomingCallDeps } from "./incoming-call.js";
import { type BuiltPushMessage, pushChatRef } from "./notification.js";
import type { PushProviders, PushSendOutcome, PushSendTarget } from "./providers.js";

const NOW = 1_700_000_000_000;
const CHAT = "agent:main:telegram:direct:+15551234567";
const IPHONE_REF_KEY = "A".repeat(43);
const PIXEL_REF_KEY = "B".repeat(43);
const CALL_REF_KEY = "C".repeat(43);

const iphoneVoip: PushVoipToken = {
  deviceId: "sams-iphone",
  userId: "sam",
  token: "cd".repeat(32), // secret-scan-ok: a made-up value for the test
  kind: "apns",
  appId: "playerone.sidekick",
  preview: true,
  createdAtMs: 1,
  updatedAtMs: 2,
};

/** The iPhone's own alert registration: never rung itself, but its refKey, relay id and preview are the call's. */
const iphoneOwn: PushRegistration = {
  deviceId: "sams-iphone",
  userId: "sam",
  token: "ab".repeat(32), // secret-scan-ok: a made-up value for the test
  kind: "apns",
  appId: "playerone.sidekick",
  preview: true,
  refKey: IPHONE_REF_KEY,
  platformDeviceId: "platform-iphone-1",
  createdAtMs: 1,
  updatedAtMs: 2,
};

const pixel: PushRegistration = {
  deviceId: "sams-pixel",
  userId: "sam",
  token: `fcm-${"t".repeat(40)}`, // secret-scan-ok: a made-up value for the test
  kind: "fcm",
  appId: "playerone.sidekick",
  preview: true,
  refKey: PIXEL_REF_KEY,
  createdAtMs: 1,
  updatedAtMs: 2,
};

const RING = { itemId: "req-1", chatId: CHAT, reason: "**The deploy** is stuck." };

function setup(overrides: Partial<IncomingCallDeps> & { outcome?: PushSendOutcome } = {}) {
  const sent: Array<{ target: PushSendTarget; message: BuiltPushMessage }> = [];
  const written: Array<{ chatId: string; text: string; event: string; callId: string }> = [];
  const providers: PushProviders = {
    resolve: async () => ({
      ok: true,
      value: {
        transport: "direct",
        send: async (target, message) => {
          sent.push({ target, message });
          return overrides.outcome ?? { ok: true, transport: "direct" };
        },
      },
    }),
  };
  const deps: IncomingCallDeps = {
    listRegistrations: async () => [iphoneOwn, pixel],
    listVoipTokens: async () => [iphoneVoip],
    pruneToken: vi.fn(async () => true),
    pruneVoipToken: vi.fn(async () => true),
    providers,
    agentName: (agentId) => (agentId === "main" ? "Main" : agentId),
    agentIdOf: (chatId) => chatId.split(":")[1] ?? "main",
    writeToChat: async (entry) => {
      written.push(entry);
      return true;
    },
    instanceOrigin: () => "https://arc.example.com",
    allowPreviews: () => true,
    now: () => NOW,
    newCallId: () => "call-1",
    log: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  };
  return { calls: createIncomingCalls(deps), deps, sent, written };
}

function payloadOf(message: BuiltPushMessage): Record<string, unknown> {
  return message.family === "apns" ? message.payload : (message.message.data as Record<string, unknown>);
}

describe("ring", () => {
  it("rings every iPhone by VoIP and every Android phone by FCM, naming the chat by chatRef only", async () => {
    const { calls, sent } = setup();
    const result = await calls.ring(RING);
    expect(result).toEqual({ ok: true, callId: "call-1", rung: 2, phones: 2, reasonWritten: true });

    const voip = sent.find((entry) => entry.message.family === "apns");
    expect(voip?.target).toMatchObject({
      deviceId: "sams-iphone",
      token: iphoneVoip.token, // secret-scan-ok: a made-up value for the test
      platformDeviceId: "platform-iphone-1",
    });
    expect(voip?.message).toEqual({
      family: "apns",
      pushType: "voip",
      payload: {
        kind: "call",
        instance: "https://arc.example.com",
        chatRef: pushChatRef(IPHONE_REF_KEY, CHAT),
        callId: "call-1",
        itemId: "req-1",
        level: "urgent",
        agentId: "main",
        agentName: "Main",
        reason: "The deploy is stuck.",
      },
      expiresAtSec: Math.floor(NOW / 1000) + CALL_RING_SECONDS,
    });

    const fcm = sent.find((entry) => entry.message.family === "fcm");
    expect(fcm?.message).toEqual({
      family: "fcm",
      message: {
        token: pixel.token, // secret-scan-ok: a made-up value for the test
        data: {
          kind: "call",
          instance: "https://arc.example.com",
          chatRef: pushChatRef(PIXEL_REF_KEY, CHAT),
          callId: "call-1",
          itemId: "req-1",
          level: "urgent",
          agentId: "main",
          agentName: "Main",
          reason: "The deploy is stuck.",
        },
        android: { priority: "HIGH", ttl: `${CALL_RING_SECONDS}s` },
      },
    });
  });

  it("never sends the session key, to the provider or the relay, previews on or off", async () => {
    for (const allowPreviews of [true, false]) {
      const { calls, sent } = setup({ allowPreviews: () => allowPreviews });
      await calls.ring(RING);
      expect(sent).toHaveLength(2);
      for (const { message } of sent) {
        expect(JSON.stringify(message)).not.toContain("+15551234567");
        expect(payloadOf(message)).not.toHaveProperty("chatId");
      }
    }
  });

  it("leaves the reason out unless the instance and the phone both allow previews", async () => {
    const off = setup({ allowPreviews: () => false });
    await off.calls.ring(RING);
    for (const { message } of off.sent) {
      expect(payloadOf(message)).not.toHaveProperty("reason");
    }

    const phoneOff = setup({ listRegistrations: async () => [{ ...iphoneOwn }, { ...pixel, preview: false }] });
    await phoneOff.calls.ring(RING);
    const fcm = phoneOff.sent.find((entry) => entry.message.family === "fcm");
    expect(payloadOf(fcm!.message)).not.toHaveProperty("reason");
  });

  it("fails closed on an iPhone whose two tokens disagree about previews", async () => {
    // Its own registration says no, the VoIP token still says yes: no reason.
    const stale = setup({
      listRegistrations: async () => [{ ...iphoneOwn, preview: false }],
      listVoipTokens: async () => [{ ...iphoneVoip, preview: true }],
    });
    await stale.calls.ring(RING);
    expect(payloadOf(stale.sent[0].message)).not.toHaveProperty("reason");

    // And the other way round.
    const other = setup({
      listRegistrations: async () => [{ ...iphoneOwn, preview: true }],
      listVoipTokens: async () => [{ ...iphoneVoip, preview: false }],
    });
    await other.calls.ring(RING);
    expect(payloadOf(other.sent[0].message)).not.toHaveProperty("reason");
  });

  it("does not ring an iPhone's VoIP token without the phone's own APNs registration (no refKey to name the chat by)", async () => {
    const { calls, sent } = setup({ listRegistrations: async () => [pixel] });
    const result = await calls.ring(RING);
    expect(result).toMatchObject({ ok: true, rung: 1, phones: 1 });
    expect(sent.map((entry) => entry.message.family)).toEqual(["fcm"]);
  });

  it("rings an iPhone with no registration of its own when its app keeps a key, under that key", async () => {
    const { calls, sent, written } = setup({
      listRegistrations: async () => [],
      listVoipTokens: async () => [{ ...iphoneVoip, refKey: CALL_REF_KEY }],
    });
    expect(await calls.ring(RING)).toEqual({ ok: true, callId: "call-1", rung: 1, phones: 1, reasonWritten: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].target).toMatchObject({ deviceId: "sams-iphone", token: iphoneVoip.token }); // secret-scan-ok: a made-up value for the test
    expect(sent[0].target).not.toHaveProperty("platformDeviceId");
    expect(payloadOf(sent[0].message)).toMatchObject({
      chatRef: pushChatRef(CALL_REF_KEY, CHAT),
      reason: "The deploy is stuck.",
    });
    expect(written).toHaveLength(1);

    // Its own preview choice still counts: off, no reason.
    const quiet = setup({
      listRegistrations: async () => [],
      listVoipTokens: async () => [{ ...iphoneVoip, preview: false, refKey: CALL_REF_KEY }],
    });
    await quiet.calls.ring(RING);
    expect(payloadOf(quiet.sent[0].message)).not.toHaveProperty("reason");
  });

  it("rings a phone with both registrations once, under the ordinary key", async () => {
    const { calls, sent } = setup({
      listRegistrations: async () => [iphoneOwn],
      listVoipTokens: async () => [{ ...iphoneVoip, refKey: CALL_REF_KEY }],
    });
    expect(await calls.ring(RING)).toMatchObject({ ok: true, rung: 1, phones: 1 });
    expect(sent).toHaveLength(1);
    expect(payloadOf(sent[0].message)).toMatchObject({ chatRef: pushChatRef(IPHONE_REF_KEY, CHAT) });
    expect(sent[0].target).toMatchObject({ platformDeviceId: "platform-iphone-1" });
  });

  it("does not ring an iPhone with neither a registration of its own nor a key", async () => {
    const { calls, sent } = setup({ listRegistrations: async () => [], listVoipTokens: async () => [iphoneVoip] });
    expect(await calls.ring(RING)).toMatchObject({ ok: false, reason: "no-phone" });
    expect(sent).toEqual([]);
  });

  it("answers no-phone when nothing here can take a call", async () => {
    const { calls, written } = setup({ listRegistrations: async () => [iphoneOwn], listVoipTokens: async () => [] });
    expect(await calls.ring(RING)).toMatchObject({ ok: false, reason: "no-phone" });
    expect(written).toEqual([]);
  });

  it("writes '<agent> is calling you' only after a provider took the ring", async () => {
    const refused = setup({ outcome: { ok: false, transport: "direct", status: 500, gone: false } });
    const result = await refused.calls.ring(RING);
    expect(result).toMatchObject({ ok: true, rung: 0, phones: 2, reasonWritten: false });
    expect(refused.written).toEqual([]);

    const unconfigured = setup({ providers: { resolve: async () => ({ ok: false, error: "no key" }) } });
    expect(await unconfigured.calls.ring(RING)).toMatchObject({ rung: 0 });
    expect(unconfigured.written).toEqual([]);

    const took = setup();
    await took.calls.ring(RING);
    expect(took.written).toEqual([
      { chatId: CHAT, callId: "call-1", event: "ringing", text: "Main is calling you: **The deploy** is stuck." },
    ]);
  });

  it("writes nothing into the chat when previews are off", async () => {
    const { calls, written } = setup({ allowPreviews: () => false });
    const result = await calls.ring(RING);
    expect(result).toMatchObject({ ok: true, rung: 2, reasonWritten: false });
    expect(written).toEqual([]);
  });

  it("drops a token the provider says is gone", async () => {
    const { calls, deps } = setup({ outcome: { ok: false, transport: "direct", status: 410, gone: true } });
    await calls.ring(RING);
    expect(deps.pruneVoipToken).toHaveBeenCalledWith(iphoneVoip.token);
    expect(deps.pruneToken).toHaveBeenCalledWith(pixel);
  });

  it("refuses a ring with no item, chat or reason", async () => {
    const { calls, sent } = setup();
    expect(await calls.ring({ ...RING, reason: "  " })).toMatchObject({ ok: false, reason: "invalid" });
    expect(await calls.ring({ ...RING, chatId: "" })).toMatchObject({ ok: false, reason: "invalid" });
    expect(await calls.ring({ ...RING, itemId: "" })).toMatchObject({ ok: false, reason: "invalid" });
    expect(sent).toEqual([]);
  });
});

describe("declined", () => {
  it("writes a decline or a missed call into its chat, once, from a phone it rang", async () => {
    const { calls, written } = setup({ allowPreviews: () => false });
    await calls.ring(RING);
    expect(await calls.declined({ chatId: CHAT, callId: "call-1", missed: true, deviceId: "sams-pixel" })).toBe(true);
    expect(written).toEqual([
      { chatId: CHAT, callId: "call-1", event: "missed", text: "The call from Main was not answered." },
    ]);
    expect(await calls.declined({ chatId: CHAT, callId: "call-1", missed: false, deviceId: "sams-pixel" })).toBe(false);
  });

  it("refuses a decline from a device the call did not ring, for another chat, or for an unknown call", async () => {
    const { calls, written } = setup();
    await calls.ring(RING);
    written.length = 0;
    expect(await calls.declined({ chatId: CHAT, callId: "call-1", missed: false, deviceId: "a-stranger" })).toBe(false);
    expect(
      await calls.declined({ chatId: "agent:main:main", callId: "call-1", missed: false, deviceId: "sams-iphone" }),
    ).toBe(false);
    expect(await calls.declined({ chatId: CHAT, callId: "nope", missed: false, deviceId: "sams-iphone" })).toBe(false);
    expect(written).toEqual([]);
    expect(await calls.declined({ chatId: CHAT, callId: "call-1", missed: false, deviceId: "sams-iphone" })).toBe(true);
  });

  it("does not remember a ring no provider took", async () => {
    const { calls } = setup({ outcome: { ok: false, transport: "direct", status: 500, gone: false } });
    await calls.ring(RING);
    expect(await calls.declined({ chatId: CHAT, callId: "call-1", missed: true, deviceId: "sams-pixel" })).toBe(false);
  });
});

describe("callTargets", () => {
  it("joins a VoIP token to its phone's own APNs registration for the same app, never an FCM one", () => {
    const prune = { pruneToken: vi.fn(), pruneVoipToken: vi.fn() };
    const fcmSameDevice: PushRegistration = { ...pixel, deviceId: "sams-iphone" };
    expect(callTargets([fcmSameDevice], [iphoneVoip], prune).map((target) => target.family)).toEqual(["fcm"]);
    const [voip] = callTargets([iphoneOwn], [iphoneVoip], prune);
    expect(voip).toMatchObject({ family: "apns", refKey: IPHONE_REF_KEY, preview: true });
  });

  it("takes a VoIP token's own key only when the phone has no registration of its own", () => {
    const prune = { pruneToken: vi.fn(), pruneVoipToken: vi.fn() };
    const keyed = { ...iphoneVoip, refKey: CALL_REF_KEY };
    expect(callTargets([], [iphoneVoip], prune)).toEqual([]);
    expect(callTargets([], [keyed], prune)).toMatchObject([{ family: "apns", refKey: CALL_REF_KEY, preview: true }]);
    expect(callTargets([iphoneOwn], [keyed], prune)).toMatchObject([{ refKey: IPHONE_REF_KEY }]);
    // An Android registration of the same device is not the phone's own.
    const fcmSameDevice: PushRegistration = { ...pixel, deviceId: "sams-iphone" };
    expect(callTargets([fcmSameDevice], [keyed], prune).map((target) => target.refKey)).toEqual([
      CALL_REF_KEY,
      PIXEL_REF_KEY,
    ]);
  });
});
