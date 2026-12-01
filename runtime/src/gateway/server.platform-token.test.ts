import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { loadOrCreateDeviceIdentity, publicKeyRawBase64UrlFromPem } from "../infra/device-identity.js";
import {
  approveDevicePairing,
  bindPairedDeviceToPlatformDevice,
  getPairedDevice,
  isDeviceRevoked,
  listDevicePairing,
  requestDevicePairing,
} from "../infra/device-pairing.js";
import { GATEWAY_CLIENT_MODES } from "../utils/message-channel.js";
import { setProcessPlatformTokenVerifier } from "./platform-token-process.js";
import {
  PLATFORM_TOKEN_EXPIRED_CLOSE_CODE,
  PLATFORM_TOKEN_EXPIRED_CLOSE_REASON,
  type PlatformTokenClaims,
  type PlatformTokenVerdict,
} from "./platform-token.js";
import { peekProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import {
  connectReq,
  installGatewayTestHooks,
  rpcReq,
  startServerWithClient,
  trackConnectChallengeNonce,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

/**
 * A phone signed in to the platform connects with an instance token (contract v1, section 3), through the real
 * handshake. The token's own check (keys, `iss`, `aud`, `typ`, `exp`) is `platform-token.test.ts`'s; here a stand-in
 * check answers per token, so these pin what the gateway does with its answer.
 */

const PHONE_SCOPES = ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"];
const PHONE_CLIENT = {
  id: "player-one-ios",
  version: "1.0.0",
  platform: "ios",
  deviceFamily: "iPhone",
  mode: GATEWAY_CLIENT_MODES.UI,
};

function claims(change: Partial<PlatformTokenClaims> = {}): PlatformTokenClaims {
  return {
    subject: "person-1",
    deviceId: "platform-device-1",
    appRole: "admin",
    email: "sam@example.com",
    name: "Sam",
    expiresAtMs: Date.now() + 300_000,
    ...change,
  };
}

let verdicts = new Map<string, PlatformTokenVerdict>();
function hosted(): void {
  setProcessPlatformTokenVerifier({
    verifyPlatformToken: async (token) =>
      verdicts.get(token) ?? { ok: false, reason: "invalid", detail: "not a token this test minted" },
  });
}

function identityPath(name: string): string {
  const root = process.env.PLAYER_ONE_STATE_DIR ?? process.env.HOME ?? os.tmpdir();
  return path.join(root, "test-device-identities", `${name}.json`);
}

async function openWs(port: number, headers?: Record<string, string>): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, headers ? { headers } : undefined);
  trackConnectChallengeNonce(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return ws;
}

function connectPhone(
  ws: WebSocket,
  name: string,
  auth: { platformToken?: string; deviceToken?: string; token?: string },
  role = "operator",
) {
  return connectReq(ws, {
    skipDefaultAuth: true,
    ...auth,
    deviceIdentityPath: identityPath(name),
    role,
    scopes: role === "operator" ? PHONE_SCOPES : [],
    client: role === "operator" ? PHONE_CLIENT : { ...PHONE_CLIENT, mode: GATEWAY_CLIENT_MODES.NODE },
  });
}

/** A phone paired the old way (a device-code sign-in): its record, and the device token that opens a connection. */
async function pairOldWay(name: string) {
  const identity = loadOrCreateDeviceIdentity(identityPath(name));
  const request = await requestDevicePairing({
    deviceId: identity.deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    role: "operator",
    scopes: PHONE_SCOPES,
    clientId: PHONE_CLIENT.id,
    clientMode: PHONE_CLIENT.mode,
    platform: PHONE_CLIENT.platform,
    deviceFamily: PHONE_CLIENT.deviceFamily,
  });
  await approveDevicePairing(request.request.requestId);
  const deviceToken = (await getPairedDevice(identity.deviceId))?.tokens?.operator?.token ?? "";
  return { identity, deviceToken };
}

function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
}

describe("a phone signed in to the platform", () => {
  let started: Awaited<ReturnType<typeof startServerWithClient>>;
  const sockets: WebSocket[] = [];
  async function socket(headers?: Record<string, string>): Promise<WebSocket> {
    const ws = await openWs(started.port, headers);
    sockets.push(ws);
    return ws;
  }

  beforeEach(async () => {
    started = await startServerWithClient("secret");
    verdicts = new Map();
  });
  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      ws.close();
    }
    setProcessPlatformTokenVerifier(null);
    started.ws.close();
    await started.server.close();
    started.envSnapshot.restore();
  });

  test("connects as a chat client and as a node with no pairing approval, bound to its platform device", async () => {
    hosted();
    verdicts.set("token-1", { ok: true, claims: claims() });
    const deviceId = loadOrCreateDeviceIdentity(identityPath("platform-phone")).deviceId;

    const chatWs = await socket();
    const chat = await connectPhone(chatWs, "platform-phone", { platformToken: "token-1" });
    expect(chat.ok, chat.error?.message).toBe(true);
    const hello = chat.payload as { auth?: { deviceToken?: string }; features: { methods: string[] } };
    // An operator token for the HTTP routes the phone uses; it opens no connection here (below).
    const operatorToken = hello.auth?.deviceToken; // secret-scan-ok: read off the test's own hello
    expect(operatorToken).toBeTruthy();
    expect(hello.features.methods).toContain("auth.renew");

    const node = await connectPhone(await socket(), "platform-phone", { platformToken: "token-1" }, "node");
    expect(node.ok, node.error?.message).toBe(true);

    // Bound before hello-ok goes out.
    await expect
      .poll(async () => (await getPairedDevice(deviceId))?.platformSignIn, { timeout: 10_000 })
      .toEqual({ deviceId: "platform-device-1", subject: "person-1" });
    const record = await getPairedDevice(deviceId);
    expect(record?.roles?.toSorted()).toEqual(["node", "operator"]);
    // The person, the way the web sign-in keys them: on `sub`, with the role from `app_role`.
    expect(peekProcessPlayerOneAuthService()?.getUser("person-1")).toMatchObject({
      id: "person-1",
      username: "sam@example.com",
      role: "admin",
    });

    // The operator token dies with the phone's last operator connection (contract v1.1); the node's with its own.
    const chatClosed = closed(chatWs);
    chatWs.close();
    await chatClosed;
    await expect
      .poll(async () => (await getPairedDevice(deviceId))?.tokens?.operator?.token, { timeout: 10_000 })
      .not.toBe(operatorToken);
  });

  test("is refused on a self-hosted gateway, which takes no instance tokens", async () => {
    setProcessPlatformTokenVerifier(null);
    const res = await connectPhone(await socket(), "self-hosted-phone", { platformToken: "token-1" });
    expect(res.ok).toBe(false);
    expect(res.error?.details).toEqual({ code: "PLATFORM_TOKEN_INVALID", reason: "not-hosted" });
  });

  test("is refused with a token the check refuses", async () => {
    hosted();
    verdicts.set("stale", { ok: false, reason: "expired", detail: "ERR_JWT_EXPIRED" });
    const res = await connectPhone(await socket(), "stale-phone", { platformToken: "stale" });
    expect(res.ok).toBe(false);
    expect(res.error?.details).toEqual({ code: "PLATFORM_TOKEN_INVALID", reason: "expired" });
  });

  test("cannot come back with its Arc device token alone once it signed in through the platform", async () => {
    hosted();
    // Paired the old way first (a device-code sign-in), with a device token that worked.
    const { identity, deviceToken } = await pairOldWay("moving-phone");
    const before = await connectPhone(await socket(), "moving-phone", { deviceToken });
    expect(before.ok, before.error?.message).toBe(true);

    verdicts.set("token-2", { ok: true, claims: claims({ deviceId: "platform-device-2" }) });
    const platform = await connectPhone(await socket(), "moving-phone", { platformToken: "token-2" });
    expect(platform.ok, platform.error?.message).toBe(true);
    await expect
      .poll(async () => (await getPairedDevice(identity.deviceId))?.platformSignIn, { timeout: 10_000 })
      .toBeDefined();

    const after = await connectPhone(await socket(), "moving-phone", { deviceToken });
    expect(after.ok).toBe(false);
    expect(after.error?.details).toEqual({ code: "PLATFORM_TOKEN_REQUIRED", reason: "platform-token-required" });
  });

  test("binds its record only once the connect has gone through, so a failed one leaves it paired the old way", async () => {
    const { identity, deviceToken } = await pairOldWay("half-way-phone");
    // The check answers only after the handshake has timed out and the gateway closed the socket: the token is good,
    // the connect is not.
    let asked = false;
    let answer: (verdict: PlatformTokenVerdict) => void = () => {};
    const verdict = new Promise<PlatformTokenVerdict>((resolve) => {
      answer = resolve;
    });
    setProcessPlatformTokenVerifier({
      verifyPlatformToken: async () => {
        asked = true;
        return await verdict;
      },
    });
    const previousTimeout = process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS;
    process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = "2000";
    try {
      await expect(connectPhone(await socket(), "half-way-phone", { platformToken: "slow" })).rejects.toThrow(
        /handshake timeout/,
      );
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS;
      } else {
        process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS = previousTimeout;
      }
    }
    expect(asked).toBe(true);
    answer({ ok: true, claims: claims({ deviceId: "platform-device-3" }) });
    // The handshake runs on past the closed socket and stamps the record as connected just before hello-ok, which is
    // after the point the binding used to be written.
    await expect
      .poll(async () => (await getPairedDevice(identity.deviceId))?.lastConnectedAtMs, { timeout: 10_000 })
      .toBeDefined();
    expect((await getPairedDevice(identity.deviceId))?.platformSignIn).toBeUndefined();

    hosted();
    const again = await connectPhone(await socket(), "half-way-phone", { deviceToken });
    expect(again.ok, again.error?.message).toBe(true);
  });

  test("renews on the same person and device, refuses another device, and is closed at exp without one", async () => {
    hosted();
    // Tokens already inside the 30 s of skew, so a connection's clock runs out a second or two after it opens. Each
    // phone is its own platform device: one platform device is one record here, held by the key that bound it first.
    const renewing = { deviceId: "platform-device-7" };
    verdicts.set("lapses-soon", { ok: true, claims: claims({ ...renewing, expiresAtMs: Date.now() - 28_500 }) });
    verdicts.set("lapses-later", {
      ok: true,
      claims: claims({ deviceId: "platform-device-8", expiresAtMs: Date.now() - 27_000 }),
    });
    verdicts.set("next", { ok: true, claims: claims({ ...renewing, expiresAtMs: Date.now() + 600_000 }) });
    verdicts.set("other-device", { ok: true, claims: claims({ deviceId: "platform-device-9" }) });

    const renewed = await socket();
    let renewedClose: { code: number; reason: string } | undefined;
    void closed(renewed).then((result) => {
      renewedClose = result;
    });
    expect((await connectPhone(renewed, "renewing-phone", { platformToken: "lapses-soon" })).ok).toBe(true);
    const refused = await rpcReq(renewed, "auth.renew", { platformToken: "other-device" }); // secret-scan-ok: a stand-in name
    expect(refused.ok).toBe(false);
    const answer = await rpcReq<{ expiresAtMs: number }>(renewed, "auth.renew", { platformToken: "next" });
    expect(answer.ok, answer.error?.message).toBe(true);
    expect(answer.payload?.expiresAtMs).toBeGreaterThan(Date.now() + 500_000);

    const lapsing = await socket();
    const lapsed = closed(lapsing);
    expect((await connectPhone(lapsing, "lapsing-phone", { platformToken: "lapses-later" })).ok).toBe(true);
    expect(await lapsed).toEqual({
      code: PLATFORM_TOKEN_EXPIRED_CLOSE_CODE,
      reason: PLATFORM_TOKEN_EXPIRED_CLOSE_REASON,
    });
    // By now the token the renewed connection opened with has run out too: the renewal is what kept it.
    expect(renewedClose).toBeUndefined();
    expect(renewed.readyState).toBe(WebSocket.OPEN);
  });

  test("refuses a copied token under another key, and leaves the phone that holds the platform device connected", async () => {
    hosted();
    // The token is a bearer token: the same one presented under a fresh key, as a copy off the phone would be.
    verdicts.set("token-10", { ok: true, claims: claims({ deviceId: "platform-device-10" }) });
    const phoneId = loadOrCreateDeviceIdentity(identityPath("real-phone")).deviceId;
    const strangerId = loadOrCreateDeviceIdentity(identityPath("stranger")).deviceId;
    const phone = await socket();
    let phoneClose: { code: number; reason: string } | undefined;
    void closed(phone).then((result) => {
      phoneClose = result;
    });
    expect((await connectPhone(phone, "real-phone", { platformToken: "token-10" })).ok).toBe(true);
    await expect
      .poll(async () => (await getPairedDevice(phoneId))?.platformSignIn, { timeout: 10_000 })
      .toEqual({ deviceId: "platform-device-10", subject: "person-1" });

    const copy = await connectPhone(await socket(), "stranger", { platformToken: "token-10" });
    expect(copy.ok).toBe(false);
    expect(copy.error?.details).toEqual({ code: "PLATFORM_TOKEN_INVALID", reason: "device-bound-elsewhere" });
    // Nothing paired under the stranger's key, and the phone's record, binding and connection are as they were.
    expect(await getPairedDevice(strangerId)).toBeNull();
    expect((await getPairedDevice(phoneId))?.platformSignIn).toEqual({
      deviceId: "platform-device-10",
      subject: "person-1",
    });
    const renew = await rpcReq(phone, "auth.renew", { platformToken: "token-10" }); // secret-scan-ok: a stand-in name
    expect(renew.ok, renew.error?.message).toBe(true);
    expect(phoneClose).toBeUndefined();
  });

  test("refuses the loser of two keys binding one platform device at once, with no window and no record left", async () => {
    hosted();
    verdicts.set("token-12", { ok: true, claims: claims({ deviceId: "platform-device-12" }) });
    const { identity: winner } = await pairOldWay("race-winner");
    const loserId = loadOrCreateDeviceIdentity(identityPath("race-loser")).deviceId;
    // The other key binds the platform device in the moment after this connect's handshake found it unheld: from inside
    // the person's sign-in, which runs after that check and before this connect pairs its key.
    const auth = peekProcessPlayerOneAuthService();
    expect(auth).toBeDefined();
    const upsert = auth!.upsertPlatformUser.bind(auth);
    let racing: Promise<unknown> | undefined;
    auth!.upsertPlatformUser = (params) => {
      racing ??= bindPairedDeviceToPlatformDevice(winner.deviceId, {
        deviceId: "platform-device-12",
        subject: "person-1",
      });
      return upsert(params);
    };
    try {
      const loser = await socket();
      const loserClosed = closed(loser);
      const res = await connectPhone(loser, "race-loser", { platformToken: "token-12" });
      // Refused in the connect's own answer: no hello-ok, so no request is served and no event heard on this socket.
      expect(res.ok).toBe(false);
      expect(res.error?.details).toEqual({ code: "PLATFORM_TOKEN_INVALID", reason: "device-bound-elsewhere" });
      expect((await loserClosed).code).toBe(1008);
    } finally {
      auth!.upsertPlatformUser = upsert;
    }
    expect(racing).toBeDefined();
    await racing;
    // The record this connect paired is gone again, not left approved and bound to nothing, and it was not
    // denylisted; the platform device stays with the key that bound it.
    expect(await getPairedDevice(loserId)).toBeNull();
    expect(await isDeviceRevoked(loserId)).toBe(false);
    expect((await getPairedDevice(winner.deviceId))?.platformSignIn).toEqual({
      deviceId: "platform-device-12",
      subject: "person-1",
    });
  });

  test("leaves a phone no working node token once the gateway restarts with device sign-in off", async () => {
    hosted();
    verdicts.set("token-13", { ok: true, claims: claims({ deviceId: "platform-device-13" }) });
    const deviceId = loadOrCreateDeviceIdentity(identityPath("node-phone")).deviceId;
    const node = await connectPhone(await socket(), "node-phone", { platformToken: "token-13" }, "node");
    expect(node.ok, node.error?.message).toBe(true);
    const nodeToken = (node.payload as { auth?: { deviceToken?: string } }).auth?.deviceToken ?? ""; // secret-scan-ok: read off the test's own hello
    expect(nodeToken).toBeTruthy();
    await expect.poll(async () => (await getPairedDevice(deviceId))?.platformSignIn, { timeout: 10_000 }).toBeDefined();

    // `gateway.auth.platformDeviceSignIn: false`: the restarted gateway holds no check, so it no longer asks a bound
    // record for an instance token, and the token the phone kept is all that could let it in.
    for (const ws of sockets.splice(0)) {
      ws.close();
    }
    started.ws.close();
    await started.server.close();
    started.envSnapshot.restore();
    started = await startServerWithClient("secret");
    setProcessPlatformTokenVerifier(null);

    const kept = await connectPhone(await socket(), "node-phone", { deviceToken: nodeToken }, "node");
    expect(kept.ok).toBe(false);
    // The record's current node token still connects, so it is the kept copy that no longer works.
    const current = (await getPairedDevice(deviceId))?.tokens?.node?.token ?? "";
    expect(current).not.toBe(nodeToken);
    const fresh = await connectPhone(await socket(), "node-phone", { deviceToken: current }, "node");
    expect(fresh.ok, fresh.error?.message).toBe(true);
  });

  test("pairs a new phone with a person's approval beside platform sign-in, and a paired phone reconnects after a restart", async () => {
    hosted();
    // Platform sign-in is on, and a phone that sends no instance token goes the old way. From outside (a proxy names
    // its address), so the pairing is not the silent local one.
    const remote = { "x-forwarded-for": "203.0.113.70" };
    const deviceId = loadOrCreateDeviceIdentity(identityPath("paired-phone")).deviceId;
    const first = await connectPhone(await socket(remote), "paired-phone", { token: "secret" });
    expect(first.ok).toBe(false);
    expect(first.error?.message).toContain("pairing required");
    const pending = (await listDevicePairing()).pending.find((request) => request.deviceId === deviceId);
    expect(pending).toBeDefined();
    await approveDevicePairing(pending?.requestId ?? "");

    const approved = await connectPhone(await socket(remote), "paired-phone", { token: "secret" });
    expect(approved.ok, approved.error?.message).toBe(true);
    const deviceToken = (approved.payload as { auth?: { deviceToken?: string } }).auth?.deviceToken ?? ""; // secret-scan-ok: read off the test's own hello
    expect(deviceToken).toBeTruthy();
    expect((await getPairedDevice(deviceId))?.platformSignIn).toBeUndefined();

    // A platform phone beside it on the same gateway.
    verdicts.set("token-11", { ok: true, claims: claims({ deviceId: "platform-device-11" }) });
    expect((await connectPhone(await socket(), "platform-beside", { platformToken: "token-11" })).ok).toBe(true);

    // The gateway restarts (the start-time rotation touches only records bound to a platform device), and the paired
    // phone comes back with its own device token.
    for (const ws of sockets.splice(0)) {
      ws.close();
    }
    started.ws.close();
    await started.server.close();
    started.envSnapshot.restore();
    started = await startServerWithClient("secret");
    hosted();
    const back = await connectPhone(await socket(remote), "paired-phone", { deviceToken });
    expect(back.ok, back.error?.message).toBe(true);
  });
});
