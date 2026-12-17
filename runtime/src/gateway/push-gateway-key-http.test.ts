import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { APNS_RELAY_DEVICE_ID_HEADER } from "../canon/wire-headers.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { sendApnsRelayTokenPush } from "../infra/push-apns.relay.js";
import { withEnvAsync } from "../test-utils/env.js";
import { handlePushGatewayKeyHttpRequest, PUSH_GATEWAY_KEY_HTTP_PATH } from "./push-gateway-key-http.js";
import {
  AUTH_TOKEN,
  createRequest,
  createResponse,
  dispatchRequest,
  withGatewayServer,
} from "./server-http.test-harness.js";

/** The gateway's own identity, made as the gateway makes it, in a file of the test's own. */
const identityDir = mkdtempSync(path.join(tmpdir(), "push-gateway-key-"));
const identity = loadOrCreateDeviceIdentity(path.join(identityDir, "device.json"));
afterAll(() => rmSync(identityDir, { recursive: true, force: true }));

type Answer = { handled: boolean; status: number; headers: Record<string, string>; body: string };

function request(method: string, url: string): Answer {
  const headers: Record<string, string> = {};
  const answer: Answer = { handled: false, status: 0, headers, body: "" };
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    end(body?: string) {
      answer.status = res.statusCode;
      answer.body = body ?? "";
    },
  };
  answer.handled = handlePushGatewayKeyHttpRequest(
    { method, url } as IncomingMessage,
    res as unknown as ServerResponse,
    { identity: () => identity },
  );
  return answer;
}

describe("GET /api/push/gateway-key", () => {
  it("answers the gateway's raw 32-byte Ed25519 key, base64url, with no credentials asked", () => {
    const answer = request("GET", PUSH_GATEWAY_KEY_HTTP_PATH);
    expect(answer).toMatchObject({ handled: true, status: 200 });
    expect(answer.headers["content-type"]).toContain("application/json");
    expect(answer.headers["cache-control"]).toBe("no-store");
    const { publicKey } = JSON.parse(answer.body) as { publicKey: string };
    expect(Object.keys(JSON.parse(answer.body) as object)).toEqual(["publicKey"]);
    expect(publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(publicKey, "base64url")).toHaveLength(32);
  });

  it("serves the key whose SHA-256 is the device id a relayed send is signed under", async () => {
    const { publicKey } = JSON.parse(request("GET", PUSH_GATEWAY_KEY_HTTP_PATH).body) as { publicKey: string };
    let sentDeviceId: string | null = null;
    await sendApnsRelayTokenPush({
      relayConfig: { baseUrl: "https://relay.example.com", timeoutMs: 1000 },
      token: "ab".repeat(32),
      topic: "playerone.sidekick",
      environment: "production",
      pushType: "alert",
      priority: "10",
      payload: { aps: {} },
      gatewayIdentity: identity,
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        sentDeviceId = new Headers(init?.headers).get(APNS_RELAY_DEVICE_ID_HEADER);
        return Response.json({ ok: true, status: 200 });
      }) as typeof fetch,
    });
    // The relay's own check (the platform repo GatewayKeys.cs): hex SHA-256 of the raw key equals the header.
    expect(createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex")).toBe(sentDeviceId);
  });

  it("takes HEAD too, refuses a write, and leaves every other path alone", () => {
    expect(request("HEAD", PUSH_GATEWAY_KEY_HTTP_PATH).status).toBe(200);
    const post = request("POST", PUSH_GATEWAY_KEY_HTTP_PATH);
    expect(post).toMatchObject({ handled: true, status: 405 });
    expect(post.headers.allow).toBe("GET, HEAD");
    expect(request("GET", `${PUSH_GATEWAY_KEY_HTTP_PATH}?x=1`).status).toBe(200);
    expect(request("GET", "/api/push/gateway-keys").handled).toBe(false);
    expect(request("GET", "/api/auth/me").handled).toBe(false);
  });
});

describe("through the gateway's HTTP server", () => {
  it("answers a remote caller with no credentials on a token-protected gateway, from the gateway's own identity", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "push-gateway-key-state-"));
    try {
      await withEnvAsync({ PLAYER_ONE_STATE_DIR: stateDir }, async () => {
        await withGatewayServer({
          prefix: "push-gateway-key",
          resolvedAuth: AUTH_TOKEN,
          run: async (server) => {
            const req = createRequest({
              path: PUSH_GATEWAY_KEY_HTTP_PATH,
              remoteAddress: "10.0.0.8",
              host: "arc.test",
            });
            const { res, getBody } = createResponse();
            await dispatchRequest(server, req, res);
            expect(res.statusCode).toBe(200);
            const { publicKey } = JSON.parse(getBody()) as { publicKey: string };
            const own = loadOrCreateDeviceIdentity(path.join(stateDir, "identity", "device.json"));
            expect(createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex")).toBe(own.deviceId);
          },
        });
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
