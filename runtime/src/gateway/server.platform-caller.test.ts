import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import type { PlatformCallerCheckInput, PlatformCallerCheckResult } from "../plugins/host-apps-bridge.js";
import { clearPlatformCallerCheckerForTest, registerPlatformCallerCheckerFor } from "./platform-caller.js";
import { setProcessPlatformTokenVerifier } from "./platform-token-process.js";
import {
  PLATFORM_TOKEN_CLOCK_SKEW_SECONDS,
  PLATFORM_TOKEN_EXPIRED_CLOSE_CODE,
  PLATFORM_TOKEN_EXPIRED_CLOSE_REASON,
} from "./platform-token.js";
import { closed, hosted, openWs, verdicts } from "./platform-token.test-helpers.js";
import { peekProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import { connectReq, installGatewayTestHooks, rpcReq, startServerWithClient } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const EXCHANGED_JWT =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJzdWIiOiJvcmdhbml6YXRpb246b3JnLTEiLCJhY3QiOnsic3ViIjoicHJvZHVjdDpmb2xkIn19.c2lnbmF0dXJlX2ZpeHR1cmU"; // secret-scan-ok: inert fixture

describe("software caller over a live gateway WebSocket and HTTP server", () => {
  let started: Awaited<ReturnType<typeof startServerWithClient>>;
  const sockets: WebSocket[] = [];

  async function socket(): Promise<WebSocket> {
    const ws = await openWs(started.port);
    sockets.push(ws);
    return ws;
  }

  beforeEach(async () => {
    clearPlatformCallerCheckerForTest();
    verdicts.clear();
    started = await startServerWithClient("secret");
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      ws.close();
    }
    clearPlatformCallerCheckerForTest();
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

    // 3. Write RPC when checker answers view-only -> refused with view-only.
    answer = (input) =>
      input.tier === "write"
        ? {
            outcome: "refuse",
            code: "view-only",
            message: "This software may see this installation but has not been given Use.",
          }
        : { outcome: "allow", actor: "product:fold", expiresAtMs: Date.now() + 300_000 };
    const writeRefused = await rpcReq(ws, "ui.prefs.set", {});
    expect(writeRefused.ok).toBe(false);
    expect(writeRefused.error).toMatchObject({ details: { code: "view-only" } });
    expect(seen.at(-1)).toEqual({ token: EXCHANGED_JWT, transport: "ws", method: "ui.prefs.set", tier: "write" });

    // 4. Manage (admin, approvals, pairing) and unknown/no-tier methods refused BEFORE checker is called.
    const countBeforeManage = seen.length;
    answer = () => ({ outcome: "allow", actor: "product:fold", expiresAtMs: Date.now() + 300_000 });
    for (const method of ["config.patch", "exec.approval.list", "device.pair.list", "unclassified.plugin.method"]) {
      const res = await rpcReq(ws, method, {});
      expect(res.ok).toBe(false);
      expect(res.error).toMatchObject({ details: { code: "manage-is-a-persons" } });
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
});
