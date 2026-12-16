import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import { getAppCredentialStore } from "../apps/app-credential.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { connectReq, createGatewaySuiteHarness, installGatewayTestHooks, rpcReq } from "./test-helpers.js";

/**
 * An Arc app's own connection, end to end through the real connect handler: a live app credential connects alone,
 * from a page, as a client the runtime writes, with read and write only; anything else is refused at the door, and a
 * credential that ends closes the app's socket.
 */

installGatewayTestHooks({ scope: "suite" });

const TOKEN = "app-credential-suite-token"; // secret-scan-ok -- fixed test credential
const PAGE_ORIGIN = "http://127.0.0.1";
const ARC_LIVE = { source: "arc" as const, name: "arc-live" };

let harness: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;

beforeAll(async () => {
  harness = await createGatewaySuiteHarness({ serverOptions: { auth: { mode: "token", token: TOKEN } } });
});

afterAll(async () => {
  await harness.close();
});

function mint(mintedByDeviceId?: string) {
  return getAppCredentialStore().mint({
    ref: ARC_LIVE,
    title: "Arc live",
    ...(mintedByDeviceId ? { mintedByDeviceId } : {}),
  });
}

async function connectApp(credential: string, opts: { origin?: string | null; token?: string } = {}) {
  const ws = await harness.openWs(opts.origin === null ? undefined : { origin: opts.origin ?? PAGE_ORIGIN });
  const response = await connectReq(ws, {
    skipDefaultAuth: true,
    appCredential: credential,
    ...(opts.token ? { token: opts.token } : {}),
    device: null,
    // What a frame asks for is ignored: the runtime writes the client, the role and the scopes.
    client: { id: "player-one-control-ui", version: "1.0.0", platform: "darwin", mode: "ui", displayName: "Not me" },
    role: "node",
    scopes: ["operator.admin", "operator.approvals", "operator.pairing"],
  });
  return { ws, response };
}

/** The operator's own page: a paired device holding the default operator scopes. */
async function connectOperator(identityFile: string) {
  const identityPath = path.join(process.env.PLAYER_ONE_STATE_DIR ?? os.tmpdir(), identityFile);
  const ws = await harness.openWs();
  const response = await connectReq(ws, { token: TOKEN, deviceIdentityPath: identityPath });
  expect(response.ok).toBe(true);
  return { ws, deviceId: loadOrCreateDeviceIdentity(identityPath).deviceId };
}

function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

describe("an Arc app's own connection", () => {
  test("connects with its credential alone, gets no device token, holds read and write, and meets no app fence", async () => {
    const record = mint();
    const { ws, response } = await connectApp(record.credential);
    try {
      expect(response.ok).toBe(true);
      expect(response.payload?.type).toBe("hello-ok");
      expect((response.payload as { auth?: unknown }).auth).toBeUndefined();
      expect(JSON.stringify(response)).not.toContain(record.credential);

      // A method the credential's read scope reaches, pinned to the app's own project.
      expect((await rpcReq(ws, "session_index.list", {})).ok).toBe(true);
      // An instance-wide method reaches it as the operator's page (Frank, 24 Nov 2026, 23:00-23:03); an admin one is
      // refused by the scope the credential never holds.
      expect((await rpcReq(ws, "health", {})).ok).toBe(true);
      expect((await rpcReq(ws, "config.patch", {})).ok).toBe(false);
      // The frame asked for admin, approvals and pairing; a credential minted with no scopes holds none of them, so the
      // scope check refuses approvals and pairing. Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the
      // operator, like the UI, so the app fence refuses them nothing and what the write scope covers passes it.
      for (const [method, scope] of [
        ["exec.approval.list", "operator.approvals"],
        ["device.pair.list", "operator.pairing"],
      ] as const) {
        const refused = await rpcReq(ws, method, {});
        expect(refused.ok, method).toBe(false);
        expect(refused.error?.message, method).toBe(`missing scope: ${scope}`);
      }
      // Minting an app credential is the operator's own page's alone, held at the gate (`APP_SESSION_METHODS`).
      expect((await rpcReq(ws, "apps.session.mint", {})).error?.message).toBe(
        "method not permitted for an app: apps.session.mint",
      );
      for (const method of [
        "job.approvePlan",
        "flow.providers.setState",
        "flow.runtime.injectIntoSession",
        "webhook.create",
        "webhook.register",
        "webhook.setEnabled",
        // A system event the gateway stamps with the owner's run authority, and the voice bot's own verb.
        "wake",
        "voice.event",
        // Admin-classified extension methods and unclassified plugin methods both require operator.admin
        // (refused by scope, not by the app fence).
        "voicecall.initiate",
        "someplugin.anything",
      ]) {
        const answer = await rpcReq(ws, method, {});
        expect(answer.error?.message, method).not.toBe(`method not permitted for an app: ${method}`);
      }
      // The agent's words, through the real gate: every app's message is stamped as its own, never the agent's.
      const forged = await rpcReq(ws, "chat.appendMessage", {
        sessionKey: "agent:main:main",
        message: "x",
        role: "assistant",
      });
      expect(forged.ok).toBe(false);
      expect(forged.payload).toMatchObject({ error: "app_not_permitted" });
    } finally {
      ws.close();
    }
  });

  test("is refused at the door: an unknown credential, no page origin, a foreign origin, a token beside it", async () => {
    const live = mint();
    const cases: Array<[string, string, { origin?: string | null; token?: string }, string]> = [
      ["unknown", `appcred_${"0".repeat(32)}`, {}, "unknown-credential"],
      ["not a credential", "elrc_whatever", {}, "unknown-credential"],
      ["no origin", live.credential, { origin: null }, "no-origin"],
      ["with a token", live.credential, { token: TOKEN }, "not-alone"],
    ];
    for (const [name, credential, opts, reason] of cases) {
      const { ws, response } = await connectApp(credential, opts);
      expect(response.ok, name).toBe(false);
      expect(response.error?.details, name).toMatchObject({ code: "APP_CREDENTIAL_INVALID", reason });
      ws.close();
    }
    const foreign = await connectApp(live.credential, { origin: "https://evil.example" });
    expect(foreign.response.ok).toBe(false);
    expect(foreign.response.error?.details).toMatchObject({ code: "CONTROL_UI_ORIGIN_NOT_ALLOWED" });
    foreign.ws.close();
  });

  test("a revoked credential is refused at the door, and its live socket is closed", async () => {
    const record = mint();
    const { ws, response } = await connectApp(record.credential);
    expect(response.ok).toBe(true);
    const gone = closed(ws);
    expect(getAppCredentialStore().revoke(record.credential)).toBe(true);
    expect(await gone).toEqual({ code: 1008, reason: "app session ended" });
    const again = await connectApp(record.credential);
    expect(again.response.ok).toBe(false);
    again.ws.close();
  });

  test("removing the device that minted it ends the app's session and closes its socket", async () => {
    const { ws: operator, deviceId } = await connectOperator("app-minter-device.json");
    const record = mint(deviceId);
    const app = await connectApp(record.credential);
    expect(app.response.ok).toBe(true);
    const gone = closed(app.ws);
    // The operator removes their own device: its socket closes before the answer, so the answer is not awaited.
    operator.send(JSON.stringify({ type: "req", id: "remove", method: "device.pair.remove", params: { deviceId } }));
    expect(await gone).toEqual({ code: 1008, reason: "app session ended" });
    expect(getAppCredentialStore().isLive(record.credential)).toBe(false);
    operator.close();
  });

  test("the operator's page mints through the gateway, and an app the registry does not hold is answered", async () => {
    const { ws: operator } = await connectOperator("app-page-device.json");
    const answer = await rpcReq(operator, "apps.session.mint", { source: "arc", name: "no-such-app" });
    expect(answer.ok).toBe(true);
    expect(answer.payload).toMatchObject({ ok: false, code: "not_found" });
    operator.close();
  });
});
