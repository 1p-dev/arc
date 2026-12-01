import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PushRegistration } from "../infra/push-registrations.js";
import { type BuiltPushMessage, pushChatRef } from "./notification.js";
import { createPushOutbox } from "./outbox.js";
import type { PushProviders, PushSendOutcome, PushSendTarget } from "./providers.js";
import type { ChatViewer } from "./reply-decision.js";
import { createPushService, type PushChatFacts, type PushService } from "./service.js";

/** 32 bytes, base64url, as `push.register` hands a phone its key. */
const REF_KEY = Buffer.alloc(32, 7).toString("base64url");

const CHAT = "agent:main:webchat:6f0c2d5e";

function phone(deviceId: string, overrides: Partial<PushRegistration> = {}): PushRegistration {
  return {
    deviceId,
    userId: "sam",
    token: `${deviceId}-token`, // secret-scan-ok: a made-up value for the test
    kind: "apns",
    appId: "playerone.sidekick",
    preview: false,
    refKey: REF_KEY,
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides,
  };
}

const android = phone("android", { kind: "fcm", appId: "playerone.sidekick", userId: "alex" });

type Sent = { registration: PushSendTarget; message: BuiltPushMessage };

/** Everything the service touches, faked, with knobs a case turns. */
function world() {
  const state = {
    nowMs: 1_700_000_000_000,
    registrations: [phone("iphone")] as PushRegistration[],
    chat: {
      chatKind: "chat",
      agentName: "Ready",
      onChannel: false,
      startedElsewhere: false,
      voiceCallLive: false,
    } as PushChatFacts,
    viewers: [] as ChatViewer[],
    unread: 2 as number | undefined,
    allowPreviews: false,
    apnsConfigured: true,
    fcmConfigured: true,
    answer: (async (): Promise<PushSendOutcome> => ({ ok: true, transport: "direct" })) as (
      sent: Sent,
    ) => Promise<PushSendOutcome>,
  };
  const sent: Sent[] = [];
  const pruned: Array<Pick<PushRegistration, "token" | "kind">> = [];
  const info = vi.fn<(message: string, meta?: Record<string, unknown>) => void>();
  const warn = vi.fn<(message: string, meta?: Record<string, unknown>) => void>();
  const providers: PushProviders = {
    resolve: async (family) => {
      const configured = family === "apns" ? state.apnsConfigured : state.fcmConfigured;
      if (!configured) {
        return { ok: false, error: `${family} is not configured` };
      }
      return {
        ok: true,
        value: {
          transport: "direct",
          send: async (registration, message) => {
            sent.push({ registration, message });
            return await state.answer({ registration, message });
          },
        },
      };
    },
  };
  worldCount += 1;
  const outbox = createPushOutbox({ log: { warn }, gateKey: `push-service-test-${worldCount}`, timeoutMs: 15_000 });
  const service: PushService = createPushService({
    listRegistrations: async () => state.registrations,
    pruneToken: async (registration) => {
      pruned.push({ token: registration.token, kind: registration.kind }); // secret-scan-ok: a made-up value for the test
      state.registrations = state.registrations.filter((row) => row.token !== registration.token);
      return true;
    },
    providers,
    outbox,
    chatFacts: () => state.chat,
    chatViewers: () => state.viewers,
    unreadChatCount: () => state.unread,
    instanceOrigin: () => "https://arc.example.com",
    allowPreviews: () => state.allowPreviews,
    now: () => state.nowMs,
    log: { info, warn },
  });
  return { state, sent, pruned, info, warn, outbox, service };
}

let worldCount = 0;

function reply(overrides: Partial<{ sessionKey: string; runId: string; text: string; aborted: boolean }> = {}) {
  return { sessionKey: CHAT, runId: "run-1", text: "The build is green.", aborted: false, ...overrides };
}

function apnsPayloadOf(sent: Sent | undefined): Record<string, unknown> {
  if (sent?.message.family !== "apns") {
    throw new Error("expected an APNs message");
  }
  return sent.message.payload;
}

beforeEach(() => {
  vi.useRealTimers();
});

describe("a finished reply", () => {
  it("is announced to the phone with the agent's name, a fixed line, the chat and the unread count", async () => {
    const { service, sent, outbox } = world();
    service.replyFinished(reply());
    await outbox.settled();

    expect(sent).toHaveLength(1);
    expect(apnsPayloadOf(sent[0])).toEqual({
      aps: {
        alert: { title: "Ready", body: "New message" },
        sound: "default",
        "thread-id": pushChatRef(REF_KEY, CHAT),
        badge: 2,
        category: "messages",
        "content-available": 1,
      },
      instance: "https://arc.example.com",
      chatRef: pushChatRef(REF_KEY, CHAT),
      kind: "reply",
    });
  });

  it("quotes its first line only for a phone that asked, on an instance that allows it", async () => {
    const { service, sent, outbox, state } = world();
    state.allowPreviews = true;
    state.registrations = [phone("asked", { preview: true }), phone("did-not-ask", { token: "other-token" })];
    service.replyFinished(reply({ text: "**Done**: the build is green.\nDetails follow." }));
    await outbox.settled();

    const bodies = new Map(
      sent.map((entry) => [
        entry.registration.deviceId,
        (apnsPayloadOf(entry).aps as { alert: { body: string } }).alert.body,
      ]),
    );
    expect(bodies.get("asked")).toBe("Done: the build is green.");
    expect(bodies.get("did-not-ask")).toBe("New message");
  });

  it.each([
    ["a helper's chat", (s: ReturnType<typeof world>["state"]) => void (s.chat = { ...s.chat, chatKind: "helper" })],
    ["a scheduled run", (s: ReturnType<typeof world>["state"]) => void (s.chat = { ...s.chat, chatKind: "scheduled" })],
    ["a flow run", (s: ReturnType<typeof world>["state"]) => void (s.chat = { ...s.chat, chatKind: "flow" })],
    ["an API chat", (s: ReturnType<typeof world>["state"]) => void (s.chat = { ...s.chat, chatKind: "api" })],
    ["a channel chat", (s: ReturnType<typeof world>["state"]) => void (s.chat = { ...s.chat, onChannel: true })],
    [
      "a chat another instance started",
      (s: ReturnType<typeof world>["state"]) => void (s.chat = { ...s.chat, startedElsewhere: true }),
    ],
    ["a live voice call", (s: ReturnType<typeof world>["state"]) => void (s.chat = { ...s.chat, voiceCallLive: true })],
    ["no phone registered", (s: ReturnType<typeof world>["state"]) => void (s.registrations = [])],
  ])("%s sends nothing", async (_name, arrange) => {
    const { service, sent, outbox, state } = world();
    arrange(state);
    service.replyFinished(reply());
    await outbox.settled();
    expect(sent).toEqual([]);
  });

  it.each([
    ["a run the person stopped", { aborted: true }],
    ["a run that said nothing", { text: "   " }],
    ["a run in no chat", { sessionKey: "" }],
  ])("%s is not even queued", async (_name, overrides) => {
    const { service, sent, outbox } = world();
    service.replyFinished(reply(overrides));
    expect(outbox.counters()).toEqual({ done: 0, failed: 0, timedOut: 0, dropped: 0 });
    await outbox.settled();
    expect(outbox.counters().done).toBe(0);
    expect(sent).toEqual([]);
  });

  it("the person's browser showing the chat silences their phone, and another person's phone still hears", async () => {
    const { service, sent, outbox, state } = world();
    state.registrations = [phone("iphone"), android];
    state.viewers = [{ deviceId: "sams-laptop", userId: "sam" }];
    service.replyFinished(reply());
    await outbox.settled();
    expect(sent.map((entry) => entry.registration.deviceId)).toEqual(["android"]);
  });

  it("a phone app showing the chat is known by its registration, though it has no browser session", async () => {
    const { service, sent, outbox, state } = world();
    state.registrations = [phone("iphone"), phone("ipad", { token: "ipad-token" }), android];
    // The gateway could not name the person on the iPad's connection; its registration says it is Sam.
    state.viewers = [{ deviceId: "ipad", userId: null }];
    service.replyFinished(reply());
    await outbox.settled();
    expect(sent.map((entry) => entry.registration.deviceId)).toEqual(["android"]);
  });

  it("is announced once however often its final event arrives", async () => {
    const { service, sent, outbox } = world();
    service.replyFinished(reply());
    service.replyFinished(reply());
    await outbox.settled();
    expect(sent).toHaveLength(1);
  });

  it("the next reply in the same chat is announced, and replaces the first on the phone", async () => {
    const { service, sent, outbox } = world();
    service.replyFinished(reply({ runId: "run-1" }));
    service.replyFinished(reply({ runId: "run-2", text: "And the tests pass." }));
    await outbox.settled();
    expect(sent).toHaveLength(2);
    const ids = sent.map((entry) => (entry.message.family === "apns" ? entry.message.collapseId : ""));
    expect(ids[0]).toBe(ids[1]);
  });

  it("a run id is forgotten after ten minutes, so the memory of finished runs stays small", async () => {
    const { service, sent, outbox, state } = world();
    service.replyFinished(reply());
    await outbox.settled();
    state.nowMs += 10 * 60_000 + 1;
    service.replyFinished(reply({ runId: "run-2" }));
    service.replyFinished(reply());
    await outbox.settled();
    expect(sent).toHaveLength(3);
  });

  it("leaves the badge out when the catalogue cannot count, or counts none", async () => {
    for (const unread of [undefined, 0]) {
      const { service, sent, outbox, state } = world();
      state.unread = unread;
      service.replyFinished(reply());
      await outbox.settled();
      expect(apnsPayloadOf(sent[0]).aps).not.toHaveProperty("badge");
    }
  });
});

describe("a provider that is slow, failing or missing", () => {
  it("never delays the reply: replyFinished returns while the provider hangs, and is cut off at the deadline", async () => {
    vi.useFakeTimers();
    const { service, sent, outbox, state, warn } = world();
    state.answer = () => new Promise(() => {});

    service.replyFinished(reply());
    // Back already, and the provider has not even been asked: nothing on the reply path waited for it.
    expect(sent).toEqual([]);

    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(outbox.counters().timedOut).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await outbox.settled();
    expect(outbox.counters()).toMatchObject({ timedOut: 1, done: 0 });
    expect(warn.mock.calls.some(([, meta]) => meta?.evt === "push-timed-out")).toBe(true);
  });

  it("a provider that throws is counted and logged, and replyFinished does not throw", async () => {
    const { service, outbox, state, warn } = world();
    state.answer = async () => {
      throw new Error("socket hang up");
    };
    expect(() => service.replyFinished(reply())).not.toThrow();
    await outbox.settled();
    expect(outbox.counters()).toMatchObject({ failed: 1 });
    expect(warn.mock.calls.map(([, meta]) => meta)).toContainEqual({
      evt: "push-failed",
      work: "reply",
      failed: 1,
      error: "socket hang up",
    });
  });

  it("one phone's failure does not stop the other phone's notification", async () => {
    const { service, sent, outbox, state } = world();
    state.registrations = [phone("iphone"), android];
    state.answer = async ({ registration }) => {
      if (registration.deviceId === "iphone") {
        throw new Error("apns unreachable");
      }
      return { ok: true, transport: "direct" };
    };
    service.replyFinished(reply());
    await outbox.settled();
    expect(sent.map((entry) => entry.registration.deviceId).toSorted()).toEqual(["android", "iphone"]);
  });

  it("a token the provider calls gone is dropped from the store, and the line that says so names no token", async () => {
    const { service, outbox, state, pruned, warn } = world();
    state.answer = async () => ({ ok: false, transport: "direct", status: 410, reason: "Unregistered", gone: true });
    service.replyFinished(reply());
    await outbox.settled();

    expect(pruned).toEqual([{ token: "iphone-token", kind: "apns" }]); // secret-scan-ok: a made-up value for the test
    expect(state.registrations).toEqual([]);
    const refusal = warn.mock.calls.map(([, meta]) => meta).find((meta) => meta?.evt === "push-refused");
    expect(refusal).toEqual({
      evt: "push-refused",
      device: "iphone",
      kind: "apns",
      transport: "direct",
      status: 410,
      reason: "Unregistered",
      pruned: true,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("iphone-token");
  });

  it("a refusal that is not about the token keeps the registration", async () => {
    const { service, outbox, state, pruned } = world();
    state.answer = async () => ({ ok: false, transport: "relay", status: 429, reason: "TooManyRequests", gone: false });
    service.replyFinished(reply());
    await outbox.settled();
    expect(pruned).toEqual([]);
    expect(state.registrations).toHaveLength(1);
  });

  it("no provider for a phone's kind: nothing is sent for it, nothing fails, and the other kind still goes", async () => {
    const { service, sent, outbox, state } = world();
    state.registrations = [phone("iphone"), android];
    state.apnsConfigured = false;
    service.replyFinished(reply());
    await outbox.settled();
    expect(sent.map((entry) => entry.registration.deviceId)).toEqual(["android"]);
    expect(outbox.counters()).toEqual({ done: 1, failed: 0, timedOut: 0, dropped: 0 });
  });

  it("says once at start which providers are configured and why one is not", async () => {
    const { service, state, info } = world();
    state.fcmConfigured = false;
    await service.logProviders();
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]?.[1]).toEqual({
      evt: "push-providers",
      apns: "direct",
      fcm: "off",
      fcmWhy: "fcm is not configured",
    });
  });
});

describe("an operator request", () => {
  it("goes to every registered phone with the request a tap opens", async () => {
    const { service, sent, outbox, state } = world();
    state.registrations = [phone("iphone"), android];
    const queued = await service.operatorRequest({
      requestId: "op_1",
      kind: "request",
      title: "Ready",
      chatId: CHAT,
      previewSource: "Shall I send the invoice?",
    });
    await outbox.settled();

    expect(queued).toBe(true);
    expect(sent).toHaveLength(2);
    expect(apnsPayloadOf(sent.find((entry) => entry.registration.deviceId === "iphone"))).toEqual({
      aps: {
        alert: { title: "Ready", body: "Needs your answer" },
        sound: "default",
        "thread-id": pushChatRef(REF_KEY, CHAT),
        category: "requests",
        "content-available": 1,
      },
      instance: "https://arc.example.com",
      chatRef: pushChatRef(REF_KEY, CHAT),
      requestId: "op_1",
      kind: "request",
    });
    const fcm = sent.find((entry) => entry.registration.deviceId === "android")?.message;
    expect(fcm?.family === "fcm" && fcm.message.android).toMatchObject({ notification: { channel_id: "requests" } });
  });

  it("is not held back by somebody reading the chat: a request waits on the person wherever they are", async () => {
    const { service, sent, outbox, state } = world();
    state.viewers = [{ deviceId: "sams-laptop", userId: "sam" }];
    await service.operatorRequest({ requestId: "op_1", kind: "request", title: "Ready", chatId: CHAT });
    await outbox.settled();
    expect(sent).toHaveLength(1);
  });

  it("answers false, and queues nothing, when no phone is registered", async () => {
    const { service, outbox, state } = world();
    state.registrations = [];
    expect(await service.operatorRequest({ requestId: "op_1", kind: "notice", title: "Arc" })).toBe(false);
    await outbox.settled();
    expect(outbox.counters().done).toBe(0);
  });

  it("returns before anything is sent", async () => {
    const { service, sent, outbox } = world();
    await service.operatorRequest({ requestId: "op_1", kind: "request", title: "Ready" });
    expect(sent).toEqual([]);
    await outbox.settled();
    expect(sent).toHaveLength(1);
  });

  it("forwards additive itemId, level, and privacy-gated reason on operator requests", async () => {
    const { service, sent, outbox, state } = world();
    state.allowPreviews = true;
    state.registrations = [phone("iphone", { preview: true })];

    await service.operatorRequest({
      requestId: "op_2",
      itemId: "op_2",
      kind: "notice",
      level: "urgent",
      reason: "Disk at 99%",
      title: "Ready",
      previewSource: "The disk is full",
    });
    await outbox.settled();

    expect(sent).toHaveLength(1);
    expect(apnsPayloadOf(sent[0])).toMatchObject({
      requestId: "op_2",
      itemId: "op_2",
      kind: "notice",
      level: "urgent",
      reason: "Disk at 99%",
    });
  });
});

describe("the test notification", () => {
  it("goes to the calling device's own tokens and to no other phone's, and reports each answer", async () => {
    const { service, sent, state } = world();
    state.registrations = [phone("iphone"), phone("iphone", { kind: "apns-sandbox", token: "sandbox-token" }), android]; // secret-scan-ok: a made-up value for the test
    state.answer = async ({ registration }) =>
      registration.kind === "apns-sandbox"
        ? { ok: false, transport: "direct", status: 400, reason: "BadDeviceToken", gone: true }
        : { ok: true, transport: "direct" };

    const results = await service.sendTest("iphone");

    expect(results).toEqual([
      { kind: "apns", appId: "playerone.sidekick", ok: true, transport: "direct" },
      {
        kind: "apns-sandbox",
        appId: "playerone.sidekick",
        ok: false,
        transport: "direct",
        status: 400,
        reason: "BadDeviceToken",
      },
    ]);
    expect(sent.map((entry) => entry.registration.deviceId)).toEqual(["iphone", "iphone"]);
    expect(apnsPayloadOf(sent[0])).toMatchObject({
      aps: { alert: { title: "Arc", body: "Test notification" } },
      kind: "test",
    });
  });

  it("says a provider is not configured, and that a send threw, as results and not as failures", async () => {
    const { service, state } = world();
    state.registrations = [phone("iphone"), phone("iphone", { kind: "fcm", appId: "playerone.sidekick", token: "f" })];
    state.apnsConfigured = false;
    state.answer = async () => {
      throw new Error("connect ETIMEDOUT");
    };
    expect(await service.sendTest("iphone")).toEqual([
      { kind: "apns", appId: "playerone.sidekick", ok: false, reason: "not-configured" },
      { kind: "fcm", appId: "playerone.sidekick", ok: false, reason: "connect ETIMEDOUT" },
    ]);
  });

  it("answers an empty list for a device that registered nothing", async () => {
    const { service } = world();
    expect(await service.sendTest("a-browser")).toEqual([]);
  });
});
