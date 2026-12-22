import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../infra/device-identity.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { buildDeviceAuthPayload } from "./device-auth.js";
import { ConnectErrorDetailCodes } from "./protocol/connect-error-details.js";
import {
  connectReq,
  getTrackedConnectChallengeNonce,
  installGatewayTestHooks,
  onceMessage,
  rpcReq,
  startServerWithClient,
  trackConnectChallengeNonce,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

// Fake fixture value: no real credential appears in this file.
const GATEWAY_TOKEN = "local-client-loopback-fixture"; // secret-scan-ok: test fixture

const CONTROL_UI_CLIENT = {
  id: GATEWAY_CLIENT_NAMES.CONTROL_UI,
  version: "1.0.0",
  platform: "web",
  mode: GATEWAY_CLIENT_MODES.WEBCHAT,
};

// The headers a reverse proxy adds when it relays a request.
const PROXIED_HEADERS: Array<Record<string, string>> = [
  { "x-forwarded-for": "127.0.0.1" },
  { "x-forwarded-for": "203.0.113.10" },
  { "x-real-ip": "127.0.0.1" },
  { forwarded: "for=127.0.0.1" },
  { "x-forwarded-proto": "https" },
  { via: "1.1 proxy" },
];

type Started = Awaited<ReturnType<typeof startServerWithClient>>;

async function openTrackedWebSocket(params: { port: number; headers?: Record<string, string> }): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${params.port}`, params.headers ? { headers: params.headers } : undefined);
  trackConnectChallengeNonce(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return ws;
}

async function readChallengeNonce(ws: WebSocket): Promise<string> {
  const cached = getTrackedConnectChallengeNonce(ws);
  if (cached) {
    return cached;
  }
  const challenge = await onceMessage<{
    type?: string;
    event?: string;
    payload?: { nonce?: unknown } | null;
  }>(ws, (frame) => frame.type === "event" && frame.event === "connect.challenge");
  const nonce = challenge.payload?.nonce;
  expect(typeof nonce).toBe("string");
  return String(nonce);
}

async function startBehindLoopbackProxy(opts?: { controlUi?: { allowInsecureAuth?: boolean } }): Promise<Started> {
  const { writeConfigFile } = await import("../config/config.js");
  await writeConfigFile({
    gateway: {
      trustedProxies: ["127.0.0.1", "::1"],
      ...(opts?.controlUi ? { controlUi: opts.controlUi } : {}),
    },
  });
  return await startServerWithClient(GATEWAY_TOKEN);
}

async function stop(started: Started) {
  started.ws.close();
  await started.server.close();
  started.envSnapshot.restore();
}

describe("local-client checks with a loopback reverse proxy in trustedProxies", () => {
  it("admits a direct plain-http localhost Control UI without device identity and preserves operator scopes", async () => {
    const started = await startBehindLoopbackProxy();
    try {
      const ws = await openTrackedWebSocket({
        port: started.port,
        headers: { origin: `http://127.0.0.1:${started.port}` },
      });
      try {
        const res = await connectReq(ws, {
          token: GATEWAY_TOKEN,
          device: null,
          client: { ...CONTROL_UI_CLIENT },
          scopes: ["operator.admin", "operator.read", "operator.write"],
        });
        expect(res.ok, JSON.stringify(res.error)).toBe(true);

        // Verify operator scopes were preserved rather than cleared.
        const status = await rpcReq(ws, "status");
        expect(status.ok, JSON.stringify(status.error)).toBe(true);
        const admin = await rpcReq(ws, "set-sentry", { enabled: false });
        expect(admin.ok, JSON.stringify(admin.error)).toBe(true);
      } finally {
        ws.close();
      }
    } finally {
      await stop(started);
    }
  });

  it("rejects a proxied device-less Control UI carrying any forwarding header", async () => {
    const started = await startBehindLoopbackProxy();
    try {
      for (const headers of PROXIED_HEADERS) {
        const ws = await openTrackedWebSocket({
          port: started.port,
          headers: {
            origin: `http://127.0.0.1:${started.port}`,
            ...headers,
          },
        });
        try {
          const res = await connectReq(ws, {
            token: GATEWAY_TOKEN,
            device: null,
            client: { ...CONTROL_UI_CLIENT },
            scopes: ["operator.admin"],
          });
          expect(res.ok, JSON.stringify(Object.keys(headers))).toBe(false);
          expect(
            (res.error?.details as { code?: string } | undefined)?.code,
            JSON.stringify(Object.keys(headers)),
          ).toBe(ConnectErrorDetailCodes.CONTROL_UI_DEVICE_IDENTITY_REQUIRED);
        } finally {
          ws.close();
        }
      }
    } finally {
      await stop(started);
    }
  });

  it("still rejects direct localhost Control UI without device identity when allowInsecureAuth is false", async () => {
    const started = await startBehindLoopbackProxy({ controlUi: { allowInsecureAuth: false } });
    try {
      const ws = await openTrackedWebSocket({
        port: started.port,
        headers: { origin: `http://127.0.0.1:${started.port}` },
      });
      try {
        const res = await connectReq(ws, {
          token: GATEWAY_TOKEN,
          device: null,
          client: { ...CONTROL_UI_CLIENT },
          scopes: ["operator.admin"],
        });
        expect(res.ok).toBe(false);
        expect((res.error?.details as { code?: string } | undefined)?.code).toBe(
          ConnectErrorDetailCodes.CONTROL_UI_DEVICE_IDENTITY_REQUIRED,
        );
      } finally {
        ws.close();
      }
    } finally {
      await stop(started);
    }
  });

  it("still requires shared auth and operator role for device-less direct localhost Control UI", async () => {
    const started = await startBehindLoopbackProxy();
    try {
      const wrongTokenWs = await openTrackedWebSocket({
        port: started.port,
        headers: { origin: `http://127.0.0.1:${started.port}` },
      });
      try {
        const res = await connectReq(wrongTokenWs, {
          skipDefaultAuth: true,
          token: "wrong-fixture", // secret-scan-ok: test fixture
          device: null,
          client: { ...CONTROL_UI_CLIENT },
          scopes: ["operator.admin"],
        });
        expect(res.ok).toBe(false);
      } finally {
        wrongTokenWs.close();
      }

      const nodeRoleWs = await openTrackedWebSocket({
        port: started.port,
        headers: { origin: `http://127.0.0.1:${started.port}` },
      });
      try {
        const res = await connectReq(nodeRoleWs, {
          token: GATEWAY_TOKEN,
          device: null,
          role: "node",
          client: { ...CONTROL_UI_CLIENT },
          scopes: [],
        });
        expect(res.ok).toBe(false);
        expect((res.error?.details as { code?: string } | undefined)?.code).toBe(
          ConnectErrorDetailCodes.DEVICE_IDENTITY_REQUIRED,
        );
      } finally {
        nodeRoleWs.close();
      }
    } finally {
      await stop(started);
    }
  });

  it("keeps silent local device pairing closed behind a loopback trusted proxy (direct and proxied)", async () => {
    const started = await startBehindLoopbackProxy();
    const identityDir = await mkdtemp(path.join(os.tmpdir(), "player-one-silent-pair-closed-"));
    try {
      const identity = loadOrCreateDeviceIdentity(path.join(identityDir, "device.json"));
      const scopes = ["operator.read"];
      const client = {
        id: GATEWAY_CLIENT_NAMES.CLI,
        version: "1.0.0",
        platform: "linux",
        mode: GATEWAY_CLIENT_MODES.CLI,
      };

      for (const headers of [undefined, { "x-forwarded-for": "127.0.0.1" }]) {
        const ws = await openTrackedWebSocket({ port: started.port, headers });
        try {
          const nonce = await readChallengeNonce(ws);
          const signedAt = Date.now();
          const payload = buildDeviceAuthPayload({
            deviceId: identity.deviceId,
            clientId: client.id,
            clientMode: client.mode,
            role: "operator",
            scopes,
            signedAtMs: signedAt,
            token: GATEWAY_TOKEN,
            nonce,
          });
          const res = await connectReq(ws, {
            token: GATEWAY_TOKEN,
            client,
            role: "operator",
            scopes,
            device: {
              id: identity.deviceId,
              publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
              signature: signDevicePayload(identity.privateKeyPem, payload),
              signedAt,
              nonce,
            },
          });
          expect(res.ok, JSON.stringify(headers ?? "direct")).toBe(false);
          expect((res.error?.details as { code?: string } | undefined)?.code).toBe(
            ConnectErrorDetailCodes.PAIRING_REQUIRED,
          );
        } finally {
          ws.close();
        }
      }
    } finally {
      await rm(identityDir, { recursive: true, force: true });
      await stop(started);
    }
  });
});
