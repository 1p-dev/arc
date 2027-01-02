import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import { deriveCodeChallenge } from "../infra/device-code.js";
import {
  approveDevicePairing,
  getPairedDevice,
  isDeviceRevoked,
  markDevicePairingConnected,
  requestDevicePairing,
  verifyDeviceToken,
} from "../infra/device-pairing.js";
import { PUSH_APP_IDS } from "../infra/push-apps.js";
import { listPushRegistrations, registerPushToken } from "../infra/push-registrations.js";
import {
  SIGNED_OUT_CLOSE_DELAY_MS,
  SIGN_IN_ENDED_CLOSE_REASON,
  deviceAccessEndedSince,
  deviceAccessMark,
  endDeviceAccess,
  recordDeviceAccessEnded,
} from "./device-access-endings.js";
import {
  PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS,
  createPlayerOneAuthService,
  type PlayerOneAuthService,
  type PlayerOneAuthUser,
} from "./player-one-auth-service.js";
import type { GatewayWsClient } from "./server/ws-types.js";

const SCOPES = ["operator.read"];
const VERIFIER = "device-access-verifier-long-enough-for-pkce-1";

describe("device access after a sign-in ends", () => {
  let baseDir: string;
  let clock: number;
  let service: PlayerOneAuthService;
  let ann: PlayerOneAuthUser;
  let bob: PlayerOneAuthUser;
  let clients: Set<GatewayWsClient>;

  beforeEach(async () => {
    baseDir = mkdtempSync(path.join(tmpdir(), "device-access-endings-"));
    clock = Date.now();
    clients = new Set();
    service = await createPlayerOneAuthService({
      seedUsername: "admin",
      seedPassword: "admin-password", // secret-scan-ok: inert fixture
      now: () => clock,
      deviceBootstrapBaseDir: baseDir,
    });
    service.onDeviceAccessEnded((event) =>
      endDeviceAccess(event, { clients, baseDir, log: { info: () => {}, warn: () => {} } }),
    );
    ann = (await service.createUser("ann", "ann-password", "user"))!;
    bob = (await service.createUser("bob", "bob-password", "user"))!;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await service.whenSessionsPersisted();
    rmSync(baseDir, { recursive: true, force: true });
  });

  /** Pair a device for a person, as a connect does, and answer its operator token. */
  async function pair(deviceId: string, signedInUserId?: string, role = "operator"): Promise<string> {
    const { request } = await requestDevicePairing(
      { deviceId, publicKey: `key-${deviceId}`, role, scopes: role === "operator" ? SCOPES : [] },
      baseDir,
    );
    await approveDevicePairing(request.requestId, baseDir);
    const record = await markDevicePairingConnected(deviceId, undefined, baseDir, { signedInUserId });
    return record!.tokens![role].token;
  }

  function connect(deviceId: string, role = "operator") {
    const close = vi.fn();
    clients.add({ connect: { device: { id: deviceId }, role }, socket: { close } } as unknown as GatewayWsClient);
    return close;
  }

  async function works(deviceId: string, token: string, role = "operator"): Promise<boolean> {
    const scopes = role === "operator" ? SCOPES : [];
    return (await verifyDeviceToken({ deviceId, token, role, scopes, baseDir })).ok;
  }

  it("signs a removed user out of every device, including one whose session ran out, and nobody else", async () => {
    const lapsed = await pair("ann-old", ann.id);
    service.generateToken(ann, "ann-old");
    clock += PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS + 1;
    const current = await pair("ann-new", ann.id);
    const session = service.generateToken(ann, "ann-new");
    const node = await pair("ann-pc", ann.id, "node");
    const other = await pair("bob-1", bob.id);
    const closes = ["ann-old", "ann-new"].map((id) => connect(id));
    closes.push(connect("ann-pc", "node"));
    const bobClose = connect("bob-1");

    expect(service.deleteUser(ann.id)).toBe(true);
    expect(await service.whenAccessEnded(ann.id)).toBe(true);

    expect(service.validateToken(session)).toBeNull();
    expect(await works("ann-old", lapsed)).toBe(false);
    expect(await works("ann-new", current)).toBe(false);
    expect(await works("ann-pc", node, "node")).toBe(false);
    for (const close of closes) {
      expect(close).toHaveBeenCalledWith(1008, SIGN_IN_ENDED_CLOSE_REASON);
    }
    expect(await works("bob-1", other)).toBe(true);
    expect(bobClose).not.toHaveBeenCalled();
    // The pairing stays, off the denylist, so a new sign-in pairs the same device.
    expect(await getPairedDevice("ann-new", baseDir)).not.toBeNull();
    expect(await isDeviceRevoked("ann-new", baseDir)).toBe(false);
  });

  it("ends a device a session names before its record does, never one that names somebody else", async () => {
    const unnamed = await pair("ann-1");
    service.generateToken(ann, "ann-1");
    const bobs = await pair("bob-1", bob.id);
    service.generateToken(ann, "bob-1");
    service.deleteUser(ann.id);
    await service.whenAccessEnded(ann.id);
    expect(await works("ann-1", unnamed)).toBe(false);
    expect(await works("bob-1", bobs)).toBe(true);
  });

  it("keeps the browser a password was changed in and signs the person's other devices out", async () => {
    const here = await pair("ann-here", ann.id);
    const there = await pair("ann-there", ann.id);
    const keepSession = service.generateToken(ann, "ann-here");
    const otherSession = service.generateToken(ann, "ann-there");
    const hereClose = connect("ann-here");
    const thereClose = connect("ann-there");

    await service.updateUser(ann.id, { password: "ann-password-2" }, { keepSession }); // secret-scan-ok: inert fixture
    expect(await service.whenAccessEnded(ann.id)).toBe(true);

    expect(service.validateToken(keepSession)?.id).toBe(ann.id);
    expect(await works("ann-here", here)).toBe(true);
    expect(hereClose).not.toHaveBeenCalled();
    expect(service.validateToken(otherSession)).toBeNull();
    expect(await works("ann-there", there)).toBe(false);
    expect(thereClose).toHaveBeenCalledOnce();
  });

  it("keeps nothing for a session of another person, and nothing changes with a role", async () => {
    const token = await pair("ann-1", ann.id);
    const adminSession = service.generateToken(bob, "bob-1");
    await service.updateUser(ann.id, { role: "admin" }, { keepSession: adminSession });
    expect(await works("ann-1", token)).toBe(true);
    await service.updateUser(ann.id, { password: "ann-password-2" }, { keepSession: adminSession }); // secret-scan-ok: inert fixture
    await service.whenAccessEnded(ann.id);
    expect(await works("ann-1", token)).toBe(false);
    expect(service.validateToken(adminSession)?.id).toBe(bob.id);
  });

  it("ends unspent bootstrap tokens, sign-in codes and renewal keys with the password", async () => {
    const bootstrap = await service.issueBootstrapToken("node", undefined, { userId: ann.id });
    const key = await service.issueCompanionKey({ userId: ann.id, deviceId: "ann-pc" });
    const bobKey = await service.issueCompanionKey({ userId: bob.id, deviceId: "bob-pc" });
    const madeAt = clock;
    const code = await service.issueDeviceCode({
      userId: ann.id,
      state: "state",
      challenge: deriveCodeChallenge(VERIFIER),
      redirectUri: "http://127.0.0.1:4100/callback",
      deviceName: "Ann's PC",
      platform: "windows",
      ownOrigin: null,
    });
    clock += 1;
    await service.updateUser(ann.id, { password: "ann-password-2" }); // secret-scan-ok: inert fixture
    await service.whenAccessEnded(ann.id);

    const spent = { deviceId: "d", publicKey: "k", role: "node", scopes: [], baseDir };
    expect((await verifyDeviceBootstrapToken({ ...spent, token: bootstrap! })).ok).toBe(false);
    expect(await service.redeemCompanionKey(key!)).toBeNull();
    expect((await service.redeemCompanionKey(bobKey!))?.user.id).toBe(bob.id);
    expect((await service.redeemDeviceCode({ code: code!, codeVerifier: VERIFIER })).ok).toBe(false);
    // A code or key taken just before the change buys nothing after it; a new sign-in does.
    const earlier = { userId: ann.id, grantedAtMs: madeAt };
    expect(await service.issueBootstrapToken("node", undefined, earlier)).toBeNull();
    expect(await service.issueCompanionKey({ ...earlier, deviceId: "ann-pc" })).toBeNull();
    expect(await service.issueBootstrapToken("node", undefined, { userId: ann.id })).not.toBeNull();
  });

  it("ends the page's own access on sign-out, a moment after the page has closed", async () => {
    const token = await pair("ann-1", ann.id);
    const elsewhere = await pair("ann-2", ann.id);
    const session = service.generateToken(ann, "ann-1");
    const page = connect("ann-1");
    const node = connect("ann-1", "node");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    await service.signOut(session);
    expect(service.validateToken(session)).toBeNull();
    expect(await works("ann-1", token)).toBe(false);
    expect(await works("ann-2", elsewhere)).toBe(true);
    expect(page).not.toHaveBeenCalled();
    const next = connect("ann-1");
    vi.advanceTimersByTime(SIGNED_OUT_CLOSE_DELAY_MS);
    expect(page).toHaveBeenCalledWith(1008, SIGN_IN_ENDED_CLOSE_REASON);
    expect(node).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("leaves the devices alone when a session only runs out its 24 hours", async () => {
    const token = await pair("ann-1", ann.id);
    const session = service.generateToken(ann, "ann-1");
    const close = connect("ann-1");
    clock += PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS + 1;
    expect(service.validateToken(session)).toBeNull();
    expect(await works("ann-1", token)).toBe(true);
    expect(close).not.toHaveBeenCalled();
  });

  it("answers for a connect whose person's sign-in ended while it ran", async () => {
    const before = deviceAccessMark();
    const keepSession = service.generateToken(ann, "ann-here");
    await service.updateUser(ann.id, { password: "ann-password-2" }, { keepSession }); // secret-scan-ok: inert fixture
    await service.whenAccessEnded(ann.id);
    expect(deviceAccessEndedSince(before, { deviceId: "ann-new", userId: ann.id })).toBe(true);
    expect(deviceAccessEndedSince(before, { deviceId: "ann-here", userId: ann.id })).toBe(false);
    expect(deviceAccessEndedSince(before, { deviceId: "bob-1", userId: bob.id })).toBe(false);
    expect(deviceAccessEndedSince(deviceAccessMark(), { deviceId: "ann-new", userId: ann.id })).toBe(false);
  });

  it("says so when an ending could not be completed", async () => {
    service.onDeviceAccessEnded(() => {
      throw new Error("disk full");
    });
    const token = await pair("ann-1", ann.id);
    service.deleteUser(ann.id);
    expect(await service.whenAccessEnded(ann.id)).toBe(false);
    expect(await works("ann-1", token)).toBe(false);
  });

  it("records direct device access endings for both key ids and platform revocation ids", () => {
    const before = deviceAccessMark();
    recordDeviceAccessEnded("dev-removed", "platform:plat-1");
    expect(deviceAccessEndedSince(before, { deviceId: "dev-removed" })).toBe(true);
    expect(deviceAccessEndedSince(before, { deviceId: "other-key", platformDeviceId: "platform:plat-1" })).toBe(true);
    expect(deviceAccessEndedSince(before, { deviceId: "dev-unrelated" })).toBe(false);
    expect(deviceAccessEndedSince(deviceAccessMark(), { deviceId: "dev-removed" })).toBe(false);
  });

  it("names a record by its bootstrap token, and by a session only while it names nobody", async () => {
    const stamp = async (options: { signedInUserId?: string; sessionUserId?: string }) =>
      (await markDevicePairingConnected("d-1", undefined, baseDir, options))?.signedInUserId;
    await pair("d-1");
    expect(await stamp({ sessionUserId: ann.id })).toBe(ann.id);
    expect(await stamp({ sessionUserId: bob.id })).toBe(ann.id);
    expect(await stamp({ signedInUserId: bob.id, sessionUserId: ann.id })).toBe(bob.id);
    expect(await stamp({})).toBe(bob.id);
  });

  it("signs out all other devices and revokes all renewal keys for a user while keeping the current browser", async () => {
    const here = await pair("ann-here", ann.id);
    const otherBrowser = await pair("ann-browser", ann.id);
    const otherNode = await pair("ann-node", ann.id, "node");
    const bobBrowser = await pair("bob-1", bob.id);
    const keepSession = service.generateToken(ann, "ann-here");
    const otherSession = service.generateToken(ann, "ann-browser");
    const bobSession = service.generateToken(bob, "bob-1");
    const bootstrap = await service.issueBootstrapToken("node", undefined, { userId: ann.id });
    const annKey = await service.issueCompanionKey({ userId: ann.id, deviceId: "ann-node" });
    const bobKey = await service.issueCompanionKey({ userId: bob.id, deviceId: "bob-node" });
    const code = await service.issueDeviceCode({
      userId: ann.id,
      state: "state-other-sweep",
      challenge: deriveCodeChallenge(VERIFIER),
      redirectUri: "http://127.0.0.1:4100/callback",
      deviceName: "Ann's PC",
      platform: "windows",
      ownOrigin: null,
    });
    const hereClose = connect("ann-here");
    const otherBrowserClose = connect("ann-browser");
    const otherNodeClose = connect("ann-node", "node");
    const bobClose = connect("bob-1");

    expect(await service.signOutOtherDevices(keepSession)).toBe("ok");

    expect(service.validateToken(keepSession)?.id).toBe(ann.id);
    expect(await works("ann-here", here)).toBe(true);
    expect(hereClose).not.toHaveBeenCalled();

    expect(service.validateToken(otherSession)).toBeNull();
    expect(await works("ann-browser", otherBrowser)).toBe(false);
    expect(await works("ann-node", otherNode, "node")).toBe(false);
    expect(otherBrowserClose).toHaveBeenCalledWith(1008, SIGN_IN_ENDED_CLOSE_REASON);
    expect(otherNodeClose).toHaveBeenCalledWith(1008, SIGN_IN_ENDED_CLOSE_REASON);
    expect(await service.redeemCompanionKey(annKey!)).toBeNull();
    const spent = { deviceId: "d", publicKey: "k", role: "node", scopes: [], baseDir };
    expect((await verifyDeviceBootstrapToken({ ...spent, token: bootstrap! })).ok).toBe(false);
    expect((await service.redeemDeviceCode({ code: code!, codeVerifier: VERIFIER })).ok).toBe(false);

    // Other users are unaffected.
    expect(service.validateToken(bobSession)?.id).toBe(bob.id);
    expect(await works("bob-1", bobBrowser)).toBe(true);
    expect(bobClose).not.toHaveBeenCalled();
    expect((await service.redeemCompanionKey(bobKey!))?.user.id).toBe(bob.id);
  });

  it("does not touch unnamed paired devices on a multi-user instance during logout-other-devices", async () => {
    const unnamedNode = await pair("unnamed-node", undefined, "node");
    const unnamedNodeClose = connect("unnamed-node", "node");
    await registerPushToken({
      deviceId: "unnamed-node",
      userId: null,
      token: "push-token-unnamed", // secret-scan-ok: inert fixture
      kind: "apns",
      appId: PUSH_APP_IDS[0],
      baseDir,
    });

    // Another user binds a session and a companion key to the unnamed device id, then signs out their other devices.
    const bobUnnamedSession = service.generateToken(bob, "unnamed-node");
    const bobUnnamedKey = await service.issueCompanionKey({ userId: bob.id, deviceId: "unnamed-node" });
    const bobKeep = service.generateToken(bob, "bob-keep");

    expect(await service.signOutOtherDevices(bobKeep)).toBe("ok");

    // Bob's own session and renewal key end, but the unnamed paired device stays intact.
    expect(service.validateToken(bobUnnamedSession)).toBeNull();
    expect(await service.redeemCompanionKey(bobUnnamedKey!)).toBeNull();
    expect(await works("unnamed-node", unnamedNode, "node")).toBe(true);
    expect(unnamedNodeClose).not.toHaveBeenCalled();
    expect((await listPushRegistrations(baseDir)).map((row) => row.deviceId)).toEqual(["unnamed-node"]);
  });

  it("still sweeps an unnamed device named by a session or key on a single-user instance", async () => {
    const soloDir = mkdtempSync(path.join(tmpdir(), "device-access-endings-solo-"));
    try {
      const soloClients = new Set<GatewayWsClient>();
      const soloService = await createPlayerOneAuthService({
        seedUsername: "admin",
        seedPassword: "admin-password", // secret-scan-ok: inert fixture
        now: () => clock,
        deviceBootstrapBaseDir: soloDir,
      });
      soloService.onDeviceAccessEnded((event) =>
        endDeviceAccess(event, { clients: soloClients, baseDir: soloDir, log: { info: () => {}, warn: () => {} } }),
      );
      const admin = soloService.listUsers()[0];
      const { request } = await requestDevicePairing(
        { deviceId: "solo-legacy", publicKey: "key-solo-legacy", role: "node", scopes: [] },
        soloDir,
      );
      const approved = await approveDevicePairing(request.requestId, soloDir);
      const soloToken = approved!.device.tokens!.node.token; // secret-scan-ok: test runtime token
      const close = vi.fn();
      soloClients.add({
        connect: { device: { id: "solo-legacy" }, role: "node" },
        socket: { close },
      } as unknown as GatewayWsClient);

      await soloService.issueCompanionKey({ userId: admin.id, deviceId: "solo-legacy" });
      const keepSession = soloService.generateToken(admin, "solo-keep");

      expect(await soloService.signOutOtherDevices(keepSession)).toBe("ok");
      expect(
        (
          await verifyDeviceToken({
            deviceId: "solo-legacy",
            token: soloToken,
            role: "node",
            scopes: [],
            baseDir: soloDir,
          })
        ).ok,
      ).toBe(false);
      expect(close).toHaveBeenCalledWith(1008, SIGN_IN_ENDED_CLOSE_REASON);
      await soloService.whenSessionsPersisted();
    } finally {
      rmSync(soloDir, { recursive: true, force: true });
    }
  });

  it("rotates and closes devices approved manually with the approving user's signedInUserId", async () => {
    const { request } = await requestDevicePairing(
      { deviceId: "ann-manual-op", publicKey: "key-ann-manual-op", role: "operator", scopes: SCOPES },
      baseDir,
    );
    const approved = await approveDevicePairing(
      request.requestId,
      { signInMethod: "extension-address", signedInUserId: ann.id },
      baseDir,
    );
    expect(approved?.status).toBe("approved");
    if (!approved || approved.status !== "approved") {
      return;
    }
    const manualToken = approved.device.tokens!.operator.token; // secret-scan-ok: test runtime token
    const manualClose = connect("ann-manual-op", "operator");
    const keepSession = service.generateToken(ann, "ann-keep");

    expect(await service.signOutOtherDevices(keepSession)).toBe("ok");
    expect(await works("ann-manual-op", manualToken, "operator")).toBe(false);
    expect(manualClose).toHaveBeenCalledWith(1008, SIGN_IN_ENDED_CLOSE_REASON);
  });

  it("does not touch unnamed paired devices on a platform-sign-in instance even with only one loaded user", async () => {
    const oidcDir = mkdtempSync(path.join(tmpdir(), "device-access-endings-oidc-"));
    try {
      const oidcClients = new Set<GatewayWsClient>();
      const oidcService = await createPlayerOneAuthService({
        platformSignIn: true,
        now: () => clock,
        deviceBootstrapBaseDir: oidcDir,
      });
      oidcService.onDeviceAccessEnded((event) =>
        endDeviceAccess(event, { clients: oidcClients, baseDir: oidcDir, log: { info: () => {}, warn: () => {} } }),
      );
      const { request } = await requestDevicePairing(
        { deviceId: "alice-unnamed", publicKey: "key-alice-unnamed", role: "node", scopes: [] },
        oidcDir,
      );
      const approved = await approveDevicePairing(request.requestId, oidcDir);
      const nodeToken = approved!.device.tokens!.node.token; // secret-scan-ok: test runtime token
      const nodeClose = vi.fn();
      oidcClients.add({
        connect: { device: { id: "alice-unnamed" }, role: "node" },
        socket: { close: nodeClose },
      } as unknown as GatewayWsClient);
      await registerPushToken({
        deviceId: "alice-unnamed",
        userId: null,
        token: "push-token-alice-unnamed", // secret-scan-ok: inert fixture
        kind: "apns",
        appId: PUSH_APP_IDS[0],
        baseDir: oidcDir,
      });

      const bobOidc = oidcService.upsertPlatformUser({
        sub: "bob-oidc",
        email: "bob@example.test", // pii-ok: test fixture
        appRole: "user",
      })!;
      const bobUnnamedSession = oidcService.generateToken(bobOidc, "alice-unnamed");
      const bobUnnamedKey = await oidcService.issueCompanionKey({ userId: bobOidc.id, deviceId: "alice-unnamed" });
      const bobKeep = oidcService.generateToken(bobOidc, "bob-keep");

      expect(await oidcService.signOutOtherDevices(bobKeep)).toBe("ok");

      expect(oidcService.validateToken(bobUnnamedSession)).toBeNull();
      expect(await oidcService.redeemCompanionKey(bobUnnamedKey!)).toBeNull();
      expect(
        (
          await verifyDeviceToken({
            deviceId: "alice-unnamed",
            token: nodeToken,
            role: "node",
            scopes: [],
            baseDir: oidcDir,
          })
        ).ok,
      ).toBe(true);
      expect(nodeClose).not.toHaveBeenCalled();
      expect((await listPushRegistrations(oidcDir)).map((row) => row.deviceId)).toEqual(["alice-unnamed"]);
      await oidcService.whenSessionsPersisted();
    } finally {
      rmSync(oidcDir, { recursive: true, force: true });
    }
  });
});
