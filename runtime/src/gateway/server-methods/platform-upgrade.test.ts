import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../player-one-auth-service.js";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./types.js";

const mocks = vi.hoisted(() => ({
  peekProcessPlayerOneAuthService: vi.fn<() => PlayerOneAuthService | undefined>(),
}));

vi.mock("../player-one-auth-process.js", () => ({
  peekProcessPlayerOneAuthService: mocks.peekProcessPlayerOneAuthService,
  getProcessPlayerOneAuthService: vi.fn(),
  setProcessPlayerOneAuthServiceForTest: vi.fn(),
}));

import {
  createPlatformUpgradeHandlers,
  PLATFORM_UPGRADE_START_METHOD,
  PLATFORM_UPGRADE_STATUS_METHOD,
  platformUpgradeHandlers,
  resolvePlatformUpgradeActor,
} from "./platform-upgrade.js";

const SNAPSHOT = {
  configured: true,
  status: {
    upgradeAvailable: true,
    current: { gateway: "0.3.300", ui: "0.3.300" },
    target: { name: "0.3.301", gateway: "0.3.301", ui: "0.3.301" },
    deadline: null,
    state: null,
    operationId: null,
  },
  lastPolledAtMs: 1_700_000_000_000,
  lastError: null,
};

function operatorClient(deviceId?: string): GatewayClient {
  return {
    connId: "conn-1",
    clientIp: "10.0.0.5",
    connect: {
      role: "operator",
      scopes: ["operator.admin"],
      client: { id: "web" },
      ...(deviceId === undefined ? {} : { device: { id: deviceId } }),
    },
  } as unknown as GatewayClient;
}

/** A fake auth service and its one spy, held apart so an assertion never reads the method off the object. */
function authServiceWith(user: PlayerOneAuthUser | null): {
  service: PlayerOneAuthService;
  getUserByDeviceId: ReturnType<typeof vi.fn>;
} {
  const getUserByDeviceId = vi.fn(() => user);
  return { service: { getUserByDeviceId } as unknown as PlayerOneAuthService, getUserByDeviceId };
}

function call(
  handlers: ReturnType<typeof createPlatformUpgradeHandlers>,
  method: string,
  client: GatewayClient | null,
) {
  const respond = vi.fn();
  const handler = handlers[method];
  if (!handler) {
    throw new Error(`no handler for ${method}`);
  }
  const result = handler({
    req: { type: "req", id: "r1", method, params: {} },
    params: {},
    client,
    isWebchatConnect: () => false,
    respond,
    context: {} as GatewayRequestHandlerOptions["context"],
  } as GatewayRequestHandlerOptions);
  return Promise.resolve(result).then(() => respond);
}

beforeEach(() => {
  mocks.peekProcessPlayerOneAuthService.mockReset();
});

describe("platform.upgrade.status", () => {
  it("answers the link's snapshot after a refresh bounded to the freshness window", async () => {
    const refresh = vi.fn(async () => SNAPSHOT);
    const respond = await call(createPlatformUpgradeHandlers({ refresh }), PLATFORM_UPGRADE_STATUS_METHOD, null);
    expect(refresh).toHaveBeenCalledWith({ maxAgeMs: 60_000 });
    expect(respond).toHaveBeenCalledWith(true, SNAPSHOT);
  });
});

describe("platform.upgrade.start", () => {
  it("passes the signed-in user's id and username to the control plane and answers the operation", async () => {
    const start = vi.fn(async () => ({ ok: true as const, operationId: "op-1" }));
    const log = { info: vi.fn(), warn: vi.fn() };
    const handlers = createPlatformUpgradeHandlers({
      start,
      log,
      resolveUser: () => ({ id: "user-1", username: "person@example.test" }), // pii-ok: synthetic fixture
    });
    const respond = await call(handlers, PLATFORM_UPGRADE_START_METHOD, operatorClient("device-1"));
    expect(start).toHaveBeenCalledWith({ userId: "user-1", userEmail: "person@example.test" }); // pii-ok: synthetic fixture
    expect(respond).toHaveBeenCalledWith(true, { operationId: "op-1" });
    // Audited: the operation, the user's id and the connection's actor line,
    // never the username (it may be an email address).
    expect(log.info).toHaveBeenCalledTimes(1);
    const line = log.info.mock.calls[0][0] as string;
    expect(line).toContain("operation=op-1");
    expect(line).toContain("user=user-1");
    expect(line).toContain("device=device-1");
    expect(line).not.toContain("person@example.test"); // pii-ok: synthetic fixture
  });

  it("starts without a user when the connection carries no sign-in", async () => {
    const start = vi.fn(async () => ({ ok: true as const, operationId: "op-2" }));
    const handlers = createPlatformUpgradeHandlers({
      start,
      resolveUser: () => undefined,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await call(handlers, PLATFORM_UPGRADE_START_METHOD, operatorClient());
    expect(start).toHaveBeenCalledWith({ userId: undefined, userEmail: undefined });
  });

  it("answers the control plane's refusal as a deliberate refusal with its sentence", async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const handlers = createPlatformUpgradeHandlers({
      start: async () => ({
        ok: false,
        reason: "busy",
        message: "Instance already has an active operation",
        status: 409,
      }),
      resolveUser: () => ({ id: "user-1", username: "person" }),
      log,
    });
    const respond = await call(handlers, PLATFORM_UPGRADE_START_METHOD, operatorClient("device-1"));
    expect(respond).toHaveBeenCalledWith(false, {
      error: "platform_upgrade_busy",
      reason: "busy",
      message: "Instance already has an active operation",
      status: 409,
    });
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("answers not_configured on a self-hosted install without a status field", async () => {
    const handlers = createPlatformUpgradeHandlers({
      start: async () => ({
        ok: false,
        reason: "not_configured",
        message: "This instance is not linked to a control plane.",
      }),
      resolveUser: () => undefined,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    const respond = await call(handlers, PLATFORM_UPGRADE_START_METHOD, null);
    expect(respond).toHaveBeenCalledWith(false, {
      error: "platform_upgrade_not_configured",
      reason: "not_configured",
      message: "This instance is not linked to a control plane.",
    });
  });
});

describe("resolvePlatformUpgradeActor", () => {
  it("resolves the user through the connection's device id", () => {
    const { service, getUserByDeviceId } = authServiceWith({
      id: "user-1",
      username: "person@example.test", // pii-ok: synthetic fixture
      role: "admin",
      createdAt: "2026-10-15T00:00:00Z",
      isSeedUser: false,
    });
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(service);
    expect(resolvePlatformUpgradeActor(operatorClient("device-1"))).toEqual({
      id: "user-1",
      username: "person@example.test", // pii-ok: synthetic fixture
    });
    expect(getUserByDeviceId).toHaveBeenCalledWith("device-1");
  });

  it("is undefined for a connection without a device, a blank device id, no service, or no session", () => {
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(authServiceWith(null).service);
    expect(resolvePlatformUpgradeActor(null)).toBeUndefined();
    expect(resolvePlatformUpgradeActor(operatorClient())).toBeUndefined();
    expect(resolvePlatformUpgradeActor(operatorClient("   "))).toBeUndefined();
    expect(resolvePlatformUpgradeActor(operatorClient("device-1"))).toBeUndefined();
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(undefined);
    expect(resolvePlatformUpgradeActor(operatorClient("device-1"))).toBeUndefined();
  });
});

describe("the registered handlers", () => {
  it("expose exactly the two methods", () => {
    expect(Object.keys(platformUpgradeHandlers).toSorted()).toEqual([
      PLATFORM_UPGRADE_START_METHOD,
      PLATFORM_UPGRADE_STATUS_METHOD,
    ]);
  });
});
