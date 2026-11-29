import { describe, expect, it, vi } from "vitest";
import type { PushRegistration } from "../infra/push-registrations.js";
import type { PushVoipToken } from "../infra/push-voip-tokens.js";
import { AGENT_RING_LIMITS, createIncomingCalls, type IncomingCallDeps } from "./incoming-call.js";
import type { BuiltPushMessage } from "./notification.js";
import type { PushProviders, PushSendOutcome, PushSendTarget } from "./providers.js";

const NOW = 1_700_000_000_000;

const iphone: PushVoipToken = {
  deviceId: "sams-iphone",
  userId: "sam",
  token: "cd".repeat(32),
  kind: "apns",
  appId: "playerone.sidekick",
  preview: false,
  createdAtMs: 1,
  updatedAtMs: 2,
};

const android: PushRegistration = {
  deviceId: "sams-pixel",
  userId: "sam",
  token: `fcm-${"t".repeat(40)}`,
  kind: "fcm",
  appId: "playerone.sidekick",
  preview: false,
  createdAtMs: 1,
  updatedAtMs: 2,
};

/** The iPhone's own alert token: never rung. */
const iphoneOwnToken: PushRegistration = { ...android, deviceId: "sams-iphone", token: "ab".repeat(32), kind: "apns" }; // secret-scan-ok: a made-up value for the test

function setup(overrides: Partial<IncomingCallDeps> & { outcome?: PushSendOutcome } = {}) {
  const sent: Array<{ target: PushSendTarget; message: BuiltPushMessage }> = [];
  const written: Array<{ chatId: string; text: string; event: string; callId: string }> = [];
  let now = NOW;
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
    listRegistrations: async () => [iphoneOwnToken, android],
    listVoipTokens: async () => [iphone],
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
    allowPreviews: () => false,
    now: () => now,
    newCallId: () => "call-1",
    log: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  };
  return { calls: createIncomingCalls(deps), deps, sent, written, advance: (ms: number) => (now += ms) };
}

describe("ringUser", () => {
  it("writes the reason into the chat first, then rings every iPhone by VoIP and every Android phone by FCM", async () => {
    const { calls, sent, written } = setup();
    const result = await calls.ringUser({
      chatId: "agent:main:main",
      reason: "The deploy is stuck and needs a yes.",
      source: "notification",
    });

    expect(result).toEqual({ ok: true, callId: "call-1", rung: 2, phones: 2, reasonWritten: true });
    expect(written).toEqual([
      {
        chatId: "agent:main:main",
        callId: "call-1",
        event: "ringing",
        text: "Main is calling you: The deploy is stuck and needs a yes.",
      },
    ]);
    const fields = {
      kind: "call",
      instance: "https://arc.example.com",
      chatId: "agent:main:main",
      callId: "call-1",
      agentId: "main",
      agentName: "Main",
    };
    expect(sent).toEqual([
      {
        target: iphone,
        message: { family: "apns", pushType: "voip", payload: fields, expiresAtSec: NOW / 1000 + 30 },
      },
      {
        target: android,
        message: {
          family: "fcm",
          message: { token: android.token, data: fields, android: { priority: "HIGH", ttl: "30s" } }, // secret-scan-ok: a made-up value for the test
        },
      },
    ]);
  });

  it("says why only to a phone that asked for previews, on an instance that allows them", async () => {
    const { calls, sent } = setup({
      allowPreviews: () => true,
      listVoipTokens: async () => [{ ...iphone, preview: true }],
    });
    await calls.ringUser({ chatId: "agent:main:main", reason: "**The deploy** is stuck.", source: "operator" });
    const voip = sent[0]?.message;
    const fcm = sent[1]?.message;
    expect(voip?.family === "apns" && voip.payload.reason).toBe("The deploy is stuck.");
    expect(fcm?.family === "fcm" && (fcm.message.data as Record<string, string>).reason).toBeUndefined();
  });

  it("rings only the named person's phones, and those whose person the instance could not tell", async () => {
    const alexs: PushRegistration = {
      ...android,
      deviceId: "alexs-pixel",
      userId: "alex",
      token: "fcm-alex-token-00000", // secret-scan-ok: a made-up value for the test
    }; // secret-scan-ok: a made-up value for the test
    const unknown: PushRegistration = { ...android, deviceId: "old-pixel", userId: null, token: "fcm-unknown-0000000" }; // secret-scan-ok: a made-up value for the test
    const { calls, sent } = setup({ listRegistrations: async () => [android, alexs, unknown] });
    await calls.ringUser({ userId: "sam", chatId: "agent:main:main", reason: "x", source: "operator" });
    expect(sent.map((send) => send.target.deviceId).toSorted()).toEqual(["old-pixel", "sams-iphone", "sams-pixel"]);
  });

  it("does not write the reason again when the agent's own turn already holds it", async () => {
    const { calls, written } = setup();
    const result = await calls.ringUser({
      chatId: "agent:main:main",
      reason: "x",
      reasonInChat: true,
      source: "agent",
    });
    expect(result).toMatchObject({ ok: true, reasonWritten: false });
    expect(written).toEqual([]);
  });

  it("says when no phone can be rung, and writes nothing", async () => {
    const { calls, written } = setup({
      listRegistrations: async () => [iphoneOwnToken],
      listVoipTokens: async () => [],
    });
    expect(await calls.ringUser({ chatId: "agent:main:main", reason: "x", source: "operator" })).toMatchObject({
      ok: false,
      reason: "no-phone",
    });
    expect(written).toEqual([]);
  });

  it("drops a token the provider calls gone", async () => {
    const { calls, deps } = setup({ outcome: { ok: false, transport: "direct", status: 410, gone: true } });
    const result = await calls.ringUser({ chatId: "agent:main:main", reason: "x", source: "operator" });
    expect(result).toMatchObject({ ok: true, rung: 0, phones: 2 });
    expect(deps.pruneVoipToken).toHaveBeenCalledWith(iphone.token);
    expect(deps.pruneToken).toHaveBeenCalledWith(android);
  });

  it("holds an agent to one ring per chat a minute and a few an hour; an operator is not held", async () => {
    const { calls, advance } = setup();
    const ring = (chatId: string, source: "agent" | "operator" = "agent") =>
      calls.ringUser({ chatId, reason: "x", source });
    expect((await ring("agent:main:main")).ok).toBe(true);
    expect(await ring("agent:main:main")).toMatchObject({ ok: false, reason: "rate-limited" });
    expect((await ring("agent:main:main", "operator")).ok).toBe(true);
    advance(AGENT_RING_LIMITS.perChatMs);
    expect((await ring("agent:main:main")).ok).toBe(true);
    for (let i = 2; i < AGENT_RING_LIMITS.perHour; i += 1) {
      expect((await ring(`agent:main:chat-${i}`)).ok).toBe(true);
    }
    expect(await ring("agent:main:one-more")).toMatchObject({ ok: false, reason: "rate-limited" });
  });

  it("refuses a ring with no reason", async () => {
    const { calls } = setup();
    expect(await calls.ringUser({ chatId: "agent:main:main", reason: "  ", source: "operator" })).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });
});

describe("declined", () => {
  it("writes a decline or a missed ring into the chat it rang for, once", async () => {
    const { calls, written } = setup();
    await calls.ringUser({ chatId: "agent:main:main", reason: "x", source: "operator" });
    expect(await calls.declined({ chatId: "agent:main:main", callId: "call-1", missed: true })).toBe(true);
    expect(written.at(-1)).toEqual({
      chatId: "agent:main:main",
      callId: "call-1",
      event: "missed",
      text: "The call from Main was not answered.",
    });
    expect(await calls.declined({ chatId: "agent:main:main", callId: "call-1", missed: false })).toBe(false);
  });

  it("ignores a call it did not ring, or one named with another chat", async () => {
    const { calls, written } = setup();
    await calls.ringUser({ chatId: "agent:main:main", reason: "x", source: "operator" });
    expect(await calls.declined({ chatId: "agent:main:other", callId: "call-1", missed: false })).toBe(false);
    expect(await calls.declined({ chatId: "agent:main:main", callId: "nope", missed: false })).toBe(false);
    expect(written).toHaveLength(1);
  });
});
