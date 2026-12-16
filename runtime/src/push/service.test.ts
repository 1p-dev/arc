import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PushRegistration } from "../infra/push-registrations.js";
import { type BuiltPushMessage, pushChatRef } from "./notification.js";
import { createPushOutbox } from "./outbox.js";
import type { PushProviders, PushSendOutcome, PushSendTarget } from "./providers.js";
import { createPushService, type OperatorPushRequest, type PushService } from "./service.js";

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
    activities: [] as Array<Pick<PushRegistration, "deviceId" | "kind">>,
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
    listLiveActivities: async () => state.activities,
    pruneToken: async (registration) => {
      pruned.push({ token: registration.token, kind: registration.kind }); // secret-scan-ok: a made-up value for the test
      state.registrations = state.registrations.filter((row) => row.token !== registration.token);
      return true;
    },
    providers,
    outbox,
    unreadChatCount: () => state.unread,
    instanceOrigin: () => "https://arc.example.com",
    allowPreviews: () => state.allowPreviews,
    now: () => state.nowMs,
    log: { info, warn },
  });
  return { state, sent, pruned, info, warn, outbox, service };
}

let worldCount = 0;

function replyPush(overrides: Partial<OperatorPushRequest> = {}): OperatorPushRequest {
  return {
    kind: "reply",
    level: "normal",
    title: "Ready",
    chatId: CHAT,
    previewSource: "The build is green.",
    ...overrides,
  };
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

describe("phone-only reply path is gone (N-10)", () => {
  it("exposes no separate replyFinished method on PushService", () => {
    const { service } = world();
    expect("replyFinished" in service).toBe(false);
  });
});

describe("routed reply notifications through operatorRequest", () => {
  it("announces a reply to the phone with the agent's name, a fixed line, the chat and the unread count", async () => {
    const { service, sent, outbox } = world();
    expect(await service.operatorRequest(replyPush())).toBe(true);
    await outbox.settled();

    expect(sent).toHaveLength(1);
    expect(apnsPayloadOf(sent[0])).toEqual({
      aps: {
        alert: { title: "Ready", body: "New message" },
        sound: "default",
        "interruption-level": "active",
        "thread-id": pushChatRef(REF_KEY, CHAT),
        badge: 2,
        category: "reply",
        "content-available": 1,
      },
      instance: "https://arc.example.com",
      chatRef: pushChatRef(REF_KEY, CHAT),
      kind: "reply",
      level: "normal",
    });
  });

  it("quotes its first line only for a phone that asked, on an instance that allows it", async () => {
    const { service, sent, outbox, state } = world();
    state.allowPreviews = true;
    state.registrations = [phone("asked", { preview: true }), phone("did-not-ask", { token: "other-token" })];
    await service.operatorRequest(replyPush({ previewSource: "**Done**: the build is green.\nDetails follow." }));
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

  it("replaces an earlier reply in the same chat via the same collapse id", async () => {
    const { service, sent, outbox } = world();
    await service.operatorRequest(replyPush());
    await service.operatorRequest(replyPush({ previewSource: "And the tests pass." }));
    await outbox.settled();
    expect(sent).toHaveLength(2);
    const ids = sent.map((entry) => (entry.message.family === "apns" ? entry.message.collapseId : ""));
    expect(ids[0]).toBe(ids[1]);
  });

  it("leaves the badge out when the catalogue cannot count, or counts none", async () => {
    for (const unread of [undefined, 0]) {
      const { service, sent, outbox, state } = world();
      state.unread = unread;
      await service.operatorRequest(replyPush());
      await outbox.settled();
      expect(apnsPayloadOf(sent[0]).aps).not.toHaveProperty("badge");
    }
  });
});

describe("a provider that is slow, failing or missing", () => {
  it("never delays the caller: operatorRequest returns while the provider hangs, and is cut off at the deadline", async () => {
    vi.useFakeTimers();
    const { service, sent, outbox, state, warn } = world();
    state.answer = () => new Promise(() => {});

    await service.operatorRequest(replyPush());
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

  it("a provider that throws is counted and logged, and operatorRequest does not throw", async () => {
    const { service, outbox, state, warn } = world();
    state.answer = async () => {
      throw new Error("socket hang up");
    };
    await expect(service.operatorRequest(replyPush())).resolves.toBe(true);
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
    await service.operatorRequest(replyPush());
    await outbox.settled();
    expect(sent.map((entry) => entry.registration.deviceId).toSorted()).toEqual(["android", "iphone"]);
  });

  it("a token the provider calls gone is dropped from the store, and the line that says so names no token", async () => {
    const { service, outbox, state, pruned, warn } = world();
    state.answer = async () => ({ ok: false, transport: "direct", status: 410, reason: "Unregistered", gone: true });
    await service.operatorRequest(replyPush());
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
    await service.operatorRequest(replyPush());
    await outbox.settled();
    expect(pruned).toEqual([]);
    expect(state.registrations).toHaveLength(1);
  });

  it("no provider for a phone's kind: logs once with device and reason, nothing fails, and the other kind still goes", async () => {
    const { service, sent, outbox, state, warn } = world();
    state.registrations = [phone("iphone"), android];
    state.apnsConfigured = false;
    await service.operatorRequest(replyPush());
    await service.operatorRequest(replyPush({ previewSource: "Second reply." }));
    await outbox.settled();
    expect(sent.map((entry) => entry.registration.deviceId)).toEqual(["android", "android"]);
    expect(outbox.counters()).toEqual({ done: 2, failed: 0, timedOut: 0, dropped: 0 });
    const familyOff = warn.mock.calls.filter(([, meta]) => meta?.evt === "push-family-off");
    expect(familyOff).toHaveLength(1);
    expect(familyOff[0]?.[1]).toEqual({
      evt: "push-family-off",
      device: "iphone",
      family: "apns",
      kind: "apns",
      reason: "apns is not configured",
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("iphone-token");
  });

  it("reports per-device push status as not-configured when its family is off, including Live Activity tokens", async () => {
    const { service, state } = world();
    state.registrations = [phone("iphone"), android];
    state.activities = [{ deviceId: "ipad-live", kind: "apns-sandbox" }];
    state.apnsConfigured = false;
    state.fcmConfigured = true;

    const status = await service.devicePushStatus();
    expect(Object.fromEntries(status)).toEqual({
      iphone: "not-configured",
      android: "ready",
      "ipad-live": "not-configured",
    });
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
  it("goes to every registered phone with its question kind, category, interruption-level, and channel", async () => {
    const { service, sent, outbox, state } = world();
    state.registrations = [phone("iphone"), android];
    const queued = await service.operatorRequest({
      requestId: "op_1",
      itemId: "op_1",
      kind: "question",
      level: "normal",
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
        "interruption-level": "active",
        "thread-id": pushChatRef(REF_KEY, CHAT),
        category: "question",
        "content-available": 1,
      },
      instance: "https://arc.example.com",
      chatRef: pushChatRef(REF_KEY, CHAT),
      requestId: "op_1",
      itemId: "op_1",
      kind: "question",
      level: "normal",
      webPath: "/apps/arc/arc-live?entry=op_1",
    });
    const fcm = sent.find((entry) => entry.registration.deviceId === "android")?.message;
    expect(fcm?.family === "fcm" && fcm.message.android).toMatchObject({ notification: { channel_id: "requests" } });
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
    await service.operatorRequest({ requestId: "op_1", kind: "question", title: "Ready" });
    expect(sent).toEqual([]);
    await outbox.settled();
    expect(sent).toHaveLength(1);
  });

  it("forwards approval choice buttons, itemId, level, and privacy-gated reason on urgent requests", async () => {
    const { service, sent, outbox, state } = world();
    state.allowPreviews = true;
    state.registrations = [phone("iphone", { preview: true }), { ...android, preview: true }];

    await service.operatorRequest({
      requestId: "op_2",
      itemId: "op_2",
      kind: "approval",
      level: "urgent",
      reason: "Disk at 99%",
      title: "Ready",
      previewSource: "Prune old build cache?",
      request: { kind: "choice", options: ["Approve", "Hold"] },
    });
    await outbox.settled();

    expect(sent).toHaveLength(2);
    expect(apnsPayloadOf(sent.find((entry) => entry.registration.deviceId === "iphone"))).toMatchObject({
      aps: {
        "interruption-level": "time-sensitive",
        category: "request.op:op_2",
      },
      requestId: "op_2",
      itemId: "op_2",
      kind: "approval",
      level: "urgent",
      reason: "Disk at 99%",
      requestKind: "choice",
      options: JSON.stringify(["Approve", "Hold"]),
    });
    const fcm = sent.find((entry) => entry.registration.deviceId === "android")?.message;
    expect(fcm?.family === "fcm" && fcm.message.android).toMatchObject({ notification: { channel_id: "urgent" } });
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
