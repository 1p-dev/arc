import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ApnsRequestSender } from "../infra/push-apns.js";
import type { PushRegistration } from "../infra/push-registrations.js";
import { buildVoipCallPush } from "./incoming-call.js";
import { buildLiveActivityPush } from "./live-activity.js";
import { buildApnsPushMessage, buildFcmPushMessage, type PushNotification } from "./notification.js";
import { createPushProviders, type PushSender } from "./providers.js";

/** 32 bytes, base64url, as `push.register` hands a phone its key. */
const REF_KEY = Buffer.alloc(32, 7).toString("base64url");

const NOW_MS = 1_700_000_000_000;
const facts = { instanceOrigin: "https://arc.example.com", allowPreviews: false, nowMs: NOW_MS };
const notification: PushNotification = { kind: "reply", title: "Ready", chatId: "agent:main:main" };

const apnsKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();
const fcmKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();
const gatewayIdentity = (() => {
  const { privateKey } = generateKeyPairSync("ed25519");
  return { deviceId: "gateway-device", privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
})();

const APNS_DIRECT_ENV = {
  PLAYER_ONE_APNS_TEAM_ID: "TEAM123456",
  PLAYER_ONE_APNS_KEY_ID: "KEY1234567",
  PLAYER_ONE_APNS_PRIVATE_KEY_P8: apnsKey,
} as NodeJS.ProcessEnv;

const FCM_DIRECT_ENV = {
  PLAYER_ONE_FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
    project_id: "sidekick-test",
    client_email: "push@sidekick-test.iam.gserviceaccount.com", // secret-scan-ok: a made-up value for the test
    private_key: fcmKey,
    token_uri: "https://oauth2.example.test/token",
  }),
} as NodeJS.ProcessEnv;

function iphone(kind: "apns" | "apns-sandbox" = "apns"): PushRegistration {
  return {
    deviceId: "sams-phone",
    userId: "sam",
    token: "ab".repeat(32),
    kind,
    appId: "playerone.sidekick",
    preview: false,
    refKey: REF_KEY,
    createdAtMs: 1,
    updatedAtMs: 2,
  };
}

const android: PushRegistration = {
  deviceId: "alexs-phone",
  userId: "alex",
  token: `fcm-${"t".repeat(120)}`,
  kind: "fcm",
  appId: "playerone.sidekick",
  preview: false,
  refKey: REF_KEY,
  createdAtMs: 1,
  updatedAtMs: 2,
};

async function senderFor(
  providers: ReturnType<typeof createPushProviders>,
  family: "apns" | "fcm",
): Promise<PushSender> {
  const resolution = await providers.resolve(family);
  if (!resolution.ok) {
    throw new Error(`no ${family} sender: ${resolution.error}`);
  }
  return resolution.value;
}

/** The address and the text body of a fetch call, without leaning on how an object prints. */
function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function bodyOf(init: RequestInit | undefined): string {
  return typeof init?.body === "string" ? init.body : "";
}

/** A fetch that answers by URL and records what it was sent. */
function fakeFetch(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: Array<{ url: string; headers: Headers; body: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    calls.push({ url, headers: new Headers(init?.headers), body: bodyOf(init) });
    const route = Object.entries(routes).find(([prefix]) => url.startsWith(prefix))?.[1];
    if (!route) {
      throw new Error(`unexpected request to ${url}`);
    }
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("which way a notification goes", () => {
  it("nothing configured: each family says what to set, and names both ways", async () => {
    const providers = createPushProviders({ env: {} as NodeJS.ProcessEnv });
    const apns = await providers.resolve("apns");
    const fcm = await providers.resolve("fcm");
    expect(apns.ok).toBe(false);
    expect(!apns.ok && apns.error).toContain("PLAYER_ONE_APNS_TEAM_ID");
    expect(!apns.ok && apns.error).toContain("PLAYER_ONE_APNS_RELAY_BASE_URL");
    expect(fcm.ok).toBe(false);
    expect(!fcm.ok && fcm.error).toContain("PLAYER_ONE_FCM_SERVICE_ACCOUNT_JSON");
    expect(!fcm.ok && fcm.error).toContain("PLAYER_ONE_FCM_RELAY_BASE_URL");
  });

  it("a provider credential sends direct, and wins over a relay", async () => {
    const providers = createPushProviders({
      env: {
        ...APNS_DIRECT_ENV,
        ...FCM_DIRECT_ENV,
        PLAYER_ONE_APNS_RELAY_BASE_URL: "https://relay.example.com",
        PLAYER_ONE_FCM_RELAY_BASE_URL: "https://relay.example.com",
      } as NodeJS.ProcessEnv,
    });
    expect((await senderFor(providers, "apns")).transport).toBe("direct");
    expect((await senderFor(providers, "fcm")).transport).toBe("direct");
  });

  it("no credential and a relay address sends through the relay, from the environment or the config", async () => {
    const fromEnv = createPushProviders({
      env: {
        PLAYER_ONE_APNS_RELAY_BASE_URL: "https://relay.example.com",
        PLAYER_ONE_FCM_RELAY_BASE_URL: "https://relay.example.com",
      } as NodeJS.ProcessEnv,
    });
    expect((await senderFor(fromEnv, "apns")).transport).toBe("relay");
    expect((await senderFor(fromEnv, "fcm")).transport).toBe("relay");

    const fromConfig = createPushProviders({
      env: {} as NodeJS.ProcessEnv,
      loadGatewayConfig: () => ({
        push: {
          apns: { relay: { baseUrl: "https://relay.example.com" } },
          fcm: { relay: { baseUrl: "https://relay.example.com" } },
        },
      }),
    });
    expect((await senderFor(fromConfig, "apns")).transport).toBe("relay");
    expect((await senderFor(fromConfig, "fcm")).transport).toBe("relay");
  });
});

describe("APNs, direct", () => {
  function directApns(answer: { status: number; body?: string; apnsId?: string }) {
    const requestSender = vi.fn<ApnsRequestSender>(async () => ({ body: "", ...answer }));
    const providers = createPushProviders({ env: APNS_DIRECT_ENV, apnsRequestSender: requestSender });
    return { requestSender, providers };
  }

  it("goes through the node sender with the app as topic, the collapse id and a day to live", async () => {
    const { requestSender, providers } = directApns({ status: 200, apnsId: "apns-id-1" });
    const registration = iphone();
    const message = buildApnsPushMessage(notification, registration, facts);

    const outcome = await (await senderFor(providers, "apns")).send(registration, message);

    expect(outcome).toEqual({ ok: true, transport: "direct", providerId: "apns-id-1" });
    expect(requestSender).toHaveBeenCalledTimes(1);
    expect(requestSender.mock.calls[0]?.[0]).toMatchObject({
      token: registration.token, // secret-scan-ok: a made-up value for the test
      topic: "playerone.sidekick",
      environment: "production",
      pushType: "alert",
      priority: "10",
      payload: message.payload,
      collapseId: message.collapseId,
      expiresAtSec: Math.floor(NOW_MS / 1000) + 86_400,
    });
    // The provider token Apple checks: three base64url parts, signed with the configured key.
    expect(requestSender.mock.calls[0]?.[0].bearerToken).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it("a Live Activity's push goes on the app's liveactivity topic, with its own push type and priority", async () => {
    const { requestSender, providers } = directApns({ status: 200 });
    const registration = iphone();
    const progress = {
      chatId: "agent:main:main",
      runId: "r1",
      phase: "working" as const,
      agentName: "Ready",
      startedAtMs: NOW_MS - 10_000,
    };
    const update = buildLiveActivityPush({ event: "update", progress, previewAllowed: false, facts, refKey: REF_KEY });
    await (await senderFor(providers, "apns")).send(registration, update);
    const sent = requestSender.mock.calls[0]?.[0];
    expect(sent).toMatchObject({
      topic: "playerone.sidekick.push-type.liveactivity",
      pushType: "liveactivity",
      priority: "5",
      payload: update.payload,
    });
    expect(sent?.collapseId).toBeUndefined();
  });

  it("a sandbox token goes to Apple's sandbox", async () => {
    const { requestSender, providers } = directApns({ status: 200 });
    const registration = iphone("apns-sandbox");
    await (
      await senderFor(providers, "apns")
    ).send(registration, buildApnsPushMessage(notification, registration, facts));
    expect(requestSender.mock.calls[0]?.[0].environment).toBe("sandbox");
  });

  it.each([
    [{ status: 410, body: '{"reason":"Unregistered"}' }, true],
    [{ status: 400, body: '{"reason":"BadDeviceToken"}' }, true],
    [{ status: 400, body: '{"reason":"TopicDisallowed"}' }, false],
    [{ status: 403, body: '{"reason":"InvalidProviderToken"}' }, false],
    [{ status: 429, body: '{"reason":"TooManyRequests"}' }, false],
    [{ status: 503, body: "" }, false],
  ])("Apple answering %j means the token is gone: %s", async (answer, gone) => {
    const { providers } = directApns(answer);
    const registration = iphone();
    const outcome = await (
      await senderFor(providers, "apns")
    ).send(registration, buildApnsPushMessage(notification, registration, facts));
    expect(outcome).toMatchObject({ ok: false, transport: "direct", status: answer.status, gone });
  });

  it("rings an iPhone with a VoIP push on the app's .voip topic, no collapse id and the ring's short life", async () => {
    const { requestSender, providers } = directApns({ status: 200 });
    const message = buildVoipCallPush(
      {
        kind: "call",
        chatRef: "r".repeat(22),
        callId: "call-1",
        itemId: "req-1",
        level: "urgent",
        agentId: "main",
        agentName: "Main",
      },
      NOW_MS,
    );
    await (await senderFor(providers, "apns")).send(iphone(), message);
    const sent = requestSender.mock.calls[0]?.[0];
    expect(sent).toMatchObject({
      topic: "playerone.sidekick.voip",
      pushType: "voip",
      priority: "10",
      expiresAtSec: Math.floor(NOW_MS / 1000) + 30,
      payload: { kind: "call", chatRef: "r".repeat(22), callId: "call-1", itemId: "req-1", level: "urgent" },
    });
    expect(sent?.collapseId).toBeUndefined();
  });

  it("refuses to send an FCM message to an Apple token", async () => {
    const { requestSender, providers } = directApns({ status: 200 });
    await expect(
      (await senderFor(providers, "apns")).send(iphone(), buildFcmPushMessage(notification, android, facts)),
    ).rejects.toThrow("an APNs token was handed an FCM message");
    expect(requestSender).not.toHaveBeenCalled();
  });
});

/** The instance's token for the audience `push`, as `relay-token.ts` would hand it over. */
const relayToken = vi.fn(async () => "push-audience-token"); // secret-scan-ok: a made-up value for the test

describe("APNs, through the relay", () => {
  it("sends the phone's token with the instance's push token, and reads a gone token", async () => {
    const { calls, fetchImpl } = fakeFetch({
      "https://relay.example.com/v1/push/send": { body: { ok: false, status: 410, reason: "Unregistered" } },
    });
    const providers = createPushProviders({
      env: { PLAYER_ONE_APNS_RELAY_BASE_URL: "https://relay.example.com" } as NodeJS.ProcessEnv,
      fetchImpl,
      gatewayIdentity,
      relayToken,
    });
    const registration = iphone("apns-sandbox");
    const message = buildApnsPushMessage(notification, registration, facts);

    const outcome = await (await senderFor(providers, "apns")).send(registration, message);

    expect(outcome).toEqual({ ok: false, transport: "relay", status: 410, reason: "Unregistered", gone: true });
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer push-audience-token");
    const body = JSON.parse(calls[0]?.body ?? "{}") as Record<string, unknown>;
    expect(body).toMatchObject({
      token: registration.token, // secret-scan-ok: a made-up value for the test
      topic: "playerone.sidekick",
      environment: "sandbox",
      collapseId: message.collapseId,
      payload: message.payload,
    });
    // A phone paired on the instance itself has no platform device, and the body names none.
    expect(body).not.toHaveProperty("deviceId");
  });

  it("names the phone's platform device first in the body, beside the token", async () => {
    const { calls, fetchImpl } = fakeFetch({
      "https://relay.example.com/v1/push/send": { body: { ok: true, status: 200, apnsId: "a-1" } },
    });
    const providers = createPushProviders({
      env: { PLAYER_ONE_APNS_RELAY_BASE_URL: "https://relay.example.com" } as NodeJS.ProcessEnv,
      fetchImpl,
      gatewayIdentity,
      relayToken,
    });
    const registration = { ...iphone(), platformDeviceId: "dev_7Hq2" };
    await (
      await senderFor(providers, "apns")
    ).send(registration, buildApnsPushMessage(notification, registration, facts));
    const body = JSON.parse(calls[0]?.body ?? "{}") as Record<string, unknown>;
    expect(Object.keys(body).slice(0, 2)).toEqual(["deviceId", "token"]);
    expect(body.deviceId).toBe("dev_7Hq2");
  });

  it.each(["device-ended", "no-access", "unknown-device"])(
    "keeps the registration when the relay refuses the phone's device: %s",
    async (reason) => {
      const { fetchImpl } = fakeFetch({
        "https://relay.example.com/v1/push/send": { status: 410, body: { ok: false, status: 410, reason } },
      });
      const providers = createPushProviders({
        env: { PLAYER_ONE_APNS_RELAY_BASE_URL: "https://relay.example.com" } as NodeJS.ProcessEnv,
        fetchImpl,
        gatewayIdentity,
        relayToken,
      });
      const registration = { ...iphone(), platformDeviceId: "dev_7Hq2" };
      const message = buildApnsPushMessage(notification, registration, facts);
      expect(await (await senderFor(providers, "apns")).send(registration, message)).toEqual({
        ok: false,
        transport: "relay",
        status: 410,
        reason,
        gone: false,
      });
    },
  );

  it("still drops the registration on Apple's own 410 through the relay without a device-refusal reason", async () => {
    const { fetchImpl } = fakeFetch({
      "https://relay.example.com/v1/push/send": { status: 410, body: { ok: false, status: 410 } },
    });
    const providers = createPushProviders({
      env: { PLAYER_ONE_APNS_RELAY_BASE_URL: "https://relay.example.com" } as NodeJS.ProcessEnv,
      fetchImpl,
      gatewayIdentity,
      relayToken,
    });
    const registration = { ...iphone(), platformDeviceId: "dev_7Hq2" };
    const message = buildApnsPushMessage(notification, registration, facts);
    expect(await (await senderFor(providers, "apns")).send(registration, message)).toEqual({
      ok: false,
      transport: "relay",
      status: 410,
      reason: undefined,
      gone: true,
    });
  });

  it("a relay that cannot get a token sends nothing and says why", async () => {
    const { calls, fetchImpl } = fakeFetch({});
    const providers = createPushProviders({
      env: { PLAYER_ONE_APNS_RELAY_BASE_URL: "https://relay.example.com" } as NodeJS.ProcessEnv,
      fetchImpl,
      gatewayIdentity,
      relayToken: async () => {
        throw new Error("push relay token not issued: invalid_client (HTTP 401)");
      },
    });
    const registration = iphone();
    await expect(
      (await senderFor(providers, "apns")).send(registration, buildApnsPushMessage(notification, registration, facts)),
    ).rejects.toThrow("push relay token not issued");
    expect(calls).toEqual([]);
  });

  it("hands the relay a VoIP push with its topic, push type and the phone's platform device, never a session key", async () => {
    const { calls, fetchImpl } = fakeFetch({
      "https://relay.example.com/v1/push/send": { body: { ok: true, status: 200 } },
    });
    const providers = createPushProviders({
      env: { PLAYER_ONE_APNS_RELAY_BASE_URL: "https://relay.example.com" } as NodeJS.ProcessEnv,
      fetchImpl,
      gatewayIdentity,
      relayToken,
    });
    const message = buildVoipCallPush(
      {
        kind: "call",
        chatRef: "r".repeat(22),
        callId: "call-1",
        itemId: "req-1",
        level: "urgent",
        agentId: "main",
        agentName: "Main",
      },
      NOW_MS,
    );
    // A VoIP token's target carries the platform device of the phone's own registration (`incoming-call.ts`).
    await (await senderFor(providers, "apns")).send({ ...iphone(), platformDeviceId: "dev_7Hq2" }, message);
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer push-audience-token");
    const body = JSON.parse(calls[0]?.body ?? "{}");
    expect(body).toMatchObject({
      deviceId: "dev_7Hq2",
      topic: "playerone.sidekick.voip",
      pushType: "voip",
      priority: 10,
      payload: { kind: "call", chatRef: "r".repeat(22), callId: "call-1" },
    });
    expect(body.collapseId).toBeUndefined();
    expect(body.payload).not.toHaveProperty("chatId");
  });
});

describe("APNs Live Activity, through the relay", () => {
  it("hands the relay the liveactivity topic and push type, and the activity's platform device", async () => {
    const { calls, fetchImpl } = fakeFetch({
      "https://relay.example.com/v1/push/send": { body: { ok: true, status: 200 } },
    });
    const providers = createPushProviders({
      env: { PLAYER_ONE_APNS_RELAY_BASE_URL: "https://relay.example.com" } as NodeJS.ProcessEnv,
      fetchImpl,
      gatewayIdentity,
    });
    const message = buildLiveActivityPush({
      event: "end",
      progress: { chatId: "c", runId: "r", phase: "done", agentName: "Ready", startedAtMs: NOW_MS, endedAtMs: NOW_MS },
      previewAllowed: false,
      facts,
      refKey: REF_KEY,
    });
    // A Live Activity's row, as `run-push.ts` hands it over: the phone's platform device rides along.
    const activityRow = { ...iphone(), token: "cd".repeat(40), platformDeviceId: "dev_7Hq2" };
    await (await senderFor(providers, "apns")).send(activityRow, message);
    expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({
      deviceId: "dev_7Hq2",
      topic: "playerone.sidekick.push-type.liveactivity",
      pushType: "liveactivity",
      priority: 10,
      payload: message.payload,
    });
  });
});

describe("FCM, direct", () => {
  it("mints one access token and reuses it for the next send", async () => {
    const { calls, fetchImpl } = fakeFetch({
      "https://oauth2.example.test/token": { body: { access_token: "ya29.minted", expires_in: 3600 } },
      "https://fcm.googleapis.com/": { body: { name: "projects/sidekick-test/messages/0:1" } },
    });
    const providers = createPushProviders({ env: FCM_DIRECT_ENV, fetchImpl, now: () => NOW_MS });
    const message = buildFcmPushMessage(notification, android, facts);

    const first = await (await senderFor(providers, "fcm")).send(android, message);
    await (await senderFor(providers, "fcm")).send(android, message);

    expect(first).toEqual({ ok: true, transport: "direct", providerId: "projects/sidekick-test/messages/0:1" });
    expect(calls.map((call) => new URL(call.url).host)).toEqual([
      "oauth2.example.test",
      "fcm.googleapis.com",
      "fcm.googleapis.com",
    ]);
    expect(calls[1]?.headers.get("authorization")).toBe("Bearer ya29.minted");
    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({ message: message.message });
  });

  it("Google saying UNREGISTERED means the token is gone; a quota refusal does not", async () => {
    const gone = fakeFetch({
      "https://oauth2.example.test/token": { body: { access_token: "ya29.minted", expires_in: 3600 } },
      "https://fcm.googleapis.com/": {
        status: 404,
        body: { error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } },
      },
    });
    const message = buildFcmPushMessage(notification, android, facts);
    const goneProviders = createPushProviders({ env: FCM_DIRECT_ENV, fetchImpl: gone.fetchImpl });
    expect(await (await senderFor(goneProviders, "fcm")).send(android, message)).toEqual({
      ok: false,
      transport: "direct",
      status: 404,
      reason: "UNREGISTERED",
      gone: true,
    });

    const busy = fakeFetch({
      "https://oauth2.example.test/token": { body: { access_token: "ya29.minted", expires_in: 3600 } },
      "https://fcm.googleapis.com/": {
        status: 429,
        body: { error: { status: "RESOURCE_EXHAUSTED", details: [{ errorCode: "QUOTA_EXCEEDED" }] } },
      },
    });
    const busyProviders = createPushProviders({ env: FCM_DIRECT_ENV, fetchImpl: busy.fetchImpl });
    expect(await (await senderFor(busyProviders, "fcm")).send(android, message)).toMatchObject({
      ok: false,
      status: 429,
      reason: "QUOTA_EXCEEDED",
      gone: false,
    });
  });
});

describe("FCM, through the relay", () => {
  it("hands the relay the message a direct send would post", async () => {
    const { calls, fetchImpl } = fakeFetch({
      "https://relay.example.com/v1/push/fcm/send": { body: { ok: true, status: 200, messageName: "m-1" } },
    });
    const providers = createPushProviders({
      env: { PLAYER_ONE_FCM_RELAY_BASE_URL: "https://relay.example.com" } as NodeJS.ProcessEnv,
      fetchImpl,
      gatewayIdentity,
      relayToken,
    });
    const message = buildFcmPushMessage(notification, android, facts);

    const outcome = await (await senderFor(providers, "fcm")).send(android, message);

    expect(outcome).toEqual({ ok: true, transport: "relay", providerId: "m-1" });
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer push-audience-token");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ message: message.message });
  });

  it("names the phone's platform device first, beside the message", async () => {
    const { calls, fetchImpl } = fakeFetch({
      "https://relay.example.com/v1/push/fcm/send": { body: { ok: true, status: 200, messageName: "m-1" } },
    });
    const providers = createPushProviders({
      env: { PLAYER_ONE_FCM_RELAY_BASE_URL: "https://relay.example.com" } as NodeJS.ProcessEnv,
      fetchImpl,
      gatewayIdentity,
      relayToken,
    });
    const registration = { ...android, platformDeviceId: "dev_9Pz4" };
    const message = buildFcmPushMessage(notification, registration, facts);
    await (await senderFor(providers, "fcm")).send(registration, message);
    const body = JSON.parse(calls[0]?.body ?? "{}") as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["deviceId", "message"]);
    expect(body).toEqual({ deviceId: "dev_9Pz4", message: message.message });
  });

  it("keeps the registration on the relay's device refusal, while Google's own gone answer still drops it", async () => {
    const send = async (status: number, reason: string) => {
      const { fetchImpl } = fakeFetch({
        "https://relay.example.com/v1/push/fcm/send": { status, body: { ok: false, status, reason } },
      });
      const providers = createPushProviders({
        env: { PLAYER_ONE_FCM_RELAY_BASE_URL: "https://relay.example.com" } as NodeJS.ProcessEnv,
        fetchImpl,
        gatewayIdentity,
        relayToken,
      });
      return await (await senderFor(providers, "fcm")).send(android, buildFcmPushMessage(notification, android, facts));
    };
    expect(await send(410, "device-ended")).toMatchObject({ ok: false, status: 410, gone: false });
    expect(await send(410, "no-access")).toMatchObject({ ok: false, status: 410, gone: false });
    expect(await send(410, "unknown-device")).toMatchObject({ ok: false, status: 410, gone: false });
    expect(await send(410, "something-else")).toMatchObject({ ok: false, status: 410, gone: false });
    expect(await send(404, "UNREGISTERED")).toMatchObject({ ok: false, status: 404, gone: true });
  });
});
