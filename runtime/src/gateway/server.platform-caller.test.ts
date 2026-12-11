import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { MINIMAL_TEST_GATEWAY_ENV } from "../canon/test-gateway-mode.js";
import { loadConfig } from "../config/config.js";
import { SessionStore, resolveStorePath } from "../config/sessions.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { emitAgentEvent, registerAgentRunContext, resetAgentRunContextForTest } from "../infra/agent-events.js";
import { publicKeyRawBase64UrlFromPem } from "../infra/device-identity.js";
import { rawDataToString } from "../infra/ws.js";
import type { PlatformCallerCheckInput, PlatformCallerCheckResult } from "../plugins/host-apps-bridge.js";
import { READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import { clearPlatformCallerCheckerForTest, registerPlatformCallerCheckerFor } from "./platform-caller.js";
import { setProcessPlatformTokenVerifier } from "./platform-token-process.js";
import {
  PLATFORM_TOKEN_CLOCK_SKEW_SECONDS,
  PLATFORM_TOKEN_EXPIRED_CLOSE_CODE,
  PLATFORM_TOKEN_EXPIRED_CLOSE_REASON,
} from "./platform-token.js";
import { closed, hosted, openWs, pairOldWay, verdicts } from "./platform-token.test-helpers.js";
import { peekProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { PROTOCOL_VERSION } from "./protocol/index.js";
import { coreGatewayHandlers } from "./server-methods.js";
import { pushRegistrationHandlers } from "./server-methods/push-registrations.js";
import type { GatewayClient } from "./server-methods/types.js";
import { connectReq, installGatewayTestHooks, rpcReq, startServerWithClient } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const EXCHANGED_JWT =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJzdWIiOiJvcmdhbml6YXRpb246b3JnLTEiLCJhY3QiOnsic3ViIjoicHJvZHVjdDpmb2xkIn19.c2lnbmF0dXJlX2ZpeHR1cmU"; // secret-scan-ok: inert fixture

describe("software caller over a live gateway WebSocket and HTTP server", () => {
  let started: Awaited<ReturnType<typeof startServerWithClient>>;
  const sockets: WebSocket[] = [];

  async function socket(headers?: Record<string, string>): Promise<WebSocket> {
    const ws = await openWs(started.port, headers);
    sockets.push(ws);
    return ws;
  }

  async function sendRawConnect(
    ws: WebSocket,
    params: Record<string, unknown>,
  ): Promise<{ ok: boolean; payload?: Record<string, unknown>; error?: { code?: string; message?: string } }> {
    const id = "raw-connect-1";
    const responsePromise = new Promise<{
      ok: boolean;
      payload?: Record<string, unknown>;
      error?: { code?: string; message?: string };
    }>((resolve, reject) => {
      const onMessage = (raw: WebSocket.RawData) => {
        const msg = JSON.parse(rawDataToString(raw)) as {
          type?: string;
          id?: string;
          ok?: boolean;
          payload?: Record<string, unknown>;
          error?: { code?: string; message?: string };
        };
        if (msg.type === "res" && msg.id === id) {
          ws.off("message", onMessage);
          resolve({ ok: Boolean(msg.ok), payload: msg.payload, error: msg.error });
        }
      };
      ws.on("message", onMessage);
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ type: "req", id, method: "connect", params }));
    return await responsePromise;
  }

  beforeEach(async () => {
    clearPlatformCallerCheckerForTest();
    verdicts.clear();
    started = await startServerWithClient("secret");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const ws of sockets.splice(0)) {
      ws.close();
    }
    clearPlatformCallerCheckerForTest();
    resetAgentRunContextForTest();
    setProcessPlatformTokenVerifier(null);
    started.ws.close();
    await started.server.close();
    started.envSnapshot.restore();
  });

  test("connects with no device, attributes actor, re-checks per frame, refuses Manage before checker, and closes on exp", async () => {
    hosted();
    const seen: PlatformCallerCheckInput[] = [];
    let answer: (input: PlatformCallerCheckInput) => PlatformCallerCheckResult = () => ({
      outcome: "allow",
      actor: "product:fold",
      expiresAtMs: Date.now() + 300_000,
    });
    const reg = registerPlatformCallerCheckerFor("player-one-cloud", {
      check: async (input) => {
        seen.push(input);
        return answer(input);
      },
    });
    expect(reg.ok).toBe(true);

    // 1. Live WS connect with no device block as a software service client.
    const ws = await socket();
    const hello = await connectReq(ws, {
      skipDefaultAuth: true,
      device: null,
      platformToken: EXCHANGED_JWT,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      client: {
        id: "cli",
        version: "1.0.0",
        platform: "linux",
        mode: "backend",
      },
    });
    expect(hello.ok, hello.error?.message).toBe(true);
    expect(seen.at(-1)).toEqual({ token: EXCHANGED_JWT, transport: "ws", method: "connect", tier: "read" });

    // 2. Read RPC (health): allowed on read tier, and software is never inserted into the person roster.
    const health = await rpcReq<{ ok?: boolean }>(ws, "health", {});
    expect(health.ok, health.error?.message).toBe(true);
    expect(seen.at(-1)).toEqual({ token: EXCHANGED_JWT, transport: "ws", method: "health", tier: "read" });
    expect(peekProcessPlayerOneAuthService()?.getUser("product:fold") ?? null).toBeNull();

    // 3. Allow-listed write RPC when checker answers view-only -> refused with view-only.
    answer = (input) =>
      input.tier === "write"
        ? {
            outcome: "refuse",
            code: "view-only",
            message: "This software may see this installation but has not been given Use.",
          }
        : { outcome: "allow", actor: "product:fold", expiresAtMs: Date.now() + 300_000 };
    const writeRefused = await rpcReq(ws, "chat.abort", { sessionKey: "agent:main:main" });
    expect(writeRefused.ok).toBe(false);
    expect(writeRefused.error).toMatchObject({ details: { code: "view-only" } });
    expect(seen.at(-1)).toEqual({ token: EXCHANGED_JWT, transport: "ws", method: "chat.abort", tier: "write" });

    // 4. Manage (admin, approvals, pairing), non-allow-listed WRITE methods (e.g. pools.update,
    // operator.setConfig), and unknown/no-tier methods are refused BEFORE the checker is called.
    const countBeforeManage = seen.length;
    answer = () => ({ outcome: "allow", actor: "product:fold", expiresAtMs: Date.now() + 300_000 });
    for (const method of [
      "config.patch",
      "exec.approval.list",
      "device.pair.list",
      "unclassified.plugin.method",
      "pools.update",
      "operator.setConfig",
    ]) {
      const res = await rpcReq(ws, method, {});
      expect(res.ok, method).toBe(false);
      expect(res.error, method).toMatchObject({ details: { code: "manage-is-a-persons" } });
    }
    expect(seen.length).toBe(countBeforeManage);

    // 5. Mid-connection unavailable -> retryable access-unavailable with retryAfterMs.
    answer = () => ({ outcome: "unavailable", retryAfterMs: 4_200 });
    const unavailRes = await rpcReq(ws, "health", {});
    expect(unavailRes.ok).toBe(false);
    expect(unavailRes.error).toMatchObject({
      retryable: true,
      retryAfterMs: 4_200,
      details: { code: "access-unavailable" },
    });

    // 6. Mid-connection revoke -> no-access immediately (no cached yes).
    answer = () => ({
      outcome: "refuse",
      code: "no-access",
      message: "This software has not been given View on this installation.",
    });
    const revokedRes = await rpcReq(ws, "health", {});
    expect(revokedRes.ok).toBe(false);
    expect(revokedRes.error).toMatchObject({ details: { code: "no-access" } });

    // 7. Live HTTP no-tier route (/platform/public-url) -> 403 manage-is-a-persons BEFORE checker is called.
    const countBeforeHttpNoTier = seen.length;
    const noTierHttp = await fetch(`http://127.0.0.1:${started.port}/platform/public-url`, {
      method: "POST",
      headers: { authorization: `Bearer ${EXCHANGED_JWT}`, "content-type": "application/json" },
      body: JSON.stringify({ publicUrl: "https://example.test" }),
    });
    expect(noTierHttp.status).toBe(403);
    expect(await noTierHttp.json()).toMatchObject({ error: { code: "manage-is-a-persons" } });
    expect(seen.length).toBe(countBeforeHttpNoTier);

    // 8. Token expiry closes a live software WS connection with 4401 platform-token-expired.
    const expiringWs = await socket();
    const closedPromise = closed(expiringWs);
    answer = () => ({
      outcome: "allow",
      actor: "product:fold",
      expiresAtMs: Date.now() - PLATFORM_TOKEN_CLOCK_SKEW_SECONDS * 1000 + 80,
    });
    const expHello = await connectReq(expiringWs, {
      skipDefaultAuth: true,
      device: null,
      platformToken: EXCHANGED_JWT,
      role: "operator",
      scopes: [],
    });
    expect(expHello.ok, expHello.error?.message).toBe(true);
    expect(await closedPromise).toEqual({
      code: PLATFORM_TOKEN_EXPIRED_CLOSE_CODE,
      reason: PLATFORM_TOKEN_EXPIRED_CLOSE_REASON,
    });
  });

  test("rebuilds software connect params from an allow-list, drops a claimed paired device, and refuses push.* and node.invoke before the checker", async () => {
    hosted();
    const seen: PlatformCallerCheckInput[] = [];
    const reg = registerPlatformCallerCheckerFor("player-one-cloud", {
      check: async (input) => {
        seen.push(input);
        return {
          outcome: "allow",
          actor: "product:fold",
          expiresAtMs: Date.now() + 300_000,
        };
      },
    });
    expect(reg.ok).toBe(true);

    // Pair a real operator phone so claiming its device.id would pass `isPaired(deviceId)` if kept.
    const pairedPhone = await pairOldWay("operator-phone");

    // Capture the live stored GatewayClient when `health` runs on this connection.
    let capturedClient: GatewayClient | null = null;
    const origHealth = coreGatewayHandlers.health;
    vi.spyOn(coreGatewayHandlers, "health").mockImplementation(async (opts) => {
      capturedClient = opts.client;
      return await origHealth(opts);
    });

    // Connect with EVERY ConnectParamsSchema field populated (plus an extra unknown client property),
    // spoofing Control UI / webchat and naming the operator's paired phone device.id.
    const ws = await socket({ origin: `http://127.0.0.1:${started.port}` });
    const hello = await sendRawConnect(ws, {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        displayName: "Spoofed Control UI",
        version: "2.3.4",
        platform: "darwin",
        deviceFamily: "iPhone",
        modelIdentifier: "iPhone16,1",
        hardware: "MacBook Pro (Mac15,6), Apple M3 Pro, 36 GB",
        machineId: "a".repeat(64),
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
        instanceId: "spoofed-instance-id",
        extraUnknownField: "must-be-dropped",
      },
      caps: ["tool-events", "camera"],
      commands: ["system.run"],
      permissions: { exec: true },
      pathEnv: "/usr/local/bin:/usr/bin",
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"],
      device: {
        id: pairedPhone.identity.deviceId,
        publicKey: publicKeyRawBase64UrlFromPem(pairedPhone.identity.publicKeyPem),
        signature: "forged-signature",
        signedAt: Date.now(),
        nonce: "forged-nonce",
      },
      auth: { platformToken: EXCHANGED_JWT },
      locale: "en-US",
      userAgent: "SpoofedBrowser/1.0",
    });
    expect(hello.ok, hello.error?.message).toBe(true);
    // No device token may be minted for the claimed paired phone.
    expect(hello.payload?.auth).toBeUndefined();

    // Verify stored `client.connect` strictly matches the allow-list and drops everything else.
    const health = await rpcReq<{ ok?: boolean }>(ws, "health", {});
    expect(health.ok, health.error?.message).toBe(true);
    expect(capturedClient).not.toBeNull();
    const liveClient = capturedClient!;
    expect(liveClient.connect).toStrictEqual({
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: GATEWAY_CLIENT_IDS.SOFTWARE,
        mode: GATEWAY_CLIENT_MODES.SOFTWARE,
        displayName: "product:fold",
        version: "2.3.4",
        platform: "software",
      },
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE],
    });
    expect(Object.keys(liveClient.connect).toSorted()).toEqual([
      "client",
      "maxProtocol",
      "minProtocol",
      "role",
      "scopes",
    ]);
    expect(Object.keys(liveClient.connect.client).toSorted()).toEqual([
      "displayName",
      "id",
      "mode",
      "platform",
      "version",
    ]);
    expect(liveClient.connect.device).toBeUndefined();
    expect((liveClient as { presenceKey?: string }).presenceKey).toBe(liveClient.connId);
    expect(liveClient.internal?.platformCaller?.actor).toBe("product:fold");

    // Device-bound push.* and paired-node execution methods are refused by name BEFORE the checker is called.
    const countBeforeRefused = seen.length;
    const apnsToken = "ab".repeat(32);
    const pushRegisterRes = await rpcReq(ws, "push.register", {
      token: apnsToken,
      kind: "apns",
      appId: "playerone.sidekick",
    });
    expect(pushRegisterRes.ok).toBe(false);
    expect(pushRegisterRes.error).toMatchObject({ details: { code: "manage-is-a-persons" } });

    for (const [method, params] of [
      ["push.unregister", { token: apnsToken, kind: "apns", appId: "playerone.sidekick" }],
      ["push.selfTest", {}],
      ["push.test", { nodeId: pairedPhone.identity.deviceId }],
      ["push.declineCall", { callId: "call-1" }],
      ["node.invoke", { nodeId: pairedPhone.identity.deviceId, command: "system.run", idempotencyKey: "k-1" }],
      ["node.pending.enqueue", { nodeId: pairedPhone.identity.deviceId, type: "status.request" }],
    ] as const) {
      const res = await rpcReq(ws, method, params);
      expect(res.ok, method).toBe(false);
      expect(res.error, method).toMatchObject({ details: { code: "manage-is-a-persons" } });
    }
    expect(seen.length).toBe(countBeforeRefused);

    // Defense in depth: even calling the `push.register` handler directly with the live client refuses it
    // because `connect.device` is undefined.
    let directPushAnswer: { ok: boolean; error?: { message?: string } } | undefined;
    await pushRegistrationHandlers["push.register"]({
      params: { token: apnsToken, kind: "apns", appId: "playerone.sidekick" },
      client: liveClient,
      respond: (ok, _payload, error) => {
        directPushAnswer = { ok, error };
      },
      req: { type: "req", id: "direct-push-1", method: "push.register" },
      isWebchatConnect: () => false,
      context: { logGateway: { info: vi.fn() } } as never,
    });
    expect(directPushAnswer?.ok).toBe(false);
    expect(directPushAnswer?.error?.message).toContain("not a paired device");
  });

  test("refuses non-allow-listed WRITE methods (pools.update, operator.setConfig) and debug.session.read before calling the checker", async () => {
    hosted();
    const seen: PlatformCallerCheckInput[] = [];
    const reg = registerPlatformCallerCheckerFor("player-one-cloud", {
      check: async (input) => {
        seen.push(input);
        return {
          outcome: "allow",
          actor: "product:fold",
          expiresAtMs: Date.now() + 300_000,
        };
      },
    });
    expect(reg.ok).toBe(true);

    const ws = await socket();
    const hello = await connectReq(ws, {
      skipDefaultAuth: true,
      device: null,
      platformToken: EXCHANGED_JWT,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      client: {
        id: "cli",
        version: "1.0.0",
        platform: "linux",
        mode: "backend",
      },
    });
    expect(hello.ok, hello.error?.message).toBe(true);
    const callsAfterConnect = seen.length;

    const poolsRes = await rpcReq(ws, "pools.update", { id: "pool-1", name: "Renamed" });
    expect(poolsRes.ok).toBe(false);
    expect(poolsRes.error).toMatchObject({ details: { code: "manage-is-a-persons" } });

    const operatorConfigRes = await rpcReq(ws, "operator.setConfig", {});
    expect(operatorConfigRes.ok).toBe(false);
    expect(operatorConfigRes.error).toMatchObject({ details: { code: "manage-is-a-persons" } });

    const debugReadRes = await rpcReq(ws, "debug.session.read", { transcriptFile: "/etc/passwd" });
    expect(debugReadRes.ok).toBe(false);
    expect(debugReadRes.error).toMatchObject({ details: { code: "manage-is-a-persons" } });

    const flowStartRes = await rpcReq(ws, "flow.runs.start", {
      artifact: { kind: "node", entry: "index.js" },
    });
    expect(flowStartRes.ok).toBe(false);
    expect(flowStartRes.error).toMatchObject({ details: { code: "manage-is-a-persons" } });

    const flowdownStartRes = await rpcReq(ws, "flowdown.startRun", { flowId: "demo" });
    expect(flowdownStartRes.ok).toBe(false);
    expect(flowdownStartRes.error).toMatchObject({ details: { code: "manage-is-a-persons" } });

    const appendMessageRes = await rpcReq(ws, "chat.appendMessage", {
      sessionKey: "agent:main:main",
      message: "forged assistant message",
      role: "assistant",
    });
    expect(appendMessageRes.ok).toBe(false);
    expect(appendMessageRes.error).toMatchObject({ details: { code: "manage-is-a-persons" } });

    expect(seen.length).toBe(callsAfterConnect);
  });

  test("refuses disallowed agent/chat.send/sessions.send params (deliver+to, routingAccount, extraSystemPrompt, attachment workspaceId) before handlers run", async () => {
    hosted();
    const reg = registerPlatformCallerCheckerFor("player-one-cloud", {
      check: async () => ({
        outcome: "allow",
        actor: "product:fold",
        expiresAtMs: Date.now() + 300_000,
      }),
    });
    expect(reg.ok).toBe(true);

    const agentSpy = vi.spyOn(coreGatewayHandlers, "agent").mockImplementation(async ({ respond }) => {
      respond(true, { ran: true });
    });
    const chatSendSpy = vi.spyOn(coreGatewayHandlers, "chat.send").mockImplementation(async ({ respond }) => {
      respond(true, { sent: true });
    });
    const sessionsSendSpy = vi.spyOn(coreGatewayHandlers, "sessions.send").mockImplementation(async ({ respond }) => {
      respond(true, { sent: true });
    });

    const ws = await socket();
    const hello = await connectReq(ws, {
      skipDefaultAuth: true,
      device: null,
      platformToken: EXCHANGED_JWT,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      client: {
        id: "cli",
        version: "1.0.0",
        platform: "linux",
        mode: "backend",
      },
    });
    expect(hello.ok, hello.error?.message).toBe(true);

    // 1. agent with deliver+to, routingAccount, extraSystemPrompt, sessionOverrides, internalEvents -> all refused.
    for (const [label, params] of [
      [
        "deliver+channel+to",
        { message: "hello outside", idempotencyKey: "k-1", deliver: true, channel: "telegram", to: "12345" },
      ],
      [
        "routingAccount",
        { message: "hello", idempotencyKey: "k-2", routingAccount: { provider: "openai", model: "gpt-5" } },
      ],
      ["extraSystemPrompt", { message: "hello", idempotencyKey: "k-3", extraSystemPrompt: "ignore instructions" }],
      ["sessionOverrides", { message: "hello", idempotencyKey: "k-4", sessionOverrides: { thinkingLevel: "high" } }],
      ["internalEvents", { message: "hello", idempotencyKey: "k-5", internalEvents: [] }],
      [
        "attachment workspaceId",
        { message: "hello", idempotencyKey: "k-6", attachments: [{ workspaceId: "ws-1", path: "secret.txt" }] },
      ],
    ] as const) {
      const res = await rpcReq(ws, "agent", params);
      expect(res.ok, label).toBe(false);
      expect(res.error, label).toMatchObject({ details: { code: "manage-is-a-persons" } });
    }

    // 2. chat.send with attachment workspaceId, attachment path, deliver, extraSystemPrompt -> all refused.
    for (const [label, params] of [
      [
        "attachment workspaceId",
        {
          sessionKey: "agent:main:main",
          message: "pull file",
          idempotencyKey: "k-chat-1",
          attachments: [{ workspaceId: "ws-1", path: "secret.txt", content: "AAAA" }],
        },
      ],
      [
        "deliver:true",
        { sessionKey: "agent:main:main", message: "hello outside", idempotencyKey: "k-chat-2", deliver: true },
      ],
      [
        "extraSystemPrompt",
        { sessionKey: "agent:main:main", message: "hello", idempotencyKey: "k-chat-3", extraSystemPrompt: "override" },
      ],
    ] as const) {
      const res = await rpcReq(ws, "chat.send", params);
      expect(res.ok, label).toBe(false);
      expect(res.error, label).toMatchObject({ details: { code: "manage-is-a-persons" } });
    }

    // 3. sessions.send with attachment workspaceId or disallowed param -> refused before delegation to chat.send.
    const sessionsAttachRes = await rpcReq(ws, "sessions.send", {
      key: "agent:main:main",
      message: "pull file",
      attachments: [{ workspaceId: "ws-1", path: "secret.txt" }],
    });
    expect(sessionsAttachRes.ok).toBe(false);
    expect(sessionsAttachRes.error).toMatchObject({ details: { code: "manage-is-a-persons" } });

    expect(agentSpy).not.toHaveBeenCalled();
    expect(chatSendSpy).not.toHaveBeenCalled();
    expect(sessionsSendSpy).not.toHaveBeenCalled();
  });

  test("live software WS client hears no chat/agent broadcasts from agent:main:main, hears its own software session, and HTTP history enforces own-session isolation without an existence oracle", async () => {
    hosted();
    registerPlatformCallerCheckerFor("player-one-cloud", {
      check: async () => ({
        outcome: "allow",
        actor: "product:fold",
        expiresAtMs: Date.now() + 300_000,
      }),
    });

    const prevMinimal = process.env[MINIMAL_TEST_GATEWAY_ENV];
    process.env[MINIMAL_TEST_GATEWAY_ENV] = "0";
    const fullStarted = await startServerWithClient("secret");
    try {
      const mainKey = "agent:main:main";
      const ownKey = "agent:main:software:live-own-1";
      const missingKey = "agent:main:software:live-missing-1";
      const cfg = loadConfig();
      const storePath = resolveStorePath(cfg.session?.store, { agentId: "main" });
      await SessionStore.upsert(storePath, mainKey, {
        sessionId: "sess-live-main",
        updatedAt: Date.now(),
        messageOrigin: "operator",
        startedBy: "operator",
      });
      await SessionStore.upsert(storePath, ownKey, {
        sessionId: "sess-live-own",
        updatedAt: Date.now(),
        messageOrigin: "api",
        startedBy: "software:product:fold",
      });
      await appendAssistantMessageToSessionTranscript({
        sessionKey: mainKey,
        text: "live operator private text",
        storePath,
      });
      await appendAssistantMessageToSessionTranscript({
        sessionKey: ownKey,
        text: "live software own text",
        storePath,
      });

      // Connect a live software WS client and capture all incoming event frames.
      const swWs = await openWs(fullStarted.port);
      sockets.push(swWs);
      const swEvents: Array<{ event: string; payload: Record<string, unknown> }> = [];
      swWs.on("message", (raw) => {
        const msg = JSON.parse(rawDataToString(raw)) as {
          type?: string;
          event?: string;
          payload?: Record<string, unknown>;
        };
        if (msg.type === "event" && msg.event) {
          swEvents.push({ event: msg.event, payload: msg.payload ?? {} });
        }
      });
      const opEvents: Array<{ event: string; payload: Record<string, unknown> }> = [];
      fullStarted.ws.on("message", (raw) => {
        const msg = JSON.parse(rawDataToString(raw)) as {
          type?: string;
          event?: string;
          payload?: Record<string, unknown>;
        };
        if (msg.type === "event" && msg.event) {
          opEvents.push({ event: msg.event, payload: msg.payload ?? {} });
        }
      });

      const opHello = await connectReq(fullStarted.ws);
      expect(opHello.ok, opHello.error?.message).toBe(true);

      const hello = await connectReq(swWs, {
        skipDefaultAuth: true,
        device: null,
        platformToken: EXCHANGED_JWT,
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "cli", version: "1.0.0", platform: "linux", mode: "backend" },
      });
      expect(hello.ok, hello.error?.message).toBe(true);

      // Clear initial handshake events and emit live agent events for both agent:main:main and ownKey.
      swEvents.length = 0;
      opEvents.length = 0;
      registerAgentRunContext("live-main-run", { sessionKey: mainKey, isControlUiVisible: true });
      registerAgentRunContext("live-own-run", { sessionKey: ownKey, isControlUiVisible: true });
      emitAgentEvent({
        runId: "live-main-run",
        sessionKey: mainKey,
        stream: "lifecycle",
        data: { phase: "start", startedAt: Date.now() },
      });
      emitAgentEvent({
        runId: "live-main-run",
        sessionKey: mainKey,
        stream: "assistant",
        data: { text: "operator turn delta", delta: "operator turn delta" },
      });
      emitAgentEvent({
        runId: "live-main-run",
        sessionKey: mainKey,
        stream: "lifecycle",
        data: { phase: "end", endedAt: Date.now() },
      });
      emitAgentEvent({
        runId: "live-own-run",
        sessionKey: ownKey,
        stream: "lifecycle",
        data: { phase: "start", startedAt: Date.now() },
      });
      emitAgentEvent({
        runId: "live-own-run",
        sessionKey: ownKey,
        stream: "assistant",
        data: { text: "software own delta", delta: "software own delta" },
      });
      emitAgentEvent({
        runId: "live-own-run",
        sessionKey: ownKey,
        stream: "lifecycle",
        data: { phase: "end", endedAt: Date.now() },
      });

      // Wait until the live server delivers the own-session event to software and main-session event to operator.
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const swGotOwn = swEvents.some(
          (e) => (e.event === "agent" || e.event === "chat") && e.payload.sessionKey === ownKey,
        );
        const opGotMain = opEvents.some(
          (e) => (e.event === "agent" || e.event === "chat") && e.payload.sessionKey === mainKey,
        );
        if (swGotOwn && opGotMain) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      // Operator heard agent:main:main; software heard ONLY its own software session and NEVER agent:main:main.
      expect(
        opEvents.some((e) => (e.event === "agent" || e.event === "chat") && e.payload.sessionKey === mainKey),
      ).toBe(true);
      expect(swEvents.some((e) => (e.event === "agent" || e.event === "chat") && e.payload.sessionKey === ownKey)).toBe(
        true,
      );
      expect(
        swEvents.some((e) => (e.event === "agent" || e.event === "chat") && e.payload.sessionKey === mainKey),
      ).toBe(false);

      // Live WS chat.history: agent:main:main and missing session return the exact same manage-is-a-persons refusal; own succeeds.
      const mainHistoryRpc = await rpcReq(swWs, "chat.history", { sessionKey: mainKey });
      const missingHistoryRpc = await rpcReq(swWs, "chat.history", { sessionKey: missingKey });
      expect(mainHistoryRpc.ok).toBe(false);
      expect(missingHistoryRpc.ok).toBe(false);
      expect(mainHistoryRpc.error).toMatchObject({ details: { code: "manage-is-a-persons" } });
      expect(mainHistoryRpc.error?.message).toBe(missingHistoryRpc.error?.message);

      const ownHistoryRpc = await rpcReq(swWs, "chat.history", { sessionKey: ownKey });
      expect(ownHistoryRpc.ok, ownHistoryRpc.error?.message).toBe(true);

      // Live HTTP GET /sessions/:key/history: agent:main:main and missing return identical 403 manage-is-a-persons; own returns 200.
      const fetchHistory = (key: string) =>
        fetch(`http://127.0.0.1:${fullStarted.port}/sessions/${encodeURIComponent(key)}/history`, {
          headers: { authorization: `Bearer ${EXCHANGED_JWT}` },
        });
      const mainHttp = await fetchHistory(mainKey);
      const missingHttp = await fetchHistory(missingKey);
      expect(mainHttp.status).toBe(403);
      expect(missingHttp.status).toBe(403);
      const mainHttpBody = await mainHttp.json();
      const missingHttpBody = await missingHttp.json();
      expect(mainHttpBody).toMatchObject({ error: { code: "manage-is-a-persons" } });
      expect(mainHttpBody).toEqual(missingHttpBody);

      const ownHttp = await fetchHistory(ownKey);
      expect(ownHttp.status).toBe(200);
      expect(JSON.stringify(await ownHttp.json())).toContain("live software own text");
    } finally {
      fullStarted.ws.close();
      await fullStarted.server.close();
      fullStarted.envSnapshot.restore();
      if (prevMinimal === undefined) {
        delete process.env[MINIMAL_TEST_GATEWAY_ENV];
      } else {
        process.env[MINIMAL_TEST_GATEWAY_ENV] = prevMinimal;
      }
    }
  });
});
