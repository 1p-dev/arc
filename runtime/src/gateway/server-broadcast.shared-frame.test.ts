import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import type { PlayerOneConfig } from "../config/config.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import { markOwnerFailureChatErrorPayload } from "./owner-failure-visibility.js";
import type { PlatformCallerSessionLookup } from "./platform-caller-session.js";
import { openPlatformCallerConnection } from "./platform-caller.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import { resolveGatewayWsPerMessageDeflate } from "./ws-compression.js";

/**
 * A broadcast is encoded once per distinct view and shared only among
 * recipients that see the same bytes. Read back over real sockets too, because
 * a buffer sent carelessly arrives as a binary message, which no client reads.
 */

const SOFTWARE_ACTOR = "product:fold";
const SOFTWARE_OWN_SESSION = "agent:main:software:shared-frame-1";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

function clientOn(
  socket: unknown,
  connId: string,
  opts?: { scopes?: string[]; internal?: GatewayWsClient["internal"] },
): GatewayWsClient {
  return {
    socket: socket as GatewayWsClient["socket"],
    connect: { role: "operator", scopes: opts?.scopes ?? [READ_SCOPE] } as unknown as GatewayWsClient["connect"],
    connId,
    ...(opts?.internal ? { internal: opts.internal } : {}),
  };
}

function fakeSocket() {
  return { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
}

function frameText(frame: unknown): string {
  return Buffer.isBuffer(frame) ? frame.toString("utf8") : "";
}

function softwareClientOn(socket: unknown, connId: string, actor = SOFTWARE_ACTOR): GatewayWsClient {
  const conn = openPlatformCallerConnection({
    actor,
    expiresAtMs: Date.now() + 300_000,
    token: "test-platform-caller-token", // secret-scan-ok: inert test fixture
    checker: {
      check: async () => ({
        outcome: "allow",
        actor,
        expiresAtMs: Date.now() + 300_000,
      }),
    },
    onExpired: vi.fn(),
  });
  cleanups.push(() => conn.end());
  return clientOn(socket, connId, {
    scopes: [READ_SCOPE, WRITE_SCOPE],
    internal: { platformCaller: conn },
  });
}

const fakePlatformSessions: PlatformCallerSessionLookup = (sessionKey) => {
  const canonicalKey = sessionKey.trim().toLowerCase();
  if (canonicalKey === SOFTWARE_OWN_SESSION) {
    return {
      cfg: {} as PlayerOneConfig,
      canonicalKey,
      entry: {
        sessionId: "session-software-own",
        updatedAt: 1,
        messageOrigin: "api",
        startedBy: `software:${SOFTWARE_ACTOR}`,
      },
    };
  }
  return {
    cfg: {} as PlayerOneConfig,
    canonicalKey,
    entry: {
      sessionId: "session-operator-main",
      updatedAt: 1,
    },
  };
};

/** `count` real connections, and the server's side of each. */
async function connectClients(count: number) {
  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    perMessageDeflate: resolveGatewayWsPerMessageDeflate({}),
  });
  cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const { port } = wss.address() as AddressInfo;

  const received: Array<Array<{ text: string; isBinary: boolean }>> = [];
  const serverSides: WebSocket[] = [];
  for (let index = 0; index < count; index += 1) {
    const accepted = new Promise<WebSocket>((resolve) => wss.once("connection", resolve));
    const peer = new WebSocket(`ws://127.0.0.1:${port}`);
    cleanups.push(() => peer.terminate());
    const messages: Array<{ text: string; isBinary: boolean }> = [];
    peer.on("message", (data: Buffer, isBinary: boolean) => messages.push({ text: data.toString("utf8"), isBinary }));
    received.push(messages);
    serverSides.push(await accepted);
  }
  return { received, serverSides };
}

describe("a broadcast's frame", () => {
  it("is one buffer, shared by every recipient", () => {
    const sockets = Array.from({ length: 3 }, () => ({ bufferedAmount: 0, send: vi.fn(), close: vi.fn() }));
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set(sockets.map((socket, index) => clientOn(socket, `conn-${index}`))),
    });

    broadcast("agent", { delta: "héllo" });

    const frames = sockets.map((socket) => socket.send.mock.calls[0]?.[0] as unknown);
    expect(Buffer.isBuffer(frames[0])).toBe(true);
    expect(frames.every((frame) => frame === frames[0])).toBe(true);
  });

  it("reaches every client as the same text message, below and above the compression threshold", async () => {
    const { received, serverSides } = await connectClients(3);
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set(serverSides.map((socket, index) => clientOn(socket, `conn-${index}`))),
    });
    const deltas = ["héllo 👋", "é👋".repeat(4_000), "last"];

    for (const delta of deltas) {
      broadcast("agent", { delta });
    }

    await vi.waitFor(() => {
      expect(received.map((messages) => messages.length)).toEqual([3, 3, 3]);
    });
    for (const messages of received) {
      expect(messages.map((message) => message.isBinary)).toEqual([false, false, false]);
      expect(messages.map((message) => JSON.parse(message.text) as unknown)).toEqual(
        deltas.map((delta, index) => ({ type: "event", event: "agent", payload: { delta }, seq: index + 1 })),
      );
    }
  });

  it("keeps owner and non-owner frames separate when redaction changes the event, and shares each within its group", () => {
    const nonOwner1 = fakeSocket();
    const owner1 = fakeSocket();
    const nonOwner2 = fakeSocket();
    const owner2 = fakeSocket();
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set([
        clientOn(nonOwner1, "reader-1"),
        clientOn(owner1, "owner-1", { scopes: [ADMIN_SCOPE, READ_SCOPE] }),
        clientOn(nonOwner2, "reader-2"),
        clientOn(owner2, "owner-2", { scopes: [ADMIN_SCOPE, READ_SCOPE] }),
      ]),
    });

    const payload = {
      runId: "run-1",
      sessionKey: "agent:main:main",
      seq: 1,
      state: "error",
      errorMessage: "Work Account: hit its usage limit.",
    };
    markOwnerFailureChatErrorPayload(payload);
    broadcast("chat", payload);

    const owner1Frame = owner1.send.mock.calls[0]?.[0] as unknown;
    const owner2Frame = owner2.send.mock.calls[0]?.[0] as unknown;
    const nonOwner1Frame = nonOwner1.send.mock.calls[0]?.[0] as unknown;
    const nonOwner2Frame = nonOwner2.send.mock.calls[0]?.[0] as unknown;

    expect(Buffer.isBuffer(owner1Frame)).toBe(true);
    expect(Buffer.isBuffer(nonOwner1Frame)).toBe(true);
    expect(owner2Frame).toBe(owner1Frame);
    expect(nonOwner2Frame).toBe(nonOwner1Frame);
    expect(nonOwner1Frame).not.toBe(owner1Frame);
    expect(frameText(owner1Frame)).toContain("Work Account: hit its usage limit.");
    expect(frameText(nonOwner1Frame)).toContain(CONTACT_FAILURE_TEXT);
    expect(frameText(nonOwner1Frame)).not.toContain("Work Account");
    for (const socket of [owner1, owner2, nonOwner1, nonOwner2]) {
      expect(socket.send.mock.calls[0]?.[1]).toEqual({ binary: false });
    }
  });

  it("gives software callers their own shared buffer when software redaction applies, and shares the non-owner buffer when only non-owner redaction applies", () => {
    const sw1 = fakeSocket();
    const owner1 = fakeSocket();
    const nonOwner1 = fakeSocket();
    const sw2 = fakeSocket();
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set([
        softwareClientOn(sw1, "sw-1"),
        clientOn(owner1, "owner-1", { scopes: [ADMIN_SCOPE, READ_SCOPE] }),
        clientOn(nonOwner1, "reader-1"),
        softwareClientOn(sw2, "sw-2"),
      ]),
      platformSessionLookup: fakePlatformSessions,
    });

    const secretCmd = "secret-operator-command";
    broadcast("system.resources.pressure", {
      snapshot: {
        topProcesses: [
          {
            pid: 42,
            rssBytes: 1024,
            owner: { runId: "run-op-1", sessionKey: "agent:main:main", command: secretCmd },
          },
        ],
      },
      previous: "normal",
    });

    const sw1Pressure = sw1.send.mock.calls[0]?.[0] as unknown;
    const sw2Pressure = sw2.send.mock.calls[0]?.[0] as unknown;
    const ownerPressure = owner1.send.mock.calls[0]?.[0] as unknown;
    const nonOwnerPressure = nonOwner1.send.mock.calls[0]?.[0] as unknown;
    expect(Buffer.isBuffer(sw1Pressure)).toBe(true);
    expect(sw2Pressure).toBe(sw1Pressure);
    expect(ownerPressure).toBe(nonOwnerPressure);
    expect(sw1Pressure).not.toBe(ownerPressure);
    expect(frameText(sw1Pressure)).not.toContain(secretCmd);
    expect(frameText(sw1Pressure)).not.toContain("agent:main:main");
    expect(frameText(ownerPressure)).toContain(secretCmd);

    const chatErr = {
      runId: "run-sw-1",
      sessionKey: SOFTWARE_OWN_SESSION,
      seq: 1,
      state: "error",
      errorMessage: "Work Account: hit its usage limit.",
    };
    markOwnerFailureChatErrorPayload(chatErr);
    broadcast("chat", chatErr);

    const sw1Chat = sw1.send.mock.calls[1]?.[0] as unknown;
    const sw2Chat = sw2.send.mock.calls[1]?.[0] as unknown;
    const nonOwnerChat = nonOwner1.send.mock.calls[1]?.[0] as unknown;
    const ownerChat = owner1.send.mock.calls[1]?.[0] as unknown;
    expect(Buffer.isBuffer(sw1Chat)).toBe(true);
    expect(sw2Chat).toBe(sw1Chat);
    expect(nonOwnerChat).toBe(sw1Chat);
    expect(sw1Chat).not.toBe(ownerChat);
    expect(frameText(sw1Chat)).toContain(CONTACT_FAILURE_TEXT);
    expect(frameText(sw1Chat)).not.toContain("Work Account");
    expect(frameText(ownerChat)).toContain("Work Account: hit its usage limit.");
  });

  it("shares one buffer across owners for card-only events and sends nothing to non-owners", () => {
    const nonOwner = fakeSocket();
    const owner1 = fakeSocket();
    const owner2 = fakeSocket();
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set([
        clientOn(nonOwner, "reader-1"),
        clientOn(owner1, "owner-1", { scopes: [ADMIN_SCOPE, READ_SCOPE] }),
        clientOn(owner2, "owner-2", { scopes: [ADMIN_SCOPE, READ_SCOPE] }),
      ]),
    });

    broadcast("agent", {
      runId: "run-wait",
      stream: "lifecycle",
      sessionKey: "agent:main:main",
      data: { phase: "provider_wait", text: "Provider overloaded." },
    });

    expect(nonOwner.send).not.toHaveBeenCalled();
    const owner1Frame = owner1.send.mock.calls[0]?.[0] as unknown;
    const owner2Frame = owner2.send.mock.calls[0]?.[0] as unknown;
    expect(Buffer.isBuffer(owner1Frame)).toBe(true);
    expect(owner2Frame).toBe(owner1Frame);
  });

  it("shares one buffer across owners and non-owners when redaction leaves the event unchanged", () => {
    const owner = fakeSocket();
    const nonOwner = fakeSocket();
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set([
        clientOn(owner, "owner-1", { scopes: [ADMIN_SCOPE, READ_SCOPE] }),
        clientOn(nonOwner, "reader-1"),
      ]),
    });

    broadcast("agent", { delta: "héllo" });

    const ownerFrame = owner.send.mock.calls[0]?.[0] as unknown;
    const nonOwnerFrame = nonOwner.send.mock.calls[0]?.[0] as unknown;
    expect(Buffer.isBuffer(ownerFrame)).toBe(true);
    expect(nonOwnerFrame).toBe(ownerFrame);
  });
});
