import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SlimHealthSummary } from "../../commands/health.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../player-one-auth-service.js";
import { isRoleAuthorizedForMethod } from "../role-policy.js";
import {
  clearInstanceOverviewNodeWatcher,
  INSTANCE_OVERVIEW_COALESCE_WINDOW_MS,
  listInstanceOverviewNodeWatchers,
  notifyInstanceOverviewChanged,
  resetInstanceOverviewEventsForTest,
  setInstanceOverviewEmitter,
} from "../server/instance-overview-events.js";
import type { GatewayClient } from "./types.js";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(() => ({}) as never),
  listAgentsForGateway: vi.fn(),
  getSlimHealthCache: vi.fn<() => SlimHealthSummary | null>(),
  getGatewayBootedAtMs: vi.fn(() => 1_700_000_000_000),
  getStatusSummary: vi.fn(),
  getStatusSessionTotals: vi.fn(),
  readSiteSettings: vi.fn(),
  readBrandingIndex: vi.fn(),
  getPlayerOneBuildInfo: vi.fn(() => ({ commit: "abc1234", builtAt: "2026-09-06T00:00:00Z" })),
  peekProcessPlayerOneAuthService: vi.fn<() => PlayerOneAuthService | undefined>(),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: mocks.loadConfig,
}));
vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  listAgentsForGateway: mocks.listAgentsForGateway,
}));
vi.mock("../server/health-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../server/health-state.js")>()),
  getSlimHealthCache: mocks.getSlimHealthCache,
  getGatewayBootedAtMs: mocks.getGatewayBootedAtMs,
}));
vi.mock("../../commands/status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/status.js")>()),
  getStatusSummary: mocks.getStatusSummary,
  getStatusSessionTotals: mocks.getStatusSessionTotals,
}));
vi.mock("../../platform/site-settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../platform/site-settings.js")>()),
  readSiteSettings: mocks.readSiteSettings,
}));
vi.mock("../../branding/materialise.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../branding/materialise.js")>()),
  readBrandingIndex: mocks.readBrandingIndex,
}));
vi.mock("../../platform/build-info.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../platform/build-info.js")>()),
  getPlayerOneBuildInfo: mocks.getPlayerOneBuildInfo,
}));
vi.mock("../player-one-auth-process.js", () => ({
  peekProcessPlayerOneAuthService: mocks.peekProcessPlayerOneAuthService,
  getProcessPlayerOneAuthService: vi.fn(),
  setProcessPlayerOneAuthServiceForTest: vi.fn(),
}));

import {
  buildInstanceOverview,
  createInstanceOverviewEmitter,
  INSTANCE_OVERVIEW_METHOD,
  instanceOverviewHandlers,
} from "./instance-overview.js";

const SLIM_HEALTH: SlimHealthSummary = {
  ok: true,
  ts: 1_700_000_100_000,
  defaultAgentId: "main",
  agents: [
    {
      agentId: "main",
      name: "Main",
      isDefault: true,
      heartbeat: { enabled: true, every: "30m", model: "anthropic/claude" },
      sessions: { count: 3 },
    },
    {
      agentId: "scout",
      name: "Scout",
      isDefault: false,
      heartbeat: { enabled: false, every: "0" },
      sessions: { count: 1 },
    },
  ],
};

function statusTotals(count = 4, model: string | null = "anthropic/claude-sonnet") {
  return { count, defaultModel: model };
}

function client(params: { role?: string; deviceId?: string; clientId?: string }): GatewayClient {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: params.clientId ?? "player-one-web",
        version: "1.0.0",
        platform: "linux",
        mode: params.role === "node" ? "node" : "ui",
      },
      role: params.role,
      device: params.deviceId
        ? { id: params.deviceId, publicKey: "k", signature: "s", signedAt: 1, nonce: "n" }
        : undefined,
    } as GatewayClient["connect"],
  };
}

function authServiceReturning(user: PlayerOneAuthUser | null): PlayerOneAuthService {
  return { getUserByDeviceId: () => user } as unknown as PlayerOneAuthService;
}

async function callMethod(gatewayClient: GatewayClient): Promise<Record<string, unknown>> {
  let payload: unknown;
  await instanceOverviewHandlers[INSTANCE_OVERVIEW_METHOD]({
    req: { id: "1", type: "request", method: INSTANCE_OVERVIEW_METHOD } as never,
    params: {},
    client: gatewayClient,
    isWebchatConnect: () => false,
    respond: (_ok, result) => {
      payload = result;
    },
    context: {} as never,
  });
  return payload as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetInstanceOverviewEventsForTest();
  process.env.PLAYER_ONE_VERSION = "9.9.9";
  mocks.loadConfig.mockReturnValue({} as never);
  mocks.getSlimHealthCache.mockReturnValue(SLIM_HEALTH);
  mocks.getStatusSessionTotals.mockResolvedValue(statusTotals());
  mocks.listAgentsForGateway.mockReturnValue({
    defaultId: "main",
    mainKey: "main",
    scope: "per-sender",
    agents: [
      { id: "main", name: "Main", identity: { avatar: "avatar.webp", avatarUrl: "/__avatars__/main?v=abc" } },
      { id: "scout", name: "Scout", identity: undefined },
    ],
  });
  mocks.readSiteSettings.mockResolvedValue({
    siteName: "Acme",
    siteDescription: "",
    // Branding's accent was retired on 2026-10-13 (private-repo/1p/plans/ui-shell/ B66), and
    // readSiteSettings no longer returns one. A stray one here proves the
    // overview does not read it either.
    accentColor: "#123456",
    siteLogoDataUrl: "data:image/png;base64,AA",
  });
  // An index an older build wrote still carries `hasTopbarLogo`, retired with
  // the topbar wordmark on 2026-10-13 (private-repo/1p/plans/ui-shell/ B69). The overview
  // never sent it and must not start: `site` stays the name and `hasLogo`.
  mocks.readBrandingIndex.mockResolvedValue({
    hasLogo: true,
    hasIconAssets: false,
    hasTopbarLogo: true,
  });
  mocks.peekProcessPlayerOneAuthService.mockReturnValue(undefined);
});

afterEach(() => {
  resetInstanceOverviewEventsForTest();
  delete process.env.PLAYER_ONE_VERSION;
});

describe("instance.overview payload", () => {
  it("returns server, site, agents, sessions and models in one call", async () => {
    const overview = await buildInstanceOverview(client({ role: "operator" }));

    expect(overview.server).toMatchObject({
      version: "9.9.9",
      commit: "abc1234",
      builtAt: "2026-09-06T00:00:00Z",
      bootedAtMs: 1_700_000_000_000,
    });
    expect(typeof overview.server.uptimeMs).toBe("number");
    expect(overview.site).toEqual({ name: "Acme", hasLogo: true });
    expect(overview.sessions).toEqual({ count: 4 });
    expect(overview.models).toEqual({ default: "anthropic/claude-sonnet" });
  });

  it("never builds the full status summary: it resolved a model per session row on every health refresh", async () => {
    await buildInstanceOverview(client({ role: "operator" }));
    await createInstanceOverviewEmitter({ broadcast: vi.fn(), nodeSendEvent: vi.fn() })();

    expect(mocks.getStatusSessionTotals).toHaveBeenCalledTimes(2);
    expect(mocks.getStatusSummary).not.toHaveBeenCalled();
  });

  it("sends no site accent colour: the field is omitted, which Sidekick reads as None (B66)", async () => {
    const overview = await buildInstanceOverview(client({ role: "operator" }));

    expect(overview.site).not.toHaveProperty("accentColor");
    expect(Object.keys(overview.site).toSorted()).toEqual(["hasLogo", "name"]);
  });

  it("sends no topbar logo flag, even from an older index that still says it had one (B69)", async () => {
    const overview = await buildInstanceOverview(client({ role: "operator" }));

    expect(overview.site).not.toHaveProperty("hasTopbarLogo");
    expect(overview.site).toEqual({ name: "Acme", hasLogo: true });
  });

  it("gives each agent the avatar URL agents.list gives, relative and versioned", async () => {
    const overview = await buildInstanceOverview(client({ role: "operator" }));

    expect(overview.agents).toEqual([
      {
        id: "main",
        name: "Main",
        isDefault: true,
        avatarUrl: "/__avatars__/main?v=abc",
        sessions: { count: 3 },
        heartbeat: { enabled: true, every: "30m", model: "anthropic/claude" },
      },
      {
        id: "scout",
        name: "Scout",
        isDefault: false,
        sessions: { count: 1 },
        heartbeat: { enabled: false, every: "0" },
      },
    ]);
    // Never absolute: the companion resolves it against its own instance URL.
    expect(overview.agents[0].avatarUrl?.startsWith("/")).toBe(true);
  });

  it("falls back to the config roster before the first health refresh primes the cache", async () => {
    mocks.getSlimHealthCache.mockReturnValue(null);

    const overview = await buildInstanceOverview(client({ role: "operator" }));

    expect(overview.agents.map((agent) => agent.id)).toEqual(["main", "scout"]);
    expect(overview.agents[0].isDefault).toBe(true);
    expect(overview.agents[0].sessions).toEqual({ count: 0 });
    expect(overview.agents[0].heartbeat).toBeUndefined();
  });

  it("treats a health cache with no agent roster as an empty roster", async () => {
    // The cache is primed but carries no `agents`: the roster is empty, and the
    // config fallback stays reserved for "no cache at all" so this method and
    // the hello frame cannot disagree about who the agents are.
    mocks.getSlimHealthCache.mockReturnValue({
      ok: true,
      ts: 1_700_000_100_000,
      defaultAgentId: "main",
    } as unknown as SlimHealthSummary);

    const overview = await buildInstanceOverview(client({ role: "operator" }));

    expect(overview.agents).toEqual([]);
    // The rest of the payload is unaffected: this is a missing roster, not a
    // broken read.
    expect(overview.sessions).toEqual({ count: 4 });
    expect(overview.site).toEqual({ name: "Acme", hasLogo: true });
  });

  it("treats a health cache whose agents are not an array as an empty roster", async () => {
    mocks.getSlimHealthCache.mockReturnValue({
      ok: true,
      ts: 1_700_000_100_000,
      defaultAgentId: "main",
      agents: null,
    } as unknown as SlimHealthSummary);

    const overview = await buildInstanceOverview(client({ role: "operator" }));

    expect(overview.agents).toEqual([]);
  });

  it("keeps the rows it can read when one cached agent is half-formed", async () => {
    mocks.getSlimHealthCache.mockReturnValue({
      ok: true,
      ts: 1_700_000_100_000,
      defaultAgentId: "main",
      // No sessions, no isDefault, and a row with no id at all.
      agents: [{ agentId: "main", name: "Main" }, {}],
    } as unknown as SlimHealthSummary);

    const overview = await buildInstanceOverview(client({ role: "operator" }));

    expect(overview.agents).toEqual([
      {
        id: "main",
        name: "Main",
        isDefault: false,
        avatarUrl: "/__avatars__/main?v=abc",
        sessions: { count: 0 },
      },
    ]);
  });

  it("still answers when the branding read fails", async () => {
    mocks.readSiteSettings.mockRejectedValue(new Error("no settings file"));

    const overview = await buildInstanceOverview(client({ role: "operator" }));

    expect(overview.site).toEqual({ name: "", hasLogo: false });
    expect(overview.agents).toHaveLength(2);
  });

  it("omits models when no default model is configured", async () => {
    mocks.getStatusSessionTotals.mockResolvedValue(statusTotals(4, null));

    const overview = await buildInstanceOverview(client({ role: "operator" }));

    expect(overview.models).toBeUndefined();
  });
});

describe("instance.overview roles", () => {
  it("lets an operator call it and names the signed-in user", async () => {
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(
      authServiceReturning({
        id: "user-1",
        username: "frank",
        role: "admin",
        createdAt: "2026-01-01T00:00:00Z",
        isSeedUser: true,
      }),
    );

    const payload = await callMethod(client({ role: "operator", deviceId: "device-a" }));

    expect(payload.user).toEqual({ id: "user-1", username: "frank" });
    expect(isRoleAuthorizedForMethod("operator", INSTANCE_OVERVIEW_METHOD)).toBe(true);
  });

  it("lets a node call it and never gives a node a user", async () => {
    // Even with a resolvable session behind the device, a node gets no user.
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(
      authServiceReturning({
        id: "user-1",
        username: "frank",
        role: "admin",
        createdAt: "2026-01-01T00:00:00Z",
        isSeedUser: true,
      }),
    );

    const payload = await callMethod(client({ role: "node", deviceId: "device-a" }));

    expect(payload.user).toBeUndefined();
    expect(payload.agents).toHaveLength(2);
    expect(isRoleAuthorizedForMethod("node", INSTANCE_OVERVIEW_METHOD)).toBe(true);
  });

  it("omits user for an operator with no signed-in session behind the device", async () => {
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(authServiceReturning(null));

    const payload = await callMethod(client({ role: "operator", deviceId: "device-a" }));

    expect(payload.user).toBeUndefined();
  });

  it("does not widen the node surface: agents.list and friends stay operator-only", () => {
    for (const method of ["agents.list", "agent.identity.get", "status", "health", "sessions.list", "config.get"]) {
      expect(isRoleAuthorizedForMethod("node", method)).toBe(false);
    }
    // And the closed node set is still node-only.
    expect(isRoleAuthorizedForMethod("operator", "node.pending.pull")).toBe(false);
  });
});

describe("instance.overview.changed delivery", () => {
  it("pushes to a node that called the method and not to one that did not", async () => {
    const broadcast = vi.fn();
    const nodeSendEvent = vi.fn();

    await callMethod(client({ role: "node", deviceId: "node-called" }));
    // The other companion is connected but has never asked.
    expect(listInstanceOverviewNodeWatchers()).toEqual(["node-called"]);

    await createInstanceOverviewEmitter({ broadcast, nodeSendEvent })();

    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast.mock.calls[0][0]).toBe("instance.overview.changed");
    expect(nodeSendEvent).toHaveBeenCalledTimes(1);
    expect(nodeSendEvent.mock.calls[0][0].nodeId).toBe("node-called");
    expect(nodeSendEvent.mock.calls.some((call) => call[0].nodeId === "node-silent")).toBe(false);
  });

  it("carries the same payload as the method, without the per-connection user", async () => {
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(
      authServiceReturning({
        id: "user-1",
        username: "frank",
        role: "admin",
        createdAt: "2026-01-01T00:00:00Z",
        isSeedUser: true,
      }),
    );
    const broadcast = vi.fn();
    const reply = await callMethod(client({ role: "operator", deviceId: "device-a" }));

    await createInstanceOverviewEmitter({ broadcast, nodeSendEvent: vi.fn() })();
    const event = broadcast.mock.calls[0][1] as Record<string, unknown>;

    expect(event.user).toBeUndefined();
    expect(reply.user).toEqual({ id: "user-1", username: "frank" });
    expect(event.agents).toEqual(reply.agents);
    expect(event.site).toEqual(reply.site);
    expect(event.sessions).toEqual(reply.sessions);
  });

  it("drops a node's watch when its connection ends", async () => {
    await callMethod(client({ role: "node", deviceId: "node-called" }));
    clearInstanceOverviewNodeWatcher("node-called");

    const nodeSendEvent = vi.fn();
    await createInstanceOverviewEmitter({ broadcast: vi.fn(), nodeSendEvent })();

    expect(nodeSendEvent).not.toHaveBeenCalled();
  });

  it("sends nothing when the material fields are unchanged", async () => {
    const broadcast = vi.fn();
    const emit = createInstanceOverviewEmitter({ broadcast, nodeSendEvent: vi.fn() });

    await emit();
    await emit();
    await emit();

    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it("sends again once an agent is renamed", async () => {
    const broadcast = vi.fn();
    const emit = createInstanceOverviewEmitter({ broadcast, nodeSendEvent: vi.fn() });

    await emit();
    mocks.getSlimHealthCache.mockReturnValue({
      ...SLIM_HEALTH,
      agents: [{ ...SLIM_HEALTH.agents[0], name: "Renamed" }, SLIM_HEALTH.agents[1]],
    });
    await emit();

    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it("skips the event and does not throw when the build fails", async () => {
    const broadcast = vi.fn();
    const nodeSendEvent = vi.fn();
    // Registered before the failure, so a watcher exists to be skipped.
    await callMethod(client({ role: "node", deviceId: "node-called" }));
    const emit = createInstanceOverviewEmitter({ broadcast, nodeSendEvent });
    mocks.getStatusSessionTotals.mockRejectedValue(new Error("status unavailable"));

    await expect(emit()).resolves.toBeUndefined();

    expect(broadcast).not.toHaveBeenCalled();
    expect(nodeSendEvent).not.toHaveBeenCalled();

    // A skip, not a stop: the next trigger sends once the cause clears.
    mocks.getStatusSessionTotals.mockResolvedValue(statusTotals());
    await emit();
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(nodeSendEvent).toHaveBeenCalledTimes(1);
  });

  it("does not treat a moving uptime as a change", async () => {
    const broadcast = vi.fn();
    const emit = createInstanceOverviewEmitter({ broadcast, nodeSendEvent: vi.fn() });
    const uptime = vi.spyOn(process, "uptime");

    uptime.mockReturnValue(10);
    await emit();
    uptime.mockReturnValue(3_600);
    await emit();

    expect(broadcast).toHaveBeenCalledTimes(1);
    uptime.mockRestore();
  });
});

describe("instance.overview.changed coalescing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // The timer helpers are the async ones throughout: the emitter is awaited
  // behind an in-flight guard, and the synchronous helpers never flush the
  // microtask that releases it, so a sync advance would measure the guard
  // rather than the coalescing window.
  it("emits once for a burst and once more at the end of the window", async () => {
    const emitter = vi.fn();
    setInstanceOverviewEmitter(emitter);

    // Leading edge: the first ask goes straight out.
    notifyInstanceOverviewChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(emitter).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 20; i++) {
      notifyInstanceOverviewChanged();
    }
    expect(emitter).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(INSTANCE_OVERVIEW_COALESCE_WINDOW_MS);
    expect(emitter).toHaveBeenCalledTimes(2);
  });

  it("never emits more than once per window under a sustained trigger", async () => {
    const emitter = vi.fn();
    setInstanceOverviewEmitter(emitter);

    for (let tick = 0; tick < 60; tick++) {
      notifyInstanceOverviewChanged();
      await vi.advanceTimersByTimeAsync(200);
    }

    // 12 seconds of triggers every 200 ms: at a 2 s window that is at most 7.
    expect(emitter.mock.calls.length).toBeLessThanOrEqual(7);
    expect(emitter.mock.calls.length).toBeGreaterThan(1);
  });

  it("does nothing when no emitter is installed", () => {
    setInstanceOverviewEmitter(null);
    expect(() => notifyInstanceOverviewChanged()).not.toThrow();
  });
});

describe("instance.overview.changed trigger safety", () => {
  // Real timers: the point is what the process sees after the microtask queue
  // drains, and an unhandled rejection is reported on a real turn of the loop.
  it("never leaves an unhandled rejection when the installed emitter fails", async () => {
    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      seen.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const emitter = vi.fn(async () => {
        throw new Error("emit boom");
      });
      setInstanceOverviewEmitter(emitter);

      expect(() => notifyInstanceOverviewChanged()).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));

      // The failing path really ran -- otherwise the empty list proves nothing.
      expect(emitter).toHaveBeenCalledTimes(1);
      expect(seen).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
