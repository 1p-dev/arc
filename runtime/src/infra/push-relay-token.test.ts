import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { APNS_RELAY_SEND_SIGNATURE_LABEL } from "../canon/legacy-names.js";
import {
  APNS_RELAY_DEVICE_ID_HEADER,
  APNS_RELAY_SIGNATURE_HEADER,
  APNS_RELAY_SIGNED_AT_HEADER,
} from "../canon/wire-headers.js";
import { deriveDeviceIdFromPublicKey, publicKeyRawBase64UrlFromPem, verifyDeviceSignature } from "./device-identity.js";
import { sendApnsRelayTokenPush } from "./push-apns.relay.js";
import { resolveFcmRelayConfigFromEnv, sendFcmRelayPush } from "./push-fcm.relay.js";

/**
 * The relay contract for the phone apps' tokens, as the platform's relay will
 * read it: the paths, the headers, the signed bytes and the bodies. A change
 * here is a change the relay has to make too, so each field is pinned.
 */

const gateway = (() => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyRaw = publicKeyRawBase64UrlFromPem(publicKey.export({ format: "pem", type: "spki" }).toString());
  const deviceId = deriveDeviceIdFromPublicKey(publicKeyRaw);
  if (!deviceId) {
    throw new Error("failed to derive the test gateway's device id");
  }
  return {
    deviceId,
    publicKey: publicKeyRaw,
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
})();

const relayConfig = { baseUrl: "https://relay.example.com", timeoutMs: 1000 };

/** The address and the text body of a fetch call, without leaning on how an object prints. */
function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function bodyOf(init: RequestInit | undefined): string {
  return typeof init?.body === "string" ? init.body : "";
}

type Sent = { url: string; headers: Headers; body: string; redirect: RequestRedirect | undefined };

function fakeRelay(answer: { status?: number; body?: unknown }) {
  const sent: Sent[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: urlOf(input),
      headers: new Headers(init?.headers),
      body: bodyOf(init),
      redirect: init?.redirect,
    });
    return new Response(answer.body === undefined ? "" : JSON.stringify(answer.body), { status: answer.status ?? 200 });
  }) as typeof fetch;
  return { sent, fetchImpl };
}

/** The relay's own check: the three headers sign the label, the device, the time and the exact body. */
function signatureVerifies(request: Sent): boolean {
  return verifyDeviceSignature(
    gateway.publicKey,
    [
      APNS_RELAY_SEND_SIGNATURE_LABEL,
      request.headers.get(APNS_RELAY_DEVICE_ID_HEADER),
      request.headers.get(APNS_RELAY_SIGNED_AT_HEADER),
      request.body,
    ].join("\n"),
    request.headers.get(APNS_RELAY_SIGNATURE_HEADER) ?? "",
  );
}

const apnsPayload = {
  aps: { alert: { title: "Ready", body: "New message" }, sound: "default" },
  chatRef: "s0mEoPaQuEdIgEsT_0123a",
};

describe("an APNs send through the relay with the phone's own token", () => {
  it("posts the token, topic and environment where the node send posts a relay handle", async () => {
    const { sent, fetchImpl } = fakeRelay({ body: { ok: true, status: 200, apnsId: "apns-id-1" } });

    const result = await sendApnsRelayTokenPush({
      relayConfig,
      bearerToken: "instance-relay-token", // secret-scan-ok: a made-up value for the test
      token: "ab".repeat(32),
      topic: "playerone.sidekick",
      environment: "sandbox",
      pushType: "alert",
      priority: "10",
      payload: apnsPayload,
      collapseId: "c".repeat(32),
      expiresAtSec: 1_700_086_400,
      gatewayIdentity: gateway,
      fetchImpl,
    });

    expect(result).toEqual({ ok: true, status: 200, reason: undefined, providerId: "apns-id-1" });
    expect(sent).toHaveLength(1);
    const request = sent[0];
    expect(request?.url).toBe("https://relay.example.com/v1/push/send");
    expect(request?.redirect).toBe("manual");
    expect(request?.headers.get("authorization")).toBe("Bearer instance-relay-token");
    expect(request?.headers.get("content-type")).toBe("application/json");
    expect(request?.headers.get(APNS_RELAY_DEVICE_ID_HEADER)).toBe(gateway.deviceId);
    expect(JSON.parse(request?.body ?? "{}")).toEqual({
      token: "ab".repeat(32),
      topic: "playerone.sidekick",
      environment: "sandbox",
      pushType: "alert",
      priority: 10,
      collapseId: "c".repeat(32),
      expiresAtSec: 1_700_086_400,
      payload: apnsPayload,
    });
    expect(request && signatureVerifies(request)).toBe(true);
  });

  it("sends no Authorization header when the instance was given no relay token", async () => {
    const { sent, fetchImpl } = fakeRelay({ body: { ok: true, status: 200 } });
    await sendApnsRelayTokenPush({
      relayConfig,
      token: "ab".repeat(32),
      topic: "playerone.sidekick",
      environment: "production",
      pushType: "alert",
      priority: "10",
      payload: apnsPayload,
      gatewayIdentity: gateway,
      fetchImpl,
    });
    expect(sent[0]?.headers.has("authorization")).toBe(false);
    expect(JSON.parse(sent[0]?.body ?? "{}")).not.toHaveProperty("collapseId");
  });

  it("passes on Apple's word that a token is gone", async () => {
    const { fetchImpl } = fakeRelay({ body: { ok: false, status: 410, reason: "Unregistered" } });
    const result = await sendApnsRelayTokenPush({
      relayConfig,
      token: "ab".repeat(32),
      topic: "playerone.sidekick",
      environment: "production",
      pushType: "alert",
      priority: "10",
      payload: apnsPayload,
      gatewayIdentity: gateway,
      fetchImpl,
    });
    expect(result).toEqual({ ok: false, status: 410, reason: "Unregistered", providerId: undefined });
  });

  it("a redirect is never followed: the token went to the address configured and nowhere else", async () => {
    const { sent, fetchImpl } = fakeRelay({ status: 307 });
    const result = await sendApnsRelayTokenPush({
      relayConfig,
      token: "ab".repeat(32),
      topic: "playerone.sidekick",
      environment: "production",
      pushType: "alert",
      priority: "10",
      payload: apnsPayload,
      gatewayIdentity: gateway,
      fetchImpl,
    });
    expect(sent).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, status: 307, reason: "RelayRedirectNotAllowed" });
  });

  it("an answer that is not JSON is read from its HTTP status", async () => {
    const { fetchImpl } = fakeRelay({ status: 503 });
    const result = await sendApnsRelayTokenPush({
      relayConfig,
      token: "ab".repeat(32),
      topic: "playerone.sidekick",
      environment: "production",
      pushType: "alert",
      priority: "10",
      payload: apnsPayload,
      gatewayIdentity: gateway,
      fetchImpl,
    });
    expect(result).toMatchObject({ ok: false, status: 503 });
  });
});

describe("an FCM send through the relay", () => {
  const message = {
    token: "fcm-device-token", // secret-scan-ok: a made-up value for the test
    notification: { title: "Ready", body: "New message" },
    data: { chatRef: "s0mEoPaQuEdIgEsT_0123a" },
    android: { collapse_key: "c".repeat(32), notification: { channel_id: "messages", tag: "c".repeat(32) } },
  };

  it("posts the whole HTTP v1 message to the relay's FCM path, signed as an APNs send is", async () => {
    const { sent, fetchImpl } = fakeRelay({
      body: { ok: true, status: 200, messageName: "projects/p/messages/0:1" },
    });

    const result = await sendFcmRelayPush({
      relayConfig,
      bearerToken: "instance-relay-token", // secret-scan-ok: a made-up value for the test
      message,
      gatewayIdentity: gateway,
      fetchImpl,
    });

    expect(result).toEqual({ ok: true, status: 200, reason: undefined, providerId: "projects/p/messages/0:1" });
    const request = sent[0];
    expect(request?.url).toBe("https://relay.example.com/v1/push/fcm/send");
    expect(request?.headers.get("authorization")).toBe("Bearer instance-relay-token");
    expect(JSON.parse(request?.body ?? "{}")).toEqual({ message });
    expect(request && signatureVerifies(request)).toBe(true);
  });

  it("passes on Google's word that a token is gone", async () => {
    const { fetchImpl } = fakeRelay({ status: 200, body: { ok: false, status: 404, reason: "UNREGISTERED" } });
    expect(await sendFcmRelayPush({ relayConfig, message, gatewayIdentity: gateway, fetchImpl })).toEqual({
      ok: false,
      status: 404,
      reason: "UNREGISTERED",
      providerId: undefined,
    });
  });
});

describe("where the FCM relay is", () => {
  it("is read from the environment before the config", () => {
    expect(
      resolveFcmRelayConfigFromEnv(
        { PLAYER_ONE_FCM_RELAY_BASE_URL: "https://env-relay.example.com/" } as NodeJS.ProcessEnv,
        { push: { fcm: { relay: { baseUrl: "https://config-relay.example.com", timeoutMs: 2500 } } } },
      ),
    ).toEqual({ ok: true, value: { baseUrl: "https://env-relay.example.com", timeoutMs: 2500 } });
  });

  it("is read from gateway.push.fcm.relay when the environment names none", () => {
    expect(
      resolveFcmRelayConfigFromEnv({} as NodeJS.ProcessEnv, {
        push: { fcm: { relay: { baseUrl: "https://config-relay.example.com/push" } } },
      }),
    ).toEqual({ ok: true, value: { baseUrl: "https://config-relay.example.com/push", timeoutMs: 10_000 } });
  });

  it("says which settings are missing", () => {
    expect(resolveFcmRelayConfigFromEnv({} as NodeJS.ProcessEnv)).toEqual({
      ok: false,
      error: "FCM relay config missing: set gateway.push.fcm.relay.baseUrl or PLAYER_ONE_FCM_RELAY_BASE_URL",
    });
  });

  it.each([
    ["plain http to another host", "http://relay.example.com"],
    ["credentials in the address", "https://user:secret@relay.example.com"],
    ["a query", "https://relay.example.com/?to=elsewhere"],
    ["another scheme", "ftp://relay.example.com"],
  ])("refuses %s", (_name, baseUrl) => {
    expect(resolveFcmRelayConfigFromEnv({ PLAYER_ONE_FCM_RELAY_BASE_URL: baseUrl } as NodeJS.ProcessEnv).ok).toBe(
      false,
    );
  });

  it("takes plain http on loopback only with the development switch", () => {
    const env = { PLAYER_ONE_FCM_RELAY_BASE_URL: "http://127.0.0.1:8787" } as NodeJS.ProcessEnv;
    expect(resolveFcmRelayConfigFromEnv(env).ok).toBe(false);
    expect(resolveFcmRelayConfigFromEnv({ ...env, PLAYER_ONE_FCM_RELAY_ALLOW_HTTP: "true" }).ok).toBe(true);
  });
});

describe("the phone's platform device", () => {
  it("is the signed body's first field, as deviceId, beside the token for APNs and the message for FCM", async () => {
    const apns = fakeRelay({ body: { ok: true, status: 200 } });
    await sendApnsRelayTokenPush({
      relayConfig,
      platformDeviceId: "dev_7Hq2",
      token: "ab".repeat(32),
      topic: "playerone.sidekick",
      environment: "production",
      pushType: "alert",
      priority: "10",
      payload: apnsPayload,
      gatewayIdentity: gateway,
      fetchImpl: apns.fetchImpl,
    });
    const apnsBody = JSON.parse(apns.sent[0]?.body ?? "{}") as Record<string, unknown>;
    expect(Object.keys(apnsBody).slice(0, 2)).toEqual(["deviceId", "token"]);
    expect(apnsBody.deviceId).toBe("dev_7Hq2");
    expect(apns.sent[0] && signatureVerifies(apns.sent[0])).toBe(true);

    const fcm = fakeRelay({ body: { ok: true, status: 200 } });
    const message = { token: "fcm-device-token", data: { kind: "test" } }; // secret-scan-ok: a made-up value for the test
    await sendFcmRelayPush({
      relayConfig,
      platformDeviceId: "dev_9Pz4",
      message,
      gatewayIdentity: gateway,
      fetchImpl: fcm.fetchImpl,
    });
    expect(fcm.sent[0]?.body).toBe(JSON.stringify({ deviceId: "dev_9Pz4", message }));
    expect(fcm.sent[0] && signatureVerifies(fcm.sent[0])).toBe(true);
  });
});
