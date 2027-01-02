import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
  type DeviceIdentity,
} from "../../infra/device-identity.js";
import {
  STALE_AFTER_DAYS,
  approveDevicePairing,
  bindPairedDeviceToPlatformDevice,
  forgetStaleDevices,
  getPairedDevice,
  isDeviceRevoked,
  platformDeviceRevocationId,
  removePairedDevice,
  requestDevicePairing,
  revokeDeviceToken,
  rotateDeviceToken,
  verifyDeviceToken,
} from "../../infra/device-pairing.js";
import { listSystemPresence } from "../../infra/system-presence.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import {
  SIGN_IN_ENDED_CLOSE_REASON,
  deviceAccessEndedSince,
  deviceAccessMark,
  recordDeviceAccessEnded,
} from "../device-access-endings.js";
import { buildDeviceAuthPayloadV3 } from "../device-auth.js";
import { setProcessPlatformTokenVerifier } from "../platform-token-process.js";
import type { PlatformTokenVerdict } from "../platform-token.js";
import { ConnectErrorDetailCodes } from "../protocol/connect-error-details.js";
import { PROTOCOL_VERSION } from "../protocol/index.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { attachGatewayWsConnectionHandler } from "./ws-connection.js";
import { countDevicesSigningInForTest } from "./ws-connection/platform-sign-in-writes.js";
import type { GatewayWsClient } from "./ws-types.js";

const hooks = vi.hoisted(() => ({
  helloOnboarding: undefined as
    | undefined
    | (() => Promise<{ hasCredentials: boolean; onboarded: boolean } | undefined>),
  ensureDeviceToken: undefined as undefined | (() => Promise<void>),
  afterIsDeviceRevoked: undefined as undefined | ((deviceId: string) => Promise<void>),
  removePushRegistrations: undefined as undefined | (() => Promise<void>),
  revokeCompanionKeys: undefined as undefined | (() => Promise<void>),
}));

vi.mock("./ws-connection/hello-onboarding.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ws-connection/hello-onboarding.js")>();
  return {
    ...actual,
    resolveHelloOnboardingSnapshot: async (...args: Parameters<typeof actual.resolveHelloOnboardingSnapshot>) => {
      if (hooks.helloOnboarding) {
        return await hooks.helloOnboarding();
      }
      return await actual.resolveHelloOnboardingSnapshot(...args);
    },
  };
});

vi.mock("../../infra/device-pairing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/device-pairing.js")>();
  return {
    ...actual,
    ensureDeviceToken: async (...args: Parameters<typeof actual.ensureDeviceToken>) => {
      await hooks.ensureDeviceToken?.();
      return await actual.ensureDeviceToken(...args);
    },
    isDeviceRevoked: async (...args: Parameters<typeof actual.isDeviceRevoked>) => {
      const result = await actual.isDeviceRevoked(...args);
      await hooks.afterIsDeviceRevoked?.(args[0]);
      return result;
    },
  };
});

vi.mock("../../infra/push-registrations.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/push-registrations.js")>();
  return {
    ...actual,
    removePushRegistrationsForDevices: async (...args: Parameters<typeof actual.removePushRegistrationsForDevices>) => {
      await hooks.removePushRegistrations?.();
      return await actual.removePushRegistrationsForDevices(...args);
    },
  };
});

vi.mock("../device-companion-keys.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../device-companion-keys.js")>();
  return {
    ...actual,
    revokeCompanionKeysForRemovedDevice: async (deviceId: string) => {
      await hooks.revokeCompanionKeys?.();
      return await actual.revokeCompanionKeysForRemovedDevice(deviceId);
    },
  };
});

vi.mock("../connection-user.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../connection-user.js")>();
  return {
    ...actual,
    signInPlatformTokenUser: vi.fn((claims: { subject: string }) => ({ id: claims.subject })),
  };
});

const PHONE_SCOPES = ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"];

function createGate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

function waitForGate(promise: Promise<void>, label: string, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function waitForClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("socket did not close in time")), 5_000);
    ws.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

type WsResponseFrame = {
  type?: string;
  id?: string;
  ok?: boolean;
  payload?: { type?: string; auth?: { deviceToken?: string } };
  error?: { code?: string; message?: string; details?: { code?: string; reason?: string } };
};

async function openWsAndReadChallenge(
  port: number,
): Promise<{ ws: WebSocket; nonce: string; responses: WsResponseFrame[] }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const responses: WsResponseFrame[] = [];
  const noncePromise = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for connect.challenge")), 5_000);
    const onMessage = (raw: unknown) => {
      try {
        const parsed = JSON.parse(String(raw)) as WsResponseFrame & {
          event?: string;
          payload?: { nonce?: string };
        };
        if (parsed.type === "res") {
          responses.push(parsed);
        }
        if (
          parsed.type === "event" &&
          parsed.event === "connect.challenge" &&
          typeof parsed.payload?.nonce === "string"
        ) {
          clearTimeout(timer);
          resolve(parsed.payload.nonce);
        }
      } catch {
        /* ignore */
      }
    };
    ws.on("message", onMessage);
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for ws open")), 5_000);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  const nonce = await noncePromise;
  return { ws, nonce, responses };
}

function sendSignedConnect(
  ws: WebSocket,
  params: {
    id?: string;
    nonce: string;
    identity: DeviceIdentity;
    role: "operator" | "node";
    scopes: string[];
    auth: { deviceToken?: string; platformToken?: string; token?: string };
    client: {
      id: string;
      version: string;
      platform: string;
      mode: string;
      deviceFamily?: string;
    };
  },
): string {
  const id = params.id ?? randomUUID();
  const signedAtMs = Date.now();
  const authTokenForSignature = params.auth.token ?? params.auth.deviceToken ?? params.auth.platformToken ?? null;
  const payload = buildDeviceAuthPayloadV3({
    deviceId: params.identity.deviceId,
    clientId: params.client.id,
    clientMode: params.client.mode,
    role: params.role,
    scopes: params.scopes,
    signedAtMs,
    token: authTokenForSignature,
    nonce: params.nonce,
    platform: params.client.platform,
    deviceFamily: params.client.deviceFamily,
  });
  ws.send(
    JSON.stringify({
      type: "req",
      id,
      method: "connect",
      params: {
        minProtocol: PROTOCOL_VERSION,
        maxProtocol: PROTOCOL_VERSION,
        client: params.client,
        caps: [],
        commands: [],
        role: params.role,
        scopes: params.scopes,
        auth: params.auth,
        device: {
          id: params.identity.deviceId,
          publicKey: publicKeyRawBase64UrlFromPem(params.identity.publicKeyPem),
          signature: signDevicePayload(params.identity.privateKeyPem, payload),
          signedAt: signedAtMs,
          nonce: params.nonce,
        },
      },
    }),
  );
  return id;
}

describe("ws-connection single-handshake and mid-handshake revocation guards", () => {
  const GATEWAY_TOKEN = "handshake-revocation-fixture"; // secret-scan-ok: test fixture
  let tmpDir: string;
  let prevStateDir: string | undefined;
  let prevConfigPath: string | undefined;
  let prevHandshakeTimeout: string | undefined;
  let wss: WebSocketServer;
  let port: number;
  let clients: Set<GatewayWsClient>;
  let registerNode: ReturnType<typeof vi.fn>;
  const openClientSockets: WebSocket[] = [];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-conn-revoke-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    prevHandshakeTimeout = process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(tmpDir, "1p.json");
    process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = "10000";

    clients = new Set<GatewayWsClient>();
    const { broadcast } = createGatewayBroadcaster({ clients });
    registerNode = vi.fn((client: GatewayWsClient) => ({
      nodeId: client.connect.device?.id ?? client.connId,
      connId: client.connId,
      connectedAtMs: Date.now(),
      caps: [],
      commands: [],
    }));

    wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    if (!addr || typeof addr === "string") {
      throw new Error("expected numeric ws server port");
    }
    port = addr.port;

    const logGateway = createSubsystemLogger("test/gateway");
    const logHealth = createSubsystemLogger("test/health");
    const logWsControl = createSubsystemLogger("test/ws");

    const buildRequestContext = (): GatewayRequestContext =>
      ({
        broadcast,
        nodeRegistry: {
          register: registerNode,
          unregister: vi.fn(),
          sessionForConnection: vi.fn(),
          sendEvent: vi.fn(),
        },
        nodeUnsubscribeAll: vi.fn(),
        unsubscribeAllSessionEvents: vi.fn(),
        listConnectedDeviceIds: () => {
          const ids = new Set<string>();
          for (const c of clients) {
            const id = c.connect.device?.id;
            if (id) {
              ids.add(id);
            }
          }
          return ids;
        },
        closeDeviceConnections: (deviceId: string, code: number, reason: string) => {
          recordDeviceAccessEnded(deviceId);
          for (const c of clients) {
            if (c.connect.device?.id === deviceId) {
              try {
                c.socket.close(code, reason);
              } catch {
                /* ignore */
              }
            }
          }
        },
      }) as unknown as GatewayRequestContext;

    attachGatewayWsConnectionHandler({
      wss,
      clients,
      port,
      canvasHostEnabled: false,
      resolvedAuth: { mode: "token", token: GATEWAY_TOKEN, allowTailscale: false },
      gatewayMethods: ["health"],
      events: ["tick"],
      extraHandlers: {},
      logGateway,
      logHealth,
      logWsControl,
      broadcast,
      buildRequestContext,
    });
  });

  afterEach(async () => {
    hooks.helloOnboarding = undefined;
    hooks.ensureDeviceToken = undefined;
    hooks.afterIsDeviceRevoked = undefined;
    hooks.removePushRegistrations = undefined;
    hooks.revokeCompanionKeys = undefined;
    setProcessPlatformTokenVerifier(null);

    for (const ws of openClientSockets.splice(0)) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));

    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevConfigPath === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
    }
    if (prevHandshakeTimeout === undefined) {
      delete process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS;
    } else {
      process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = prevHandshakeTimeout;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function pairDevice(
    name: string,
    role: "operator" | "node" = "operator",
    scopes: string[] = role === "operator" ? ["operator.read", "operator.write"] : [],
  ) {
    const identity = loadOrCreateDeviceIdentity(path.join(tmpDir, `${name}.json`));
    const req = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role,
      scopes,
      clientId: role === "node" ? GATEWAY_CLIENT_NAMES.NODE_HOST : GATEWAY_CLIENT_NAMES.TEST,
      clientMode: role === "node" ? GATEWAY_CLIENT_MODES.NODE : GATEWAY_CLIENT_MODES.UI,
      platform: "linux",
    });
    await approveDevicePairing(req.request.requestId);
    const deviceToken = (await getPairedDevice(identity.deviceId))?.tokens?.[role]?.token ?? "";
    expect(deviceToken).toBeTruthy();
    return { identity, deviceToken };
  }

  it("rejects a second connect frame while a handshake is in flight, leaving no orphan client or binding", async () => {
    const identity = loadOrCreateDeviceIdentity(path.join(tmpDir, "dup-connect.json"));
    setProcessPlatformTokenVerifier({
      verifyPlatformToken: async (): Promise<PlatformTokenVerdict> => ({
        ok: true,
        claims: {
          subject: "user-dup",
          deviceId: "platform-dev-dup",
          appRole: "admin",
          email: "dup@example.com",
          name: "Dup",
          expiresAtMs: Date.now() + 300_000,
        },
      }),
    });

    const entered = createGate();
    const release = createGate();
    hooks.helloOnboarding = async () => {
      entered.open();
      await release.wait;
      return { hasCredentials: true, onboarded: true };
    };

    const { ws, nonce, responses } = await openWsAndReadChallenge(port);
    openClientSockets.push(ws);
    const closedPromise = waitForClose(ws);

    const connectOpts = {
      nonce,
      identity,
      role: "operator" as const,
      scopes: PHONE_SCOPES,
      auth: { platformToken: "platform-token-dup" }, // secret-scan-ok: test fixture
      client: {
        id: "player-one-ios",
        version: "1.0.0",
        platform: "ios",
        deviceFamily: "iPhone",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    };
    sendSignedConnect(ws, { ...connectOpts, id: "req-1" });
    await waitForGate(entered.wait, "first helloOnboarding hook");

    sendSignedConnect(ws, { ...connectOpts, id: "req-2" });
    const closeResult = await closedPromise;
    expect(closeResult.code).toBe(1008);
    expect(closeResult.reason).toBe("handshake already in progress");

    release.open();
    await expect.poll(() => countDevicesSigningInForTest(), { timeout: 5_000 }).toBe(0);

    expect(clients.size).toBe(0);
    expect(responses.some((res) => res.ok === true)).toBe(false);
    expect(responses.some((res) => res.id === "req-2" && res.ok === false)).toBe(true);
    expect(await getPairedDevice(identity.deviceId)).toBeNull();
  });

  it("rejects pipelined node and operator connect frames on one socket without registering a node", async () => {
    const identity = loadOrCreateDeviceIdentity(path.join(tmpDir, "mixed-dup.json"));
    setProcessPlatformTokenVerifier({
      verifyPlatformToken: async (): Promise<PlatformTokenVerdict> => ({
        ok: true,
        claims: {
          subject: "user-mixed",
          deviceId: "platform-dev-mixed",
          appRole: "admin",
          email: "mixed@example.com",
          name: "Mixed",
          expiresAtMs: Date.now() + 300_000,
        },
      }),
    });
    hooks.helloOnboarding = async () => ({ hasCredentials: true, onboarded: true });

    const { ws, nonce, responses } = await openWsAndReadChallenge(port);
    openClientSockets.push(ws);
    const closedPromise = waitForClose(ws);

    sendSignedConnect(ws, {
      id: "req-node",
      nonce,
      identity,
      role: "node",
      scopes: [],
      auth: { platformToken: "platform-token-mixed" }, // secret-scan-ok: test fixture
      client: {
        id: "player-one-ios",
        version: "1.0.0",
        platform: "ios",
        deviceFamily: "iPhone",
        mode: GATEWAY_CLIENT_MODES.NODE,
      },
    });
    sendSignedConnect(ws, {
      id: "req-op",
      nonce,
      identity,
      role: "operator",
      scopes: PHONE_SCOPES,
      auth: { platformToken: "platform-token-mixed" }, // secret-scan-ok: test fixture
      client: {
        id: "player-one-ios",
        version: "1.0.0",
        platform: "ios",
        deviceFamily: "iPhone",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });

    const closeResult = await closedPromise;
    expect(closeResult.code).toBe(1008);
    expect(closeResult.reason).toBe("handshake already in progress");
    await expect.poll(() => countDevicesSigningInForTest(), { timeout: 5_000 }).toBe(0);
    expect(clients.size).toBe(0);
    expect(registerNode).not.toHaveBeenCalled();
    expect(responses.some((res) => res.ok === true)).toBe(false);
  });

  it("refuses an in-flight handshake when the device is revoked during hello onboarding", async () => {
    const { identity, deviceToken } = await pairDevice("mid-revoke");
    const entered = createGate();
    const release = createGate();
    hooks.helloOnboarding = async () => {
      entered.open();
      await release.wait;
      return { hasCredentials: true, onboarded: true };
    };

    const { ws, nonce, responses } = await openWsAndReadChallenge(port);
    openClientSockets.push(ws);
    const closedPromise = waitForClose(ws);

    sendSignedConnect(ws, {
      nonce,
      identity,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      auth: { deviceToken },
      client: {
        id: GATEWAY_CLIENT_NAMES.TEST,
        version: "1.0.0",
        platform: "linux",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });

    await waitForGate(entered.wait, "helloOnboarding hook");
    await removePairedDevice(identity.deviceId, undefined, { revoke: true });
    recordDeviceAccessEnded(identity.deviceId);
    release.open();

    const closeResult = await closedPromise;
    expect(closeResult.code).toBe(1008);
    expect(closeResult.reason).toBe("device revoked");
    expect(clients.size).toBe(0);
    expect(responses.some((res) => res.ok === true)).toBe(false);
    expect(responses.some((res) => res.error?.details?.code === ConnectErrorDetailCodes.DEVICE_REVOKED)).toBe(true);
    await expect
      .poll(() => listSystemPresence().find((entry) => entry.deviceId === identity.deviceId)?.reason, {
        timeout: 5_000,
      })
      .toBe("disconnect");
  });

  it("refuses an in-flight handshake when device.token.revoke runs before ensureDeviceToken", async () => {
    const { identity, deviceToken } = await pairDevice("mid-token-revoke");
    const entered = createGate();
    const release = createGate();
    hooks.ensureDeviceToken = async () => {
      entered.open();
      await release.wait;
    };
    hooks.helloOnboarding = async () => ({ hasCredentials: true, onboarded: true });

    const { ws, nonce, responses } = await openWsAndReadChallenge(port);
    openClientSockets.push(ws);
    const closedPromise = waitForClose(ws);

    sendSignedConnect(ws, {
      nonce,
      identity,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      auth: { deviceToken },
      client: {
        id: GATEWAY_CLIENT_NAMES.TEST,
        version: "1.0.0",
        platform: "linux",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });

    await waitForGate(entered.wait, "ensureDeviceToken hook");
    await revokeDeviceToken({ deviceId: identity.deviceId, role: "operator" });
    release.open();

    const closeResult = await closedPromise;
    expect(closeResult.code).toBe(1008);
    expect(closeResult.reason).toBe("device revoked");
    expect(clients.size).toBe(0);
    expect(responses.some((res) => res.ok === true)).toBe(false);
    expect(responses.some((res) => res.error?.details?.code === ConnectErrorDetailCodes.DEVICE_REVOKED)).toBe(true);
  });

  it("refuses an in-flight node handshake when the device is forgotten mid-handshake", async () => {
    const { identity, deviceToken } = await pairDevice("mid-forget-node", "node", []);
    const entered = createGate();
    const release = createGate();
    hooks.helloOnboarding = async () => {
      entered.open();
      await release.wait;
      return undefined;
    };

    const { ws, nonce, responses } = await openWsAndReadChallenge(port);
    openClientSockets.push(ws);
    const closedPromise = waitForClose(ws);

    sendSignedConnect(ws, {
      nonce,
      identity,
      role: "node",
      scopes: [],
      auth: { deviceToken },
      client: {
        id: GATEWAY_CLIENT_NAMES.NODE_HOST,
        version: "1.0.0",
        platform: "linux",
        mode: GATEWAY_CLIENT_MODES.NODE,
      },
    });

    await waitForGate(entered.wait, "helloOnboarding hook");
    await removePairedDevice(identity.deviceId, undefined, { revoke: false });
    release.open();

    const closeResult = await closedPromise;
    expect(closeResult.code).toBe(1008);
    expect(closeResult.reason).toBe("device unpaired");
    expect(clients.size).toBe(0);
    expect(registerNode).not.toHaveBeenCalled();
    expect(responses.some((res) => res.ok === true)).toBe(false);
  });

  it("refuses a platform-token handshake revoked during renewal-key cleanup", async () => {
    const identity = loadOrCreateDeviceIdentity(path.join(tmpDir, "mid-platform-revoke.json"));
    const req = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "operator",
      scopes: PHONE_SCOPES,
      clientId: "player-one-ios",
      clientMode: GATEWAY_CLIENT_MODES.UI,
      platform: "ios",
      deviceFamily: "iPhone",
    });
    await approveDevicePairing(req.request.requestId);

    setProcessPlatformTokenVerifier({
      verifyPlatformToken: async (): Promise<PlatformTokenVerdict> => ({
        ok: true,
        claims: {
          subject: "user-plat-revoke",
          deviceId: "platform-dev-revoke",
          appRole: "admin",
          email: "plat@example.com",
          name: "Plat",
          expiresAtMs: Date.now() + 300_000,
        },
      }),
    });

    hooks.helloOnboarding = async () => ({ hasCredentials: true, onboarded: true });
    const entered = createGate();
    const release = createGate();
    hooks.revokeCompanionKeys = async () => {
      entered.open();
      await release.wait;
    };

    const { ws, nonce, responses } = await openWsAndReadChallenge(port);
    openClientSockets.push(ws);
    const closedPromise = waitForClose(ws);

    sendSignedConnect(ws, {
      nonce,
      identity,
      role: "operator",
      scopes: PHONE_SCOPES,
      auth: { platformToken: "platform-token-mid-revoke" }, // secret-scan-ok: test fixture
      client: {
        id: "player-one-ios",
        version: "1.0.0",
        platform: "ios",
        deviceFamily: "iPhone",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });

    await waitForGate(entered.wait, "revokeCompanionKeys hook");
    await removePairedDevice(identity.deviceId, undefined, { revoke: true });
    recordDeviceAccessEnded(identity.deviceId);
    release.open();

    const closeResult = await closedPromise;
    expect(closeResult.code).toBe(1008);
    expect(closeResult.reason).toBe("device revoked");
    await expect.poll(() => countDevicesSigningInForTest(), { timeout: 5_000 }).toBe(0);
    expect(clients.size).toBe(0);
    expect(responses.some((res) => res.ok === true)).toBe(false);
    expect(await getPairedDevice(identity.deviceId)).toBeNull();
    expect(await isDeviceRevoked(identity.deviceId)).toBe(true);
  });

  it("refuses an in-flight handshake when platform session ends, while allowing a subsequent fresh sign-in", async () => {
    const { identity, deviceToken } = await pairDevice("mid-platform-session-end");
    const entered = createGate();
    const release = createGate();
    let gateUsed = false;
    hooks.helloOnboarding = async () => {
      if (!gateUsed) {
        gateUsed = true;
        entered.open();
        await release.wait;
      }
      return { hasCredentials: true, onboarded: true };
    };

    const first = await openWsAndReadChallenge(port);
    openClientSockets.push(first.ws);
    const firstClosed = waitForClose(first.ws);

    sendSignedConnect(first.ws, {
      nonce: first.nonce,
      identity,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      auth: { deviceToken },
      client: {
        id: GATEWAY_CLIENT_NAMES.TEST,
        version: "1.0.0",
        platform: "linux",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });

    await waitForGate(entered.wait, "helloOnboarding hook");
    // Mirrors `onPlatformSessionEnded`: rotates the operator token and records the ending without denylisting.
    const rotated = await rotateDeviceToken({ deviceId: identity.deviceId, role: "operator" });
    expect(rotated.ok).toBe(true);
    recordDeviceAccessEnded(identity.deviceId);
    release.open();

    const closeResult = await firstClosed;
    expect(closeResult.code).toBe(1008);
    expect(closeResult.reason).toBe(SIGN_IN_ENDED_CLOSE_REASON);
    expect(clients.size).toBe(0);
    expect(first.responses.some((res) => res.ok === true)).toBe(false);

    // A fresh handshake started after the ending with the new token still succeeds normally.
    const nextToken = rotated.ok ? rotated.entry.token : "";
    const second = await openWsAndReadChallenge(port);
    openClientSockets.push(second.ws);
    sendSignedConnect(second.ws, {
      nonce: second.nonce,
      identity,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      auth: { deviceToken: nextToken },
      client: {
        id: GATEWAY_CLIENT_NAMES.TEST,
        version: "1.0.0",
        platform: "linux",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });
    await expect.poll(() => second.responses.some((res) => res.ok === true), { timeout: 5_000 }).toBe(true);
    expect(clients.size).toBe(1);
    const secondClose = waitForClose(second.ws);
    second.ws.close();
    await secondClose;
    await expect.poll(() => clients.size, { timeout: 5_000 }).toBe(0);
  });

  it("still connects a normal single-handshake platform client and retires its device token on close", async () => {
    const identity = loadOrCreateDeviceIdentity(path.join(tmpDir, "normal-platform.json"));
    setProcessPlatformTokenVerifier({
      verifyPlatformToken: async (): Promise<PlatformTokenVerdict> => ({
        ok: true,
        claims: {
          subject: "user-ok",
          deviceId: "platform-dev-ok",
          appRole: "admin",
          email: "ok@example.com",
          name: "Ok",
          expiresAtMs: Date.now() + 300_000,
        },
      }),
    });
    hooks.helloOnboarding = async () => ({ hasCredentials: true, onboarded: true });

    const { ws, nonce, responses } = await openWsAndReadChallenge(port);
    openClientSockets.push(ws);
    sendSignedConnect(ws, {
      nonce,
      identity,
      role: "operator",
      scopes: PHONE_SCOPES,
      auth: { platformToken: "platform-token-ok" }, // secret-scan-ok: test fixture
      client: {
        id: "player-one-ios",
        version: "1.0.0",
        platform: "ios",
        deviceFamily: "iPhone",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });

    await expect.poll(() => responses.some((res) => res.ok === true), { timeout: 5_000 }).toBe(true);
    expect(clients.size).toBe(1);
    const issuedToken = responses.find((res) => res.ok === true)?.payload?.auth?.deviceToken ?? "";
    expect(issuedToken).toBeTruthy();

    const closedPromise = waitForClose(ws);
    ws.close();
    await closedPromise;
    await expect.poll(() => clients.size, { timeout: 5_000 }).toBe(0);
    await expect
      .poll(
        async () =>
          (
            await verifyDeviceToken({
              deviceId: identity.deviceId,
              token: issuedToken,
              role: "operator",
              scopes: PHONE_SCOPES,
            })
          ).ok,
        { timeout: 5_000 },
      )
      .toBe(false);
  });

  it("refuses an in-flight handshake when removePairedDevice persists mid-check and stalls in post-persist cleanup", async () => {
    const { identity, deviceToken } = await pairDevice("mid-post-persist-remove");
    hooks.helloOnboarding = async () => ({ hasCredentials: true, onboarded: true });

    // Hold the handshake right AFTER the pre-registration `isDeviceRevoked` read returns false
    // (the second `isDeviceRevoked` call on this handshake, after `helloOnboarding`).
    const readDone = createGate();
    const releaseRead = createGate();
    let revokeChecks = 0;
    hooks.afterIsDeviceRevoked = async (id) => {
      if (id === identity.deviceId) {
        revokeChecks += 1;
        if (revokeChecks === 2) {
          readDone.open();
          await releaseRead.wait;
        }
      }
    };

    // Stall `removePairedDevice` inside `dropWhatHangsOffDevice` AFTER `persistState` finishes
    // so `removePairedDevice` has NOT returned to its caller yet when the handshake resumes.
    const cleanupEntered = createGate();
    const releaseCleanup = createGate();
    hooks.removePushRegistrations = async () => {
      cleanupEntered.open();
      await releaseCleanup.wait;
    };

    const { ws, nonce, responses } = await openWsAndReadChallenge(port);
    openClientSockets.push(ws);
    const closedPromise = waitForClose(ws);

    sendSignedConnect(ws, {
      nonce,
      identity,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      auth: { deviceToken },
      client: {
        id: GATEWAY_CLIENT_NAMES.TEST,
        version: "1.0.0",
        platform: "linux",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });

    await waitForGate(readDone.wait, "pre-registration isDeviceRevoked read");
    const removalPromise = removePairedDevice(identity.deviceId, undefined, { revoke: true });
    await waitForGate(cleanupEntered.wait, "removePairedDevice post-persist cleanup");

    // Resume the handshake BEFORE `removePairedDevice` returns: the synchronous pre-persist mark
    // must block registration without waiting for `removePairedDevice` or `closeDeviceConnections`.
    releaseRead.open();
    const closeResult = await closedPromise;
    expect(closeResult.code).toBe(1008);
    expect(closeResult.reason).toBe(SIGN_IN_ENDED_CLOSE_REASON);
    expect(clients.size).toBe(0);
    expect(responses.some((res) => res.ok === true)).toBe(false);

    releaseCleanup.open();
    await removalPromise;
    await expect
      .poll(() => listSystemPresence().find((entry) => entry.deviceId === identity.deviceId)?.reason, {
        timeout: 5_000,
      })
      .toBe("disconnect");
  });

  it("refuses an in-flight handshake when forgetStaleDevices removes the stale row while post-persist cleanup runs", async () => {
    const { identity, deviceToken } = await pairDevice("mid-forget-stale");
    hooks.helloOnboarding = async () => ({ hasCredentials: true, onboarded: true });

    const readDone = createGate();
    const releaseRead = createGate();
    let revokeChecks = 0;
    hooks.afterIsDeviceRevoked = async (id) => {
      if (id === identity.deviceId) {
        revokeChecks += 1;
        if (revokeChecks === 2) {
          readDone.open();
          await releaseRead.wait;
        }
      }
    };

    const cleanupEntered = createGate();
    const releaseCleanup = createGate();
    hooks.removePushRegistrations = async () => {
      cleanupEntered.open();
      await releaseCleanup.wait;
    };

    const { ws, nonce, responses } = await openWsAndReadChallenge(port);
    openClientSockets.push(ws);
    const closedPromise = waitForClose(ws);

    sendSignedConnect(ws, {
      nonce,
      identity,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      auth: { deviceToken },
      client: {
        id: GATEWAY_CLIENT_NAMES.TEST,
        version: "1.0.0",
        platform: "linux",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });

    await waitForGate(readDone.wait, "pre-registration isDeviceRevoked read");
    const forgetPromise = forgetStaleDevices({
      connectedDeviceIds: new Set(),
      now: Date.now() + (STALE_AFTER_DAYS + 2) * 24 * 60 * 60 * 1000,
    });
    await waitForGate(cleanupEntered.wait, "forgetStaleDevices post-persist cleanup");

    releaseRead.open();
    const closeResult = await closedPromise;
    expect(closeResult.code).toBe(1008);
    expect(closeResult.reason).toBe(SIGN_IN_ENDED_CLOSE_REASON);
    expect(clients.size).toBe(0);
    expect(responses.some((res) => res.ok === true)).toBe(false);

    releaseCleanup.open();
    const { forgotten } = await forgetPromise;
    expect(forgotten).toContain(identity.deviceId);
    await expect
      .poll(() => listSystemPresence().find((entry) => entry.deviceId === identity.deviceId)?.reason, {
        timeout: 5_000,
      })
      .toBe("disconnect");
  });

  it("records both key id and platform revocation id directly when removing a platform-bound device", async () => {
    const { identity } = await pairDevice("platform-bound-ending");
    const bound = await bindPairedDeviceToPlatformDevice(identity.deviceId, {
      deviceId: "plat-dev-ending-1",
      subject: "user-ending-1",
    });
    expect(bound.kind).toBe("bound");

    const before = deviceAccessMark();
    await removePairedDevice(identity.deviceId, undefined, { revoke: true });

    expect(deviceAccessEndedSince(before, { deviceId: identity.deviceId })).toBe(true);
    expect(
      deviceAccessEndedSince(before, {
        deviceId: "unrelated-key",
        platformDeviceId: platformDeviceRevocationId("plat-dev-ending-1"),
      }),
    ).toBe(true);
  });
});
