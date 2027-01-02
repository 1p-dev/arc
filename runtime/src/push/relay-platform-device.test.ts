import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approveDevicePairing,
  bindPairedDeviceToPlatformDevice,
  getPairedDevice,
  markDevicePairingConnected,
  requestDevicePairing,
} from "../infra/device-pairing.js";
import { resolvePairingPaths } from "../infra/pairing-files.js";
import {
  listLiveActivityRegistrations,
  registerLiveActivityToken,
  removeLiveActivityTokens,
} from "../infra/push-live-activities.js";
import {
  listPushRegistrations,
  peekRunPushTargets,
  prunePushToken,
  registerPushToken,
} from "../infra/push-registrations.js";
import { listVoipTokens, pruneVoipToken, registerVoipToken } from "../infra/push-voip-tokens.js";
import { createIncomingCalls } from "./incoming-call.js";
import { createPushOutbox } from "./outbox.js";
import { createPushProviders } from "./providers.js";
import { createRunPushService, RUN_PUSH_START_AFTER_MS, type RunPushChatFacts } from "./run-push.js";
import { createPushService } from "./service.js";

const CHAT = "agent:main:webchat:6f0c2d5e";
const NOW_MS = 1_700_000_000_000;
const RELAY_ORIGIN = "https://relay.example.test";
const RELAY_ENV = {
  PLAYER_ONE_APNS_RELAY_BASE_URL: RELAY_ORIGIN,
  PLAYER_ONE_FCM_RELAY_BASE_URL: RELAY_ORIGIN,
} as NodeJS.ProcessEnv;

const gatewayIdentity = (() => {
  const { privateKey } = generateKeyPairSync("ed25519");
  return {
    deviceId: "gateway-device",
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
})();

const relayToken = async () => "push-audience-token"; // secret-scan-ok: synthetic test token

const CHAT_FACTS: RunPushChatFacts = {
  chatKind: "chat",
  agentName: "Ready",
  onChannel: false,
  startedElsewhere: false,
  voiceCallLive: false,
  harness: false,
  title: "Status update",
};

type RelayCall = {
  path: string;
  body: Record<string, unknown>;
  deviceId: string | undefined;
  status: number;
};

type ProviderGoneAnswer = { status: number; reason?: string };

/**
 * Stand-in push relay matching the platform contract: answers 410 with the configured
 * device refusal when the request names an ended platform device, 503 when unavailable,
 * an optional provider-gone error (Apple Unregistered/BadDeviceToken or Google UNREGISTERED),
 * and 200 when no device is named or the named device is still active.
 */
function createStandInRelay(opts: {
  endedDevices?: Iterable<string>;
  refusalReason?: "device-ended" | "no-access" | "unknown-device";
  unavailable?: boolean;
  providerGone?: ProviderGoneAnswer;
}) {
  const ended = new Set(opts.endedDevices ?? []);
  const calls: RelayCall[] = [];
  let unavailable = opts.unavailable === true;
  let refusalReason = opts.refusalReason ?? "device-ended";
  let providerGone = opts.providerGone;

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url).pathname;
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
    const deviceId = typeof body.deviceId === "string" ? body.deviceId : undefined;

    if (unavailable) {
      calls.push({ path, body, deviceId, status: 503 });
      return new Response(JSON.stringify({ ok: false, status: 503, reason: "unavailable" }), { status: 503 });
    }
    if (providerGone) {
      calls.push({ path, body, deviceId, status: providerGone.status });
      return new Response(
        JSON.stringify({
          ok: false,
          status: providerGone.status,
          ...(providerGone.reason !== undefined ? { reason: providerGone.reason } : {}),
        }),
        { status: providerGone.status },
      );
    }
    if (deviceId && ended.has(deviceId)) {
      calls.push({ path, body, deviceId, status: 410 });
      return new Response(JSON.stringify({ ok: false, status: 410, reason: refusalReason }), { status: 410 });
    }
    calls.push({ path, body, deviceId, status: 200 });
    const okBody =
      path === "/v1/push/fcm/send"
        ? { ok: true, status: 200, messageName: `m-${calls.length}` }
        : { ok: true, status: 200, apnsId: `a-${calls.length}` };
    return new Response(JSON.stringify(okBody), { status: 200 });
  }) as typeof fetch;

  return {
    calls,
    ended,
    setUnavailable: (next: boolean) => {
      unavailable = next;
    },
    setRefusalReason: (next: "device-ended" | "no-access" | "unknown-device") => {
      refusalReason = next;
    },
    setProviderGone: (next: ProviderGoneAnswer | undefined) => {
      providerGone = next;
    },
    fetchImpl,
  };
}

let baseDir = "";
let previousStateDir: string | undefined;
let outboxCounter = 0;

async function pairDevice(params: {
  deviceId: string;
  platformDeviceId?: string;
  subject?: string;
  signInMethod?: "platform-token" | "phone-qr" | "password";
}) {
  const req = await requestDevicePairing(
    {
      deviceId: params.deviceId,
      publicKey: `public-key-${params.deviceId}`,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      clientId: "player-one-ios",
      platform: "ios",
    },
    baseDir,
  );
  await approveDevicePairing(
    req.request.requestId,
    params.signInMethod ? { signInMethod: params.signInMethod, replaceSignInMethod: true } : {},
    baseDir,
  );
  if (params.platformDeviceId) {
    await bindPairedDeviceToPlatformDevice(
      params.deviceId,
      { deviceId: params.platformDeviceId, subject: params.subject ?? "person-1" },
      baseDir,
    );
    await markDevicePairingConnected(params.deviceId, NOW_MS, baseDir, {
      signedInUserId: params.subject ?? "person-1",
      signInMethod: params.signInMethod ?? "platform-token",
    });
  }
}

function buildServices(fetchImpl: typeof fetch) {
  outboxCounter += 1;
  const log = { info: vi.fn(), warn: vi.fn() };
  const providers = createPushProviders({
    env: RELAY_ENV,
    fetchImpl,
    gatewayIdentity,
    relayToken,
  });
  const outbox = createPushOutbox({ log, gateKey: `relay-platform-device-msg-${outboxCounter}` });
  const runOutbox = createPushOutbox({ log, gateKey: `relay-platform-device-run-${outboxCounter}` });
  const service = createPushService({
    listRegistrations: async () => await listPushRegistrations(baseDir),
    listLiveActivities: async () => await listLiveActivityRegistrations({ now: NOW_MS, baseDir }),
    pruneToken: async ({ token, kind }) => await prunePushToken({ token, kind, baseDir }),
    providers,
    outbox,
    unreadChatCount: () => 1,
    instanceOrigin: () => "https://arc.example.test",
    allowPreviews: () => false,
    now: () => NOW_MS,
    log,
  });
  const calls = createIncomingCalls({
    listRegistrations: async () => await listPushRegistrations(baseDir),
    listVoipTokens: async () => await listVoipTokens(baseDir),
    pruneToken: async ({ token, kind }) => await prunePushToken({ token, kind, baseDir }),
    pruneVoipToken: async (token) => await pruneVoipToken({ token, baseDir }), // secret-scan-ok: parameter forwarding
    providers,
    agentName: () => "Ready",
    agentIdOf: () => "main",
    writeToChat: async () => true,
    instanceOrigin: () => "https://arc.example.test",
    allowPreviews: () => false,
    now: () => NOW_MS,
    newCallId: () => "call-1",
    log,
  });
  let nowMs = NOW_MS;
  const timers: Array<{ at: number; fn: () => void }> = [];
  const runs = createRunPushService({
    targets: () => peekRunPushTargets(baseDir),
    listLiveActivities: async () => await listLiveActivityRegistrations({ now: nowMs, baseDir }),
    removeLiveActivities: async (match) => await removeLiveActivityTokens({ match, now: nowMs, baseDir }),
    listRegistrations: async () => await listPushRegistrations(baseDir),
    pruneToken: async ({ token, kind }) => await prunePushToken({ token, kind, baseDir }),
    providers,
    outbox: runOutbox,
    chatFacts: () => CHAT_FACTS,
    chatViewers: () => [],
    connectedDevices: () => new Set(),
    instanceOrigin: () => "https://arc.example.test",
    allowPreviews: () => false,
    phoneTakesAlerts: () => true,
    now: () => nowMs,
    setTimer: (fn, ms) => {
      const entry = { at: nowMs + ms, fn };
      timers.push(entry);
      return entry;
    },
    clearTimer: (timer) => {
      const idx = timers.indexOf(timer as { at: number; fn: () => void });
      if (idx >= 0) {
        timers.splice(idx, 1);
      }
    },
    log,
  });
  const advanceRunClock = async (ms: number) => {
    nowMs += ms;
    const due = timers.filter((entry) => entry.at <= nowMs);
    for (const entry of due) {
      const idx = timers.indexOf(entry);
      if (idx >= 0) {
        timers.splice(idx, 1);
      }
      entry.fn();
    }
    await runOutbox.settled();
  };
  return { service, calls, runs, outbox, runOutbox, advanceRunClock, log, now: () => nowMs };
}

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "player-one-relay-platform-device-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = baseDir;
});

afterEach(async () => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  await rm(baseDir, { recursive: true, force: true });
});

describe("relayed sends name the phone's platform device from its pairing record at send time", () => {
  it("ordinary messages: refuses pre-existing iPhone and Android registrations on 410, keeps rows, and delivers once signed in again under a new platform device", async () => {
    await pairDevice({ deviceId: "arc-iphone-1", platformDeviceId: "plat-iphone-1" });
    await pairDevice({ deviceId: "arc-android-1", platformDeviceId: "plat-android-1" });

    // Pre-repair registrations: stored with no platformDeviceId, and the phones never re-register.
    await registerPushToken({
      deviceId: "arc-iphone-1",
      userId: "person-1",
      token: "aa".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });
    await registerPushToken({
      deviceId: "arc-android-1",
      userId: "person-1",
      token: `fcm-${"a".repeat(40)}`, // secret-scan-ok: synthetic test token
      kind: "fcm",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });

    const relay = createStandInRelay({ endedDevices: ["plat-iphone-1", "plat-android-1"] });
    const { service, outbox } = buildServices(relay.fetchImpl);

    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();

    expect(relay.calls).toHaveLength(2);
    expect(relay.calls.find((call) => call.path === "/v1/push/send")).toMatchObject({
      deviceId: "plat-iphone-1",
      status: 410,
    });
    expect(relay.calls.find((call) => call.path === "/v1/push/fcm/send")).toMatchObject({
      deviceId: "plat-android-1",
      status: 410,
    });
    // Rows stay so signing in again works without a new push.register.
    expect(await listPushRegistrations(baseDir)).toHaveLength(2);

    // Same Arc devices bind to new platform devices with no new push.register.
    await bindPairedDeviceToPlatformDevice("arc-iphone-1", { deviceId: "plat-iphone-2", subject: "person-1" }, baseDir);
    await bindPairedDeviceToPlatformDevice(
      "arc-android-1",
      { deviceId: "plat-android-2", subject: "person-1" },
      baseDir,
    );

    relay.calls.length = 0;
    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();

    expect(relay.calls).toHaveLength(2);
    expect(relay.calls.find((call) => call.path === "/v1/push/send")).toMatchObject({
      deviceId: "plat-iphone-2",
      status: 200,
    });
    expect(relay.calls.find((call) => call.path === "/v1/push/fcm/send")).toMatchObject({
      deviceId: "plat-android-2",
      status: 200,
    });
  });

  it("refusing one phone finishes once without retrying and does not hold up or fail sends to an active phone", async () => {
    await pairDevice({ deviceId: "arc-removed", platformDeviceId: "plat-removed" });
    await pairDevice({ deviceId: "arc-active", platformDeviceId: "plat-active" });

    await registerPushToken({
      deviceId: "arc-removed",
      userId: "person-1",
      token: "12".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });
    await registerPushToken({
      deviceId: "arc-active",
      userId: "person-1",
      token: `fcm-${"g".repeat(40)}`, // secret-scan-ok: synthetic test token
      kind: "fcm",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });

    const relay = createStandInRelay({ endedDevices: ["plat-removed"] });
    const { service, outbox } = buildServices(relay.fetchImpl);

    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();

    expect(relay.calls).toHaveLength(2);
    expect(relay.calls.filter((call) => call.deviceId === "plat-removed")).toHaveLength(1);
    expect(relay.calls.find((call) => call.deviceId === "plat-removed")?.status).toBe(410);
    expect(relay.calls.find((call) => call.deviceId === "plat-active")?.status).toBe(200);
    expect(outbox.counters()).toEqual({ done: 1, failed: 0, timedOut: 0, dropped: 0 });
    expect(await listPushRegistrations(baseDir)).toHaveLength(2);
  });

  it("incoming calls: refuses pre-existing iPhone VoIP and Android FCM registrations on 410, keeps rows, and rings once bound to a new platform device", async () => {
    // This stand-in accepts pushType "voip" so the test can verify Arc names deviceId on relayed VoIP sends.
    await pairDevice({ deviceId: "arc-iphone-1", platformDeviceId: "plat-iphone-1" });
    await pairDevice({ deviceId: "arc-android-1", platformDeviceId: "plat-android-1" });

    await registerPushToken({
      deviceId: "arc-iphone-1",
      userId: "person-1",
      token: "aa".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });
    await registerVoipToken({
      deviceId: "arc-iphone-1",
      userId: "person-1",
      token: "bb".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });
    await registerPushToken({
      deviceId: "arc-android-1",
      userId: "person-1",
      token: `fcm-${"b".repeat(40)}`, // secret-scan-ok: synthetic test token
      kind: "fcm",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });

    const relay = createStandInRelay({ endedDevices: ["plat-iphone-1", "plat-android-1"] });
    const { calls } = buildServices(relay.fetchImpl);

    const first = await calls.ring({ itemId: "item-1", chatId: CHAT, reason: "Needs approval" });
    expect(first).toMatchObject({ ok: true, phones: 2, rung: 0 });

    const voipCall = relay.calls.find((call) => call.path === "/v1/push/send");
    expect(voipCall?.deviceId).toBe("plat-iphone-1");
    expect(voipCall?.body).toMatchObject({ pushType: "voip", topic: "playerone.sidekick.voip" });
    expect(relay.calls.find((call) => call.path === "/v1/push/fcm/send")?.deviceId).toBe("plat-android-1");

    expect(await listVoipTokens(baseDir)).toHaveLength(1);
    expect((await listPushRegistrations(baseDir)).filter((row) => row.kind === "fcm")).toHaveLength(1);

    // Same Arc devices re-sign in with new platform devices, no new push.register.
    await bindPairedDeviceToPlatformDevice("arc-iphone-1", { deviceId: "plat-iphone-2", subject: "person-1" }, baseDir);
    await bindPairedDeviceToPlatformDevice(
      "arc-android-1",
      { deviceId: "plat-android-2", subject: "person-1" },
      baseDir,
    );

    relay.calls.length = 0;
    const second = await calls.ring({ itemId: "item-2", chatId: CHAT, reason: "Needs approval" });
    expect(second).toMatchObject({ ok: true, phones: 2, rung: 2 });
    expect(relay.calls.find((call) => call.path === "/v1/push/send")).toMatchObject({
      deviceId: "plat-iphone-2",
      status: 200,
    });
    expect(relay.calls.find((call) => call.path === "/v1/push/fcm/send")).toMatchObject({
      deviceId: "plat-android-2",
      status: 200,
    });
  });

  it("run status (push-to-start, Live Activity and Android FCM): refuses on 410, keeps rows, and delivers once signed in again under a new platform device", async () => {
    await pairDevice({ deviceId: "arc-iphone-start", platformDeviceId: "plat-iphone-start-1" });
    await pairDevice({ deviceId: "arc-iphone-act", platformDeviceId: "plat-iphone-act-1" });
    await pairDevice({ deviceId: "arc-android-1", platformDeviceId: "plat-android-1" });

    // Pre-repair tokens: none stored platformDeviceId.
    await registerLiveActivityToken({
      deviceId: "arc-iphone-start",
      userId: "person-1",
      token: "cc".repeat(40), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      accountId: "acct-1",
      now: NOW_MS,
      baseDir,
    });
    await registerLiveActivityToken({
      deviceId: "arc-iphone-act",
      userId: "person-1",
      token: "dd".repeat(40), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      chatId: CHAT,
      now: NOW_MS,
      baseDir,
    });
    await registerPushToken({
      deviceId: "arc-android-1",
      userId: "person-1",
      token: `fcm-${"c".repeat(40)}`, // secret-scan-ok: synthetic test token
      kind: "fcm",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });

    const relay = createStandInRelay({
      endedDevices: ["plat-iphone-start-1", "plat-iphone-act-1", "plat-android-1"],
    });
    const { runs, advanceRunClock, now } = buildServices(relay.fetchImpl);

    runs.progress({ type: "start", chatId: CHAT, runId: "run-1", startedAtMs: NOW_MS });
    await advanceRunClock(RUN_PUSH_START_AFTER_MS);
    runs.progress({ type: "end", chatId: CHAT, runId: "run-1", outcome: "done" });
    await advanceRunClock(0);

    const apnsCalls = relay.calls.filter((call) => call.path === "/v1/push/send");
    expect(new Set(apnsCalls.map((call) => call.deviceId))).toEqual(
      new Set(["plat-iphone-act-1", "plat-iphone-start-1"]),
    );
    expect(apnsCalls.every((call) => call.status === 410)).toBe(true);
    for (const call of apnsCalls) {
      expect(call.body).toMatchObject({
        pushType: "liveactivity",
        topic: "playerone.sidekick.push-type.liveactivity",
      });
    }
    expect(relay.calls.filter((call) => call.path === "/v1/push/fcm/send").every((c) => c.status === 410)).toBe(true);

    // Every token stays on disk for the next sign-in.
    expect(await listLiveActivityRegistrations({ now: now(), baseDir })).toHaveLength(2);
    expect(await listPushRegistrations(baseDir)).toHaveLength(1);

    // Same Arc devices re-sign in with new platform devices, no new push.register.
    await bindPairedDeviceToPlatformDevice(
      "arc-iphone-start",
      { deviceId: "plat-iphone-start-2", subject: "person-1" },
      baseDir,
    );
    await bindPairedDeviceToPlatformDevice(
      "arc-iphone-act",
      { deviceId: "plat-iphone-act-2", subject: "person-1" },
      baseDir,
    );
    await bindPairedDeviceToPlatformDevice(
      "arc-android-1",
      { deviceId: "plat-android-2", subject: "person-1" },
      baseDir,
    );

    relay.calls.length = 0;
    runs.progress({ type: "start", chatId: CHAT, runId: "run-2", startedAtMs: now() });
    await advanceRunClock(RUN_PUSH_START_AFTER_MS);

    const nextApns = relay.calls.filter((call) => call.path === "/v1/push/send");
    expect(nextApns.map((call) => call.deviceId).toSorted((a, b) => (a ?? "").localeCompare(b ?? ""))).toEqual([
      "plat-iphone-act-2",
      "plat-iphone-start-2",
    ]);
    expect(nextApns.every((call) => call.status === 200)).toBe(true);
    expect(relay.calls.find((call) => call.path === "/v1/push/fcm/send")).toMatchObject({
      deviceId: "plat-android-2",
      status: 200,
    });
  });

  it("no-access followed by regained access under the same platform device delivers messages, Android and push-to-start without re-registering", async () => {
    await pairDevice({ deviceId: "arc-iphone-1", platformDeviceId: "plat-same-iphone" });
    await pairDevice({ deviceId: "arc-android-1", platformDeviceId: "plat-same-android" });

    await registerPushToken({
      deviceId: "arc-iphone-1",
      userId: "person-1",
      token: "99".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });
    await registerLiveActivityToken({
      deviceId: "arc-iphone-1",
      userId: "person-1",
      token: "88".repeat(40), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      accountId: "acct-1",
      now: NOW_MS,
      baseDir,
    });
    await registerPushToken({
      deviceId: "arc-android-1",
      userId: "person-1",
      token: `fcm-${"h".repeat(40)}`, // secret-scan-ok: synthetic test token
      kind: "fcm",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });

    const relay = createStandInRelay({
      endedDevices: ["plat-same-iphone", "plat-same-android"],
      refusalReason: "no-access",
    });
    const { service, runs, outbox, advanceRunClock, now } = buildServices(relay.fetchImpl);

    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();
    runs.progress({ type: "start", chatId: CHAT, runId: "run-1", startedAtMs: NOW_MS });
    await advanceRunClock(RUN_PUSH_START_AFTER_MS);
    runs.progress({ type: "end", chatId: CHAT, runId: "run-1", outcome: "done" });
    await advanceRunClock(0);

    expect(relay.calls.every((call) => call.status === 410)).toBe(true);
    expect(await listPushRegistrations(baseDir)).toHaveLength(2);
    expect(await listLiveActivityRegistrations({ now: now(), baseDir })).toHaveLength(1);

    // Access is given back under the exact same platform device ids, with no new push.register.
    relay.ended.clear();
    relay.calls.length = 0;

    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();
    runs.progress({ type: "start", chatId: CHAT, runId: "run-2", startedAtMs: now() });
    await advanceRunClock(RUN_PUSH_START_AFTER_MS);

    expect(relay.calls).toHaveLength(4);
    expect(relay.calls.every((call) => call.status === 200)).toBe(true);
    expect(
      relay.calls.some(
        (call) =>
          call.path === "/v1/push/send" && call.deviceId === "plat-same-iphone" && call.body.pushType === "alert",
      ),
    ).toBe(true);
    expect(
      relay.calls.some(
        (call) =>
          call.path === "/v1/push/send" &&
          call.deviceId === "plat-same-iphone" &&
          call.body.pushType === "liveactivity",
      ),
    ).toBe(true);
    expect(
      relay.calls.filter((call) => call.path === "/v1/push/fcm/send" && call.deviceId === "plat-same-android"),
    ).toHaveLength(2);
  });

  it.each(["device-ended", "no-access", "unknown-device"] as const)(
    "keeps iPhone (own, VoIP, Live Activity) and Android rows on relay 410 %s",
    async (reason) => {
      await pairDevice({ deviceId: "arc-iphone-1", platformDeviceId: "plat-iphone-1" });
      await pairDevice({ deviceId: "arc-android-1", platformDeviceId: "plat-android-1" });

      await registerPushToken({
        deviceId: "arc-iphone-1",
        userId: "person-1",
        token: "77".repeat(32), // secret-scan-ok: synthetic test token
        kind: "apns",
        appId: "playerone.sidekick",
        now: NOW_MS,
        baseDir,
      });
      await registerVoipToken({
        deviceId: "arc-iphone-1",
        userId: "person-1",
        token: "78".repeat(32), // secret-scan-ok: synthetic test token
        kind: "apns",
        appId: "playerone.sidekick",
        now: NOW_MS,
        baseDir,
      });
      await registerLiveActivityToken({
        deviceId: "arc-iphone-1",
        userId: "person-1",
        token: "79".repeat(40), // secret-scan-ok: synthetic test token
        kind: "apns",
        appId: "playerone.sidekick",
        chatId: CHAT,
        now: NOW_MS,
        baseDir,
      });
      await registerPushToken({
        deviceId: "arc-android-1",
        userId: "person-1",
        token: `fcm-${"i".repeat(40)}`, // secret-scan-ok: synthetic test token
        kind: "fcm",
        appId: "playerone.sidekick",
        now: NOW_MS,
        baseDir,
      });

      const relay = createStandInRelay({
        endedDevices: ["plat-iphone-1", "plat-android-1"],
        refusalReason: reason,
      });
      const { service, calls, runs, outbox, advanceRunClock, now } = buildServices(relay.fetchImpl);

      await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
      await outbox.settled();
      await calls.ring({ itemId: "item-1", chatId: CHAT, reason: "Needs approval" });
      runs.progress({ type: "start", chatId: CHAT, runId: "run-1", startedAtMs: NOW_MS });
      await advanceRunClock(RUN_PUSH_START_AFTER_MS);

      expect(relay.calls.length).toBeGreaterThanOrEqual(6);
      expect(relay.calls.every((call) => call.status === 410)).toBe(true);
      expect(await listPushRegistrations(baseDir)).toHaveLength(2);
      expect(await listVoipTokens(baseDir)).toHaveLength(1);
      expect(await listLiveActivityRegistrations({ now: now(), baseDir })).toHaveLength(1);
    },
  );

  it("still deletes iPhone and Android rows when Apple or Google answers gone through the relay", async () => {
    await pairDevice({ deviceId: "arc-iphone-1", platformDeviceId: "plat-iphone-1" });
    await pairDevice({ deviceId: "arc-android-1", platformDeviceId: "plat-android-1" });

    await registerPushToken({
      deviceId: "arc-iphone-1",
      userId: "person-1",
      token: "a1".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });
    await registerVoipToken({
      deviceId: "arc-iphone-1",
      userId: "person-1",
      token: "a2".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });
    await registerLiveActivityToken({
      deviceId: "arc-iphone-1",
      userId: "person-1",
      token: "a3".repeat(40), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      chatId: CHAT,
      now: NOW_MS,
      baseDir,
    });
    await registerPushToken({
      deviceId: "arc-android-1",
      userId: "person-1",
      token: `fcm-${"j".repeat(40)}`, // secret-scan-ok: synthetic test token
      kind: "fcm",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });

    const relay = createStandInRelay({ providerGone: { status: 410, reason: "Unregistered" } });
    const { service, calls, runs, outbox, advanceRunClock, now } = buildServices(relay.fetchImpl);

    // Apple 410 Unregistered through the relay deletes iPhone's own, VoIP and Live Activity rows.
    await calls.ring({ itemId: "item-1", chatId: CHAT, reason: "Needs approval" });
    runs.progress({ type: "start", chatId: CHAT, runId: "run-1", startedAtMs: NOW_MS });
    await advanceRunClock(RUN_PUSH_START_AFTER_MS);
    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();

    expect(await listVoipTokens(baseDir)).toEqual([]);
    expect(await listLiveActivityRegistrations({ now: now(), baseDir })).toEqual([]);
    expect((await listPushRegistrations(baseDir)).map((row) => row.deviceId)).toEqual(["arc-android-1"]);

    // Google 404 UNREGISTERED through the relay deletes Android's row.
    relay.setProviderGone({ status: 404, reason: "UNREGISTERED" });
    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();

    expect(await listPushRegistrations(baseDir)).toEqual([]);
  });

  it("keeps notifications working for an active platform phone and a locally paired phone", async () => {
    await pairDevice({ deviceId: "arc-active-platform", platformDeviceId: "plat-active-1" });
    await pairDevice({ deviceId: "arc-local-paired", signInMethod: "phone-qr" });

    await registerPushToken({
      deviceId: "arc-active-platform",
      userId: "person-1",
      token: "ee".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });
    await registerPushToken({
      deviceId: "arc-local-paired",
      userId: "person-1",
      token: `fcm-${"d".repeat(40)}`, // secret-scan-ok: synthetic test token
      kind: "fcm",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });

    const relay = createStandInRelay({ endedDevices: ["plat-other-ended"] });
    const { service, outbox } = buildServices(relay.fetchImpl);

    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();

    expect(relay.calls.find((call) => call.path === "/v1/push/send")?.deviceId).toBe("plat-active-1");
    expect(relay.calls.find((call) => call.path === "/v1/push/fcm/send")?.body).not.toHaveProperty("deviceId");
    expect(await listPushRegistrations(baseDir)).toHaveLength(2);
  });

  it("prefers the pairing record over the registration's own platformDeviceId when they differ", async () => {
    await pairDevice({ deviceId: "arc-mismatch", platformDeviceId: "plat-from-record" });
    await pairDevice({ deviceId: "arc-local-with-stale-reg", signInMethod: "password" });

    await registerPushToken({
      deviceId: "arc-mismatch",
      userId: "person-1",
      token: "11".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      platformDeviceId: "plat-from-phone-still-alive",
      now: NOW_MS,
      baseDir,
    });
    await registerPushToken({
      deviceId: "arc-local-with-stale-reg",
      userId: "person-1",
      token: `fcm-${"e".repeat(40)}`, // secret-scan-ok: synthetic test token
      kind: "fcm",
      appId: "playerone.sidekick",
      platformDeviceId: "plat-ended-stale",
      now: NOW_MS,
      baseDir,
    });

    const relay = createStandInRelay({ endedDevices: ["plat-from-record", "plat-ended-stale"] });
    const { service, outbox } = buildServices(relay.fetchImpl);

    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();

    // Record wins for arc-mismatch: sent plat-from-record (410) instead of plat-from-phone-still-alive.
    expect(relay.calls.find((call) => call.path === "/v1/push/send")).toMatchObject({
      deviceId: "plat-from-record",
      status: 410,
    });
    // Record wins for arc-local-with-stale-reg: no platformSignIn on record -> omitted deviceId -> 200.
    const fcmCall = relay.calls.find((call) => call.path === "/v1/push/fcm/send");
    expect(fcmCall?.status).toBe(200);
    expect(fcmCall?.body).not.toHaveProperty("deviceId");
  });

  it("handles a phone signed in both ways at different times without clearing its stored platformSignIn", async () => {
    await pairDevice({ deviceId: "arc-switched", platformDeviceId: "plat-old-1" });
    await registerPushToken({
      deviceId: "arc-switched",
      userId: "person-1",
      token: "22".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      platformDeviceId: "plat-old-1",
      now: NOW_MS,
      baseDir,
    });

    const relay = createStandInRelay({ endedDevices: ["plat-old-1"] });
    const { service, outbox } = buildServices(relay.fetchImpl);

    // 1. Signed in with Player One: names plat-old-1 (410, row stays).
    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();
    expect(relay.calls[0]).toMatchObject({ deviceId: "plat-old-1", status: 410 });

    // 2. Switched to QR sign-in: signInMethod updates to phone-qr while platformSignIn stays on the record;
    //    relayed sends name no platform device and arrive.
    await markDevicePairingConnected("arc-switched", NOW_MS + 1000, baseDir, {
      signedInUserId: "person-1",
      signInMethod: "phone-qr",
    });
    expect((await getPairedDevice("arc-switched", baseDir))?.platformSignIn?.deviceId).toBe("plat-old-1");

    relay.calls.length = 0;
    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();
    expect(relay.calls[0]?.status).toBe(200);
    expect(relay.calls[0]?.body).not.toHaveProperty("deviceId");

    // 3. Signed back in with Player One under a new platform device: names plat-new-2 and arrives.
    await bindPairedDeviceToPlatformDevice("arc-switched", { deviceId: "plat-new-2", subject: "person-1" }, baseDir);
    await markDevicePairingConnected("arc-switched", NOW_MS + 2000, baseDir, {
      signedInUserId: "person-1",
      signInMethod: "platform-token",
    });

    relay.calls.length = 0;
    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();
    expect(relay.calls[0]).toMatchObject({ deviceId: "plat-new-2", status: 200 });
  });

  it("falls back to the registration's own platformDeviceId when no pairing record is found or paired.json cannot be read", async () => {
    await registerPushToken({
      deviceId: "arc-unpaired",
      userId: "person-1",
      token: "33".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      platformDeviceId: "plat-from-reg",
      now: NOW_MS,
      baseDir,
    });

    const relay = createStandInRelay({});
    const { service, outbox } = buildServices(relay.fetchImpl);

    // No pairing record on disk at all.
    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();
    expect(relay.calls[0]).toMatchObject({ deviceId: "plat-from-reg", status: 200 });

    // Unreadable paired.json (getPairedDevice returns null as today -> same fallback).
    await writeFile(resolvePairingPaths(baseDir, "devices").pairedPath, "{not-valid-json");
    relay.calls.length = 0;
    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();
    expect(relay.calls[0]).toMatchObject({ deviceId: "plat-from-reg", status: 200 });
  });

  it("does not drop any token when the relay answers 503 unavailable", async () => {
    await pairDevice({ deviceId: "arc-iphone-1", platformDeviceId: "plat-iphone-1" });
    await pairDevice({ deviceId: "arc-android-1", platformDeviceId: "plat-android-1" });

    await registerPushToken({
      deviceId: "arc-iphone-1",
      userId: "person-1",
      token: "44".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });
    await registerVoipToken({
      deviceId: "arc-iphone-1",
      userId: "person-1",
      token: "55".repeat(32), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });
    await registerLiveActivityToken({
      deviceId: "arc-iphone-1",
      userId: "person-1",
      token: "66".repeat(40), // secret-scan-ok: synthetic test token
      kind: "apns",
      appId: "playerone.sidekick",
      chatId: CHAT,
      now: NOW_MS,
      baseDir,
    });
    await registerPushToken({
      deviceId: "arc-android-1",
      userId: "person-1",
      token: `fcm-${"f".repeat(40)}`, // secret-scan-ok: synthetic test token
      kind: "fcm",
      appId: "playerone.sidekick",
      now: NOW_MS,
      baseDir,
    });

    const relay = createStandInRelay({ unavailable: true });
    const { service, calls, runs, outbox, advanceRunClock, now } = buildServices(relay.fetchImpl);

    await service.operatorRequest({ kind: "reply", level: "normal", title: "Ready", chatId: CHAT });
    await outbox.settled();
    await calls.ring({ itemId: "item-1", chatId: CHAT, reason: "Needs approval" });
    runs.progress({ type: "start", chatId: CHAT, runId: "run-1", startedAtMs: NOW_MS });
    await advanceRunClock(RUN_PUSH_START_AFTER_MS);

    expect(relay.calls.length).toBeGreaterThanOrEqual(6);
    expect(relay.calls.every((call) => call.deviceId === "plat-iphone-1" || call.deviceId === "plat-android-1")).toBe(
      true,
    );
    expect(await listPushRegistrations(baseDir)).toHaveLength(2);
    expect(await listVoipTokens(baseDir)).toHaveLength(1);
    expect(await listLiveActivityRegistrations({ now: now(), baseDir })).toHaveLength(1);
  });
});
