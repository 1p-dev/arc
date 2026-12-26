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
import {
  SIGNED_OUT_CLOSE_DELAY_MS,
  SIGN_IN_ENDED_CLOSE_REASON,
  deviceAccessEndedSince,
  deviceAccessMark,
  endDeviceAccess,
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

  it("names a record by its bootstrap token, and by a session only while it names nobody", async () => {
    const stamp = async (options: { signedInUserId?: string; sessionUserId?: string }) =>
      (await markDevicePairingConnected("d-1", undefined, baseDir, options))?.signedInUserId;
    await pair("d-1");
    expect(await stamp({ sessionUserId: ann.id })).toBe(ann.id);
    expect(await stamp({ sessionUserId: bob.id })).toBe(ann.id);
    expect(await stamp({ signedInUserId: bob.id, sessionUserId: ann.id })).toBe(bob.id);
    expect(await stamp({})).toBe(bob.id);
  });
});
