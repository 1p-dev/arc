import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
  type DeviceIdentity,
} from "../../infra/device-identity.js";
import { approveDevicePairing, getPairedDevice, requestDevicePairing } from "../../infra/device-pairing.js";
import { listSystemPresence } from "../../infra/system-presence.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import { buildDeviceAuthPayloadV3 } from "../device-auth.js";
import { setProcessPlatformTokenVerifier } from "../platform-token-process.js";
import type { PlatformTokenVerdict } from "../platform-token.js";
import { PROTOCOL_VERSION } from "../protocol/index.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { attachGatewayWsConnectionHandler } from "./ws-connection.js";
import { countDevicesSigningInForTest } from "./ws-connection/platform-sign-in-writes.js";
import type { GatewayWsClient } from "./ws-types.js";

/**
 * Sentinel delay used so the test can capture the exact `handshakeTimer`
 * registered by `ws-connection.ts` and trigger it deterministically once the
 * connect handler reaches the hook under test, avoiding wall-clock races on
 * loaded hosts before the hook is entered.
 */
const CONTROLLED_HANDSHAKE_TIMEOUT_MS = 60_123;
const WAIT_MS = scaleTestTimeout(10_000);

type CapturedHandshakeTimer = {
  handle: ReturnType<typeof globalThis.setTimeout>;
  cleared: boolean;
  fire: () => void;
};

const hooks = vi.hoisted(() => ({
  helloOnboarding: undefined as
    | undefined
    | (() => Promise<{ hasCredentials: boolean; onboarded: boolean } | undefined>),
  ensureDeviceToken: undefined as undefined | (() => Promise<void>),
  onEnsureDeviceTokenDone: undefined as undefined | (() => void),
  markDevicePairingConnected: undefined as undefined | (() => Promise<void>),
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
      try {
        await hooks.ensureDeviceToken?.();
        return await actual.ensureDeviceToken(...args);
      } finally {
        hooks.onEnsureDeviceTokenDone?.();
      }
    },
    markDevicePairingConnected: async (...args: Parameters<typeof actual.markDevicePairingConnected>) => {
      await hooks.markDevicePairingConnected?.();
      return await actual.markDevicePairingConnected(...args);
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

function createGate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

function waitForGate(
  promise: Promise<void>,
  label: string,
  closedPromise?: Promise<{ code: number; reason: string }>,
  timeoutMs = WAIT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(`timed out waiting for ${label}`))), timeoutMs);
    promise.then(
      () => finish(resolve),
      (err) => finish(() => reject(err)),
    );
    closedPromise?.then(
      ({ code, reason }) => finish(() => reject(new Error(`socket closed before ${label} (${code} ${reason})`))),
      () => {},
    );
  });
}

function waitForClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("socket did not close in time")), WAIT_MS);
    ws.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

async function openWsAndReadChallenge(port: number): Promise<{ ws: WebSocket; nonce: string }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const noncePromise = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for connect.challenge")), WAIT_MS);
    const onMessage = (raw: unknown) => {
      try {
        const parsed = JSON.parse(String(raw)) as { type?: string; event?: string; payload?: { nonce?: string } };
        if (
          parsed.type === "event" &&
          parsed.event === "connect.challenge" &&
          typeof parsed.payload?.nonce === "string"
        ) {
          clearTimeout(timer);
          ws.off("message", onMessage);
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
    const timer = setTimeout(() => reject(new Error("timeout waiting for ws open")), WAIT_MS);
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
  return { ws, nonce };
}

function sendSignedConnect(
  ws: WebSocket,
  params: {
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
) {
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
      id: randomUUID(),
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
}

describe("ws-connection handshake timeout ghost-socket guard", () => {
  const GATEWAY_TOKEN = "handshake-timeout-fixture"; // secret-scan-ok: test fixture
  let tmpDir: string;
  let prevStateDir: string | undefined;
  let prevConfigPath: string | undefined;
  let prevHandshakeTimeout: string | undefined;
  let wss: WebSocketServer;
  let port: number;
  let clients: Set<GatewayWsClient>;
  let broadcast: ReturnType<typeof createGatewayBroadcaster>["broadcast"];
  let registerNode: ReturnType<typeof vi.fn>;
  let serverSocketSends: Array<{ socket: WebSocket; frames: string[] }>;
  const openClientSockets: WebSocket[] = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let capturedHandshakeTimers: CapturedHandshakeTimer[] = [];

  function fireHandshakeTimeout(index = 0): void {
    const entry = capturedHandshakeTimers[index];
    if (!entry) {
      throw new Error(`expected captured handshake timer at index ${index}`);
    }
    entry.fire();
  }

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-conn-timeout-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    prevHandshakeTimeout = process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(tmpDir, "1p.json");
    process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = String(CONTROLLED_HANDSHAKE_TIMEOUT_MS);

    capturedHandshakeTimers = [];
    const wrappedSetTimeout = (
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ): ReturnType<typeof origSetTimeout> => {
      const handle = origSetTimeout(callback, delay, ...args);
      if (delay === CONTROLLED_HANDSHAKE_TIMEOUT_MS && typeof callback === "function") {
        const entry: CapturedHandshakeTimer = {
          handle,
          cleared: false,
          fire: () => {
            if (entry.cleared) {
              throw new Error("handshake timer was already cleared before firing");
            }
            entry.cleared = true;
            origClearTimeout(handle);
            callback(...args);
          },
        };
        capturedHandshakeTimers.push(entry);
      }
      return handle;
    };
    const wrappedClearTimeout = (handle?: Parameters<typeof origClearTimeout>[0]): void => {
      if (handle !== undefined) {
        const match = capturedHandshakeTimers.find((entry) => entry.handle === handle);
        if (match) {
          match.cleared = true;
        }
      }
      origClearTimeout(handle);
    };
    globalThis.setTimeout = Object.assign(wrappedSetTimeout, {
      __promisify__: origSetTimeout.__promisify__,
    }) as unknown as typeof globalThis.setTimeout;
    globalThis.clearTimeout = wrappedClearTimeout;

    clients = new Set<GatewayWsClient>();
    const broadcaster = createGatewayBroadcaster({ clients });
    broadcast = broadcaster.broadcast;
    registerNode = vi.fn((client: GatewayWsClient) => ({
      nodeId: client.connect.device?.id ?? client.connId,
      connId: client.connId,
      connectedAtMs: Date.now(),
      caps: [],
      commands: [],
    }));
    serverSocketSends = [];

    wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    if (!addr || typeof addr === "string") {
      throw new Error("expected numeric ws server port");
    }
    port = addr.port;

    wss.on("connection", (serverSocket) => {
      const record = { socket: serverSocket, frames: [] as string[] };
      serverSocketSends.push(record);
      const originalSend = serverSocket.send.bind(serverSocket);
      serverSocket.send = ((data: unknown, ...rest: unknown[]) => {
        record.frames.push(String(data));
        return (originalSend as (...a: unknown[]) => void)(data, ...rest);
      }) as WebSocket["send"];
    });

    const logGateway = createSubsystemLogger("test/gateway");
    const logHealth = createSubsystemLogger("test/health");
    const logWsControl = createSubsystemLogger("test/ws");

    const buildRequestContext = (): GatewayRequestContext =>
      ({
        broadcast,
        nodeRegistry: {
          register: registerNode,
          unregister: vi.fn(),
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
        closeDeviceConnections: vi.fn(),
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
    hooks.onEnsureDeviceTokenDone = undefined;
    hooks.markDevicePairingConnected = undefined;
    hooks.revokeCompanionKeys = undefined;
    setProcessPlatformTokenVerifier(null);

    for (const entry of capturedHandshakeTimers.splice(0)) {
      origClearTimeout(entry.handle);
    }
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;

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

  it("does not add a closed socket to clients or broadcast to it when the connect handler outlasts the handshake timer", async () => {
    const identityPath = path.join(tmpDir, "op-ghost-identity.json");
    const identity = loadOrCreateDeviceIdentity(identityPath);
    const req = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      clientId: GATEWAY_CLIENT_NAMES.TEST,
      clientMode: GATEWAY_CLIENT_MODES.UI,
      platform: "linux",
    });
    await approveDevicePairing(req.request.requestId);
    const deviceToken = (await getPairedDevice(identity.deviceId))?.tokens?.operator?.token ?? "";
    expect(deviceToken).toBeTruthy();

    const entered = createGate();
    const release = createGate();
    hooks.helloOnboarding = async () => {
      entered.open();
      await release.wait;
      return { hasCredentials: true, onboarded: true };
    };

    const { ws, nonce } = await openWsAndReadChallenge(port);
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

    await waitForGate(entered.wait, "helloOnboarding hook", closedPromise);
    fireHandshakeTimeout();
    const closeResult = await closedPromise;
    expect(closeResult.code).toBe(1000);
    expect(closeResult.reason).toBe("handshake timeout");

    const framesBeforeRelease = serverSocketSends[0]?.frames.length ?? 0;
    release.open();

    // Presence is flipped to disconnect at the end of abortClosedHandshake(), after
    // markDevicePairingDisconnected() completes on disk.
    await expect
      .poll(() => listSystemPresence().find((entry) => entry.deviceId === identity.deviceId)?.reason, {
        timeout: WAIT_MS,
      })
      .toBe("disconnect");

    expect(clients.size).toBe(0);

    broadcast("tick", { ts: Date.now() });
    const framesAfterRelease = (serverSocketSends[0]?.frames ?? []).slice(framesBeforeRelease);
    expect(framesAfterRelease).toEqual([]);

    const presenceEntry = listSystemPresence().find((entry) => entry.deviceId === identity.deviceId);
    expect(presenceEntry?.reason).toBe("disconnect");
  });

  it("undoes the device connected stamp and skips node registration when a paired node stalls in markDevicePairingConnected past the handshake timer", async () => {
    const identityPath = path.join(tmpDir, "node-identity.json");
    const identity = loadOrCreateDeviceIdentity(identityPath);
    const req = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "node",
      scopes: [],
      clientId: GATEWAY_CLIENT_NAMES.NODE_HOST,
      clientMode: GATEWAY_CLIENT_MODES.NODE,
      platform: "linux",
    });
    await approveDevicePairing(req.request.requestId);
    const deviceToken = (await getPairedDevice(identity.deviceId))?.tokens?.node?.token ?? "";
    expect(deviceToken).toBeTruthy();

    const entered = createGate();
    const release = createGate();
    hooks.markDevicePairingConnected = async () => {
      entered.open();
      await release.wait;
    };

    const { ws, nonce } = await openWsAndReadChallenge(port);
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

    await waitForGate(entered.wait, "markDevicePairingConnected hook", closedPromise);
    fireHandshakeTimeout();
    const closeResult = await closedPromise;
    expect(closeResult.code).toBe(1000);
    expect(closeResult.reason).toBe("handshake timeout");

    const framesBeforeRelease = serverSocketSends[0]?.frames.length ?? 0;
    release.open();

    await expect
      .poll(async () => (await getPairedDevice(identity.deviceId))?.lastDisconnectedAtMs, { timeout: WAIT_MS })
      .toBeTypeOf("number");

    expect(clients.size).toBe(0);
    expect(registerNode).not.toHaveBeenCalled();

    broadcast("tick", { ts: Date.now() });
    expect((serverSocketSends[0]?.frames ?? []).slice(framesBeforeRelease)).toEqual([]);
  });

  it("skips markDevicePairingConnected and presence when a socket closes during ensureDeviceToken", async () => {
    const identityPath = path.join(tmpDir, "op-token-identity.json");
    const identity = loadOrCreateDeviceIdentity(identityPath);
    const req = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      clientId: GATEWAY_CLIENT_NAMES.TEST,
      clientMode: GATEWAY_CLIENT_MODES.UI,
      platform: "linux",
    });
    await approveDevicePairing(req.request.requestId);
    const deviceToken = (await getPairedDevice(identity.deviceId))?.tokens?.operator?.token ?? "";
    expect(deviceToken).toBeTruthy();

    const entered = createGate();
    const release = createGate();
    const ensureDone = createGate();
    hooks.ensureDeviceToken = async () => {
      entered.open();
      await release.wait;
    };
    hooks.onEnsureDeviceTokenDone = () => {
      ensureDone.open();
    };

    const { ws, nonce } = await openWsAndReadChallenge(port);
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

    await waitForGate(entered.wait, "ensureDeviceToken hook", closedPromise);
    fireHandshakeTimeout();
    const closeResult = await closedPromise;
    expect(closeResult.code).toBe(1000);
    expect(closeResult.reason).toBe("handshake timeout");

    release.open();
    await waitForGate(ensureDone.wait, "ensureDeviceToken completion");
    await new Promise((resolve) => setImmediate(resolve));

    expect(clients.size).toBe(0);
    const after = await getPairedDevice(identity.deviceId);
    expect(after?.lastConnectedAtMs).toBeUndefined();
    expect(
      listSystemPresence().some((entry) => entry.deviceId === identity.deviceId && entry.reason === "connect"),
    ).toBe(false);
  });

  it("does not register a platform connect whose socket closes during renewal-key revocation, and marks it disconnected", async () => {
    process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = String(scaleTestTimeout(5_000));
    const identityPath = path.join(tmpDir, "platform-revoke-identity.json");
    const identity = loadOrCreateDeviceIdentity(identityPath);
    const phoneScopes = ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"];
    const req = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "operator",
      scopes: phoneScopes,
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
          subject: "user-revoke-close",
          deviceId: "platform-dev-revoke-close",
          appRole: "admin",
          email: "user@example.com",
          name: "User",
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

    const { ws, nonce } = await openWsAndReadChallenge(port);
    openClientSockets.push(ws);
    const closedPromise = waitForClose(ws);

    sendSignedConnect(ws, {
      nonce,
      identity,
      role: "operator",
      scopes: phoneScopes,
      auth: { platformToken: "platform-token-fixture" }, // secret-scan-ok: test fixture
      client: {
        id: "player-one-ios",
        version: "1.0.0",
        platform: "ios",
        deviceFamily: "iPhone",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });

    await waitForGate(entered.wait, "revokeCompanionKeys hook", closedPromise);
    ws.close();
    await closedPromise;

    const framesBeforeRelease = serverSocketSends[0]?.frames.length ?? 0;
    release.open();

    // Presence is written last, after the disconnected stamp, and platformWrites.leave()
    // finishes in the connect handler's finally block.
    await expect
      .poll(() => listSystemPresence().find((entry) => entry.deviceId === identity.deviceId)?.reason, {
        timeout: WAIT_MS,
      })
      .toBe("disconnect");
    await expect.poll(() => countDevicesSigningInForTest(), { timeout: WAIT_MS }).toBe(0);
    const pairedAfter = await getPairedDevice(identity.deviceId);
    expect(pairedAfter?.lastDisconnectedAtMs).toBeTypeOf("number");
    expect(pairedAfter?.platformSignIn).toBeUndefined();

    expect(clients.size).toBe(0);
    broadcast("tick", { ts: Date.now() });
    expect((serverSocketSends[0]?.frames ?? []).slice(framesBeforeRelease)).toEqual([]);
    const presenceEntry = listSystemPresence().find((entry) => entry.deviceId === identity.deviceId);
    expect(presenceEntry?.reason).toBe("disconnect");
  });

  it("keeps a newer live connection registered and present when an earlier stalled connect aborts (new key)", async () => {
    const identityPath = path.join(tmpDir, "platform-supersede-new-identity.json");
    const identity = loadOrCreateDeviceIdentity(identityPath);
    const phoneScopes = ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"];

    setProcessPlatformTokenVerifier({
      verifyPlatformToken: async (): Promise<PlatformTokenVerdict> => ({
        ok: true,
        claims: {
          subject: "user-supersede-new",
          deviceId: "platform-dev-supersede-new",
          appRole: "admin",
          email: "user@example.com",
          name: "User",
          expiresAtMs: Date.now() + 300_000,
        },
      }),
    });

    hooks.helloOnboarding = async () => ({ hasCredentials: true, onboarded: true });
    const entered = createGate();
    const release = createGate();
    let ensureCalls = 0;
    hooks.ensureDeviceToken = async () => {
      ensureCalls += 1;
      if (ensureCalls === 1) {
        entered.open();
        await release.wait;
      }
    };

    // Socket A pairs its new key and binds, then stalls past the handshake timer.
    const first = await openWsAndReadChallenge(port);
    openClientSockets.push(first.ws);
    const firstClosed = waitForClose(first.ws);
    sendSignedConnect(first.ws, {
      nonce: first.nonce,
      identity,
      role: "operator",
      scopes: phoneScopes,
      auth: { platformToken: "platform-token-a" }, // secret-scan-ok: test fixture
      client: {
        id: "player-one-ios",
        version: "1.0.0",
        platform: "ios",
        deviceFamily: "iPhone",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });

    await waitForGate(entered.wait, "first ensureDeviceToken hook", firstClosed);
    fireHandshakeTimeout(0);
    const firstCloseResult = await firstClosed;
    expect(firstCloseResult.code).toBe(1000);
    expect(firstCloseResult.reason).toBe("handshake timeout");

    // Socket B reconnects for the same device and registers cleanly while A is still paused.
    // Only the first sign-in is meant to time out.
    process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = String(scaleTestTimeout(10_000));
    const second = await openWsAndReadChallenge(port);
    openClientSockets.push(second.ws);
    sendSignedConnect(second.ws, {
      nonce: second.nonce,
      identity,
      role: "operator",
      scopes: phoneScopes,
      auth: { platformToken: "platform-token-b" }, // secret-scan-ok: test fixture
      client: {
        id: "player-one-ios",
        version: "1.0.0",
        platform: "ios",
        deviceFamily: "iPhone",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });
    await expect.poll(() => clients.size, { timeout: WAIT_MS }).toBe(1);

    // Resume A and wait for its abort + platformWrites.leave() undo to settle after B is live.
    release.open();
    await expect.poll(() => countDevicesSigningInForTest(), { timeout: WAIT_MS }).toBe(0);

    expect(clients.size).toBe(1);
    const presenceEntry = listSystemPresence().find((entry) => entry.deviceId === identity.deviceId);
    expect(presenceEntry?.reason).toBe("connect");
  });

  it("keeps a newer live connection present and not stamped disconnected when an earlier stalled connect aborts (old-way paired key)", async () => {
    const identityPath = path.join(tmpDir, "platform-supersede-old-identity.json");
    const identity = loadOrCreateDeviceIdentity(identityPath);
    const phoneScopes = ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"];
    const req = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "operator",
      scopes: phoneScopes,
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
          subject: "user-supersede-old",
          deviceId: "platform-dev-supersede-old",
          appRole: "admin",
          email: "user@example.com",
          name: "User",
          expiresAtMs: Date.now() + 300_000,
        },
      }),
    });

    hooks.helloOnboarding = async () => ({ hasCredentials: true, onboarded: true });
    const entered = createGate();
    const release = createGate();
    let ensureCalls = 0;
    hooks.ensureDeviceToken = async () => {
      ensureCalls += 1;
      if (ensureCalls === 1) {
        entered.open();
        await release.wait;
      }
    };

    // Socket A binds an old-way paired record (previous = null), then stalls past the handshake timer.
    const first = await openWsAndReadChallenge(port);
    openClientSockets.push(first.ws);
    const firstClosed = waitForClose(first.ws);
    sendSignedConnect(first.ws, {
      nonce: first.nonce,
      identity,
      role: "operator",
      scopes: phoneScopes,
      auth: { platformToken: "platform-token-old-a" }, // secret-scan-ok: test fixture
      client: {
        id: "player-one-ios",
        version: "1.0.0",
        platform: "ios",
        deviceFamily: "iPhone",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });

    await waitForGate(entered.wait, "first old-way ensureDeviceToken hook", firstClosed);
    fireHandshakeTimeout(0);
    const firstCloseResult = await firstClosed;
    expect(firstCloseResult.code).toBe(1000);
    expect(firstCloseResult.reason).toBe("handshake timeout");

    // Socket B reconnects with the same platform identity and registers cleanly.
    // Only the first sign-in is meant to time out.
    process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = String(scaleTestTimeout(10_000));
    const second = await openWsAndReadChallenge(port);
    openClientSockets.push(second.ws);
    sendSignedConnect(second.ws, {
      nonce: second.nonce,
      identity,
      role: "operator",
      scopes: phoneScopes,
      auth: { platformToken: "platform-token-old-b" }, // secret-scan-ok: test fixture
      client: {
        id: "player-one-ios",
        version: "1.0.0",
        platform: "ios",
        deviceFamily: "iPhone",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
    });
    await expect.poll(() => clients.size, { timeout: WAIT_MS }).toBe(1);

    // Resume A and wait for its abort + platformWrites.leave() undo to finish; B must stay untouched.
    release.open();
    await expect.poll(() => countDevicesSigningInForTest(), { timeout: WAIT_MS }).toBe(0);

    expect(clients.size).toBe(1);
    expect((await getPairedDevice(identity.deviceId))?.lastDisconnectedAtMs).toBeUndefined();
    const presenceEntry = listSystemPresence().find((entry) => entry.deviceId === identity.deviceId);
    expect(presenceEntry?.reason).toBe("connect");
  });

  it("completes a slow handshake that finishes inside the handshake timeout window", async () => {
    process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = String(scaleTestTimeout(5_000));
    const identityPath = path.join(tmpDir, "slow-ok-identity.json");
    const identity = loadOrCreateDeviceIdentity(identityPath);
    const req = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      clientId: GATEWAY_CLIENT_NAMES.TEST,
      clientMode: GATEWAY_CLIENT_MODES.UI,
      platform: "linux",
    });
    await approveDevicePairing(req.request.requestId);
    const deviceToken = (await getPairedDevice(identity.deviceId))?.tokens?.operator?.token ?? "";
    expect(deviceToken).toBeTruthy();

    hooks.ensureDeviceToken = async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    };
    hooks.helloOnboarding = async () => ({ hasCredentials: true, onboarded: true });

    const { ws, nonce } = await openWsAndReadChallenge(port);
    openClientSockets.push(ws);
    const helloPromise = new Promise<{ ok?: boolean; payload?: { type?: string } }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for hello-ok")), WAIT_MS);
      const onMessage = (raw: unknown) => {
        try {
          const parsed = JSON.parse(String(raw)) as { type?: string; ok?: boolean; payload?: { type?: string } };
          if (parsed.type === "res") {
            clearTimeout(timer);
            ws.off("message", onMessage);
            resolve(parsed);
          }
        } catch {
          /* ignore */
        }
      };
      ws.on("message", onMessage);
      ws.once("close", (code, reason) => {
        clearTimeout(timer);
        reject(new Error(`closed unexpectedly (${code} ${reason.toString()})`));
      });
    });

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

    const res = await helloPromise;
    expect(res.ok).toBe(true);
    expect(res.payload?.type).toBe("hello-ok");
    expect(clients.size).toBe(1);
    const presenceEntry = listSystemPresence().find((entry) => entry.deviceId === identity.deviceId);
    expect(presenceEntry?.reason).toBe("connect");
    const after = await getPairedDevice(identity.deviceId);
    expect(after?.lastConnectedAtMs).toBeTypeOf("number");
    expect(after?.lastDisconnectedAtMs).toBeUndefined();
  });
});
