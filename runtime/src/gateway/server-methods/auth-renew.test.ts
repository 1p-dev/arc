import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  approveDevicePairing,
  platformDeviceRevocationId,
  removePairedDevice,
  requestDevicePairing,
} from "../../infra/device-pairing.js";
import { isDualRoleMethod, resolveRequiredOperatorScopeForMethod } from "../method-scopes.js";
import type { PlatformTokenConnection } from "../platform-token-connection.js";
import type { PlatformTokenClaims, PlatformTokenVerdict } from "../platform-token.js";
import { isRoleAuthorizedForMethod } from "../role-policy.js";
import { AUTH_RENEW_METHOD, createAuthRenewHandlers } from "./auth-renew.js";

/**
 * `auth.renew` extends the calling connection on the next instance token, and only when that token names the same
 * person and the same platform device (contract v1, section 3). A refusal leaves the connection on its old clock.
 */

const CLAIMS: PlatformTokenClaims = {
  subject: "person-1",
  deviceId: "device-1",
  appRole: "admin",
  email: "sam@example.com",
  name: "Sam",
  expiresAtMs: 1_800_000_600_000,
};

type Answer = { ok: boolean; payload?: unknown; error?: { code: string; message: string; details?: unknown } };

function fakeConnection(): PlatformTokenConnection & {
  renew: Mock<(expiresAtMs: number) => void>;
  end: Mock<() => void>;
} {
  return {
    subject: "person-1",
    deviceId: "device-1",
    expiresAtMs: () => 1_800_000_300_000,
    renew: vi.fn<(expiresAtMs: number) => void>(),
    end: vi.fn<() => void>(),
  };
}

async function renew(params: {
  token?: unknown;
  verdict?: PlatformTokenVerdict;
  connection?: PlatformTokenConnection | null;
  hosted?: boolean;
  signedIn?: boolean;
  revokedIds?: Iterable<string>;
  paired?: boolean;
  closeDeviceConnections?: Mock<(deviceId: string, code: number, reason: string) => void> | null;
  socketClose?: Mock<(code?: number, reason?: string) => void>;
}): Promise<{
  answer: Answer;
  signIn: ReturnType<typeof vi.fn>;
  closeDeviceConnections: Mock<(deviceId: string, code: number, reason: string) => void>;
}> {
  const signIn = vi.fn(() => params.signedIn ?? true);
  const revoked = new Set(params.revokedIds ?? []);
  const closeDeviceConnections =
    params.closeDeviceConnections === null
      ? vi.fn<(deviceId: string, code: number, reason: string) => void>()
      : (params.closeDeviceConnections ?? vi.fn<(deviceId: string, code: number, reason: string) => void>());
  const handlers = createAuthRenewHandlers({
    verifier: () =>
      params.hosted === false
        ? undefined
        : { verifyPlatformToken: async () => params.verdict ?? { ok: true, claims: CLAIMS } },
    signIn,
    isDeviceRevoked: async (deviceId) => revoked.has(deviceId),
    hasPairedDevice: async () => params.paired ?? true,
  });
  let answer: Answer | undefined;
  const handler = handlers[AUTH_RENEW_METHOD] as unknown as (options: unknown) => Promise<void>;
  const connection = params.connection === undefined ? fakeConnection() : params.connection;
  await handler({
    params: { platformToken: params.token ?? "next-instance-token" }, // secret-scan-ok: inert fixture
    client: {
      connId: "conn-1",
      ...(params.socketClose ? { socket: { close: params.socketClose } } : {}),
      connect: { role: "operator", device: { id: "arc-device" } },
      ...(connection ? { internal: { platformToken: connection } } : {}),
    },
    ...(params.closeDeviceConnections === null ? {} : { context: { closeDeviceConnections } }),
    respond: (ok: boolean, payload?: unknown, error?: Answer["error"]) => {
      answer = { ok, payload, error };
    },
  });
  if (!answer) {
    throw new Error("auth.renew did not answer");
  }
  return { answer, signIn, closeDeviceConnections };
}

describe("auth.renew", () => {
  it("moves the connection to the new token's exp and answers it", async () => {
    const connection = fakeConnection();
    const { answer, signIn } = await renew({ connection });
    expect(answer).toEqual({ ok: true, payload: { expiresAtMs: CLAIMS.expiresAtMs }, error: undefined });
    expect(connection.renew).toHaveBeenCalledWith(CLAIMS.expiresAtMs);
    expect(signIn).toHaveBeenCalledWith(CLAIMS);
  });

  it.each<[string, Partial<PlatformTokenClaims>]>([
    ["another person", { subject: "person-2" }],
    ["another device of the same person", { deviceId: "device-2" }],
  ])("refuses a token naming %s, and leaves the connection on its old clock", async (_name, change) => {
    const connection = fakeConnection();
    const { answer } = await renew({ connection, verdict: { ok: true, claims: { ...CLAIMS, ...change } } });
    expect(answer.ok).toBe(false);
    expect(answer.error?.details).toEqual({ reason: "other-device" });
    expect(connection.renew).not.toHaveBeenCalled();
  });

  it("refuses a connection that did not sign in with an instance token", async () => {
    const { answer, signIn } = await renew({ connection: null });
    expect(answer.ok).toBe(false);
    expect(answer.error?.details).toEqual({ reason: "not-platform-connection" });
    expect(signIn).not.toHaveBeenCalled();
  });

  it("passes the check's refusal on, retryable only when the keys could not be read", async () => {
    const expired = await renew({ verdict: { ok: false, reason: "expired", detail: "ERR_JWT_EXPIRED" } });
    expect(expired.answer.error).toMatchObject({ details: { reason: "expired" }, retryable: false });
    const unavailable = await renew({ verdict: { ok: false, reason: "unavailable", detail: "timeout" } });
    expect(unavailable.answer.error).toMatchObject({ details: { reason: "unavailable" }, retryable: true });
  });

  it("refuses on a self-hosted gateway and refuses malformed params", async () => {
    expect((await renew({ hosted: false })).answer.error?.details).toEqual({ reason: "not-hosted" });
    expect((await renew({ token: "" })).answer.error?.message).toContain("invalid auth.renew params");
  });

  it("refuses renewal and closes the connection when the device key or platform device id is locally revoked", async () => {
    for (const revokedId of ["arc-device", platformDeviceRevocationId(CLAIMS.deviceId)]) {
      const connection = fakeConnection();
      const { answer, signIn, closeDeviceConnections } = await renew({ connection, revokedIds: [revokedId] });
      expect(answer.ok).toBe(false);
      expect(answer.error?.details).toEqual({ reason: "device-revoked" });
      expect(signIn).not.toHaveBeenCalled();
      expect(connection.renew).not.toHaveBeenCalled();
      expect(connection.end).toHaveBeenCalledTimes(1);
      expect(closeDeviceConnections).toHaveBeenCalledWith("arc-device", 1008, "device revoked");
    }
  });

  it("refuses renewal when the device pairing row was forgotten, and falls back to socket close when context lacks closeDeviceConnections", async () => {
    const connection = fakeConnection();
    const { answer, signIn, closeDeviceConnections } = await renew({ connection, paired: false });
    expect(answer.ok).toBe(false);
    expect(answer.error?.details).toEqual({ reason: "device-unpaired" });
    expect(signIn).not.toHaveBeenCalled();
    expect(connection.renew).not.toHaveBeenCalled();
    expect(connection.end).toHaveBeenCalledTimes(1);
    expect(closeDeviceConnections).toHaveBeenCalledWith("arc-device", 1000, "device unpaired");

    // When context.closeDeviceConnections is unavailable, fall back to direct socket.close.
    const fallbackConn = fakeConnection();
    const socketClose = vi.fn<(code?: number, reason?: string) => void>();
    const fallback = await renew({
      connection: fallbackConn,
      revokedIds: ["arc-device"],
      closeDeviceConnections: null,
      socketClose,
    });
    expect(fallback.answer.ok).toBe(false);
    expect(socketClose).toHaveBeenCalledWith(1008, "device revoked");
    expect(fallbackConn.end).toHaveBeenCalledTimes(1);

    // If neither close path exists, keep the expiry timer active instead of ending it.
    const noCloseConn = fakeConnection();
    const noClose = await renew({
      connection: noCloseConn,
      revokedIds: ["arc-device"],
      closeDeviceConnections: null,
    });
    expect(noClose.answer.ok).toBe(false);
    expect(noCloseConn.end).not.toHaveBeenCalled();
  });

  // That it is in hello's `features.methods` is pinned with every other method's, in `server-methods-list.test.ts`.
  it("is open to a phone's node and its chat client alike", () => {
    expect(isDualRoleMethod(AUTH_RENEW_METHOD)).toBe(true);
    expect(isRoleAuthorizedForMethod("node", AUTH_RENEW_METHOD)).toBe(true);
    expect(isRoleAuthorizedForMethod("operator", AUTH_RENEW_METHOD)).toBe(true);
    expect(resolveRequiredOperatorScopeForMethod(AUTH_RENEW_METHOD)).toBe("operator.read");
  });
});

describe("auth.renew default revocation check against the pairing store", () => {
  let tmpDir: string | undefined;
  let prevStateDir: string | undefined;

  afterEach(() => {
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it("refuses renewal after removePairedDevice denylists the device", async () => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    tmpDir = mkdtempSync(path.join(tmpdir(), "auth-renew-revoked-"));
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;

    const { request } = await requestDevicePairing({
      deviceId: "revoked-arc-device",
      publicKey: "pub-key-1",
      role: "operator",
      scopes: ["operator.read"],
    });
    await approveDevicePairing(request.requestId);
    await removePairedDevice("revoked-arc-device", undefined, { revoke: true });

    const signIn = vi.fn(() => true);
    const handlers = createAuthRenewHandlers({
      verifier: () => ({ verifyPlatformToken: async () => ({ ok: true, claims: CLAIMS }) }),
      signIn,
    });
    const handler = handlers[AUTH_RENEW_METHOD] as unknown as (options: unknown) => Promise<void>;
    const connection = fakeConnection();
    const closeDeviceConnections = vi.fn();
    let answer: Answer | undefined;
    await handler({
      params: { platformToken: "next-instance-token" }, // secret-scan-ok: inert fixture
      client: {
        connId: "conn-real-store",
        connect: { role: "operator", device: { id: "revoked-arc-device" } },
        internal: { platformToken: connection },
      },
      context: { closeDeviceConnections },
      respond: (ok: boolean, payload?: unknown, error?: Answer["error"]) => {
        answer = { ok, payload, error };
      },
    });
    expect(answer?.ok).toBe(false);
    expect(answer?.error?.details).toEqual({ reason: "device-revoked" });
    expect(signIn).not.toHaveBeenCalled();
    expect(connection.renew).not.toHaveBeenCalled();
    expect(connection.end).toHaveBeenCalledTimes(1);
    expect(closeDeviceConnections).toHaveBeenCalledWith("revoked-arc-device", 1008, "device revoked");
  });

  it("refuses renewal after removePairedDevice forgets the device without revoking", async () => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    tmpDir = mkdtempSync(path.join(tmpdir(), "auth-renew-forgotten-"));
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;

    const { request } = await requestDevicePairing({
      deviceId: "forgotten-arc-device",
      publicKey: "pub-key-2",
      role: "operator",
      scopes: ["operator.read"],
    });
    await approveDevicePairing(request.requestId);
    await removePairedDevice("forgotten-arc-device", undefined, { revoke: false });

    const signIn = vi.fn(() => true);
    const handlers = createAuthRenewHandlers({
      verifier: () => ({ verifyPlatformToken: async () => ({ ok: true, claims: CLAIMS }) }),
      signIn,
    });
    const handler = handlers[AUTH_RENEW_METHOD] as unknown as (options: unknown) => Promise<void>;
    const connection = fakeConnection();
    const closeDeviceConnections = vi.fn();
    let answer: Answer | undefined;
    await handler({
      params: { platformToken: "next-instance-token" }, // secret-scan-ok: inert fixture
      client: {
        connId: "conn-forgotten-store",
        connect: { role: "operator", device: { id: "forgotten-arc-device" } },
        internal: { platformToken: connection },
      },
      context: { closeDeviceConnections },
      respond: (ok: boolean, payload?: unknown, error?: Answer["error"]) => {
        answer = { ok, payload, error };
      },
    });
    expect(answer?.ok).toBe(false);
    expect(answer?.error?.details).toEqual({ reason: "device-unpaired" });
    expect(signIn).not.toHaveBeenCalled();
    expect(connection.renew).not.toHaveBeenCalled();
    expect(connection.end).toHaveBeenCalledTimes(1);
    expect(closeDeviceConnections).toHaveBeenCalledWith("forgotten-arc-device", 1000, "device unpaired");
  });
});
