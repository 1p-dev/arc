import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPlatformLinkSnapshot,
  jitterPlatformLinkInterval,
  normalizeUpgradeStatus,
  PLATFORM_LINK_BOOT_DELAY_MS,
  PLATFORM_LINK_FRESH_MS,
  PLATFORM_LINK_INTERVAL_MS,
  PLATFORM_UPGRADE_CHANGED_EVENT,
  refreshPlatformLink,
  requestPlatformUpgrade,
  resetPlatformLinkForTests,
  startPlatformLink,
} from "./platform-link.js";
import { PlayerOneAdminClient } from "./player-one-admin/client.js";

/**
 * The poller over a fake control plane. Every call goes through the real
 * `PlayerOneAdminClient` and a recording fetch, so the test sees the method,
 * the path and the body the control plane would.
 */

type Answer = { status: number; body: unknown } | { throws: Error };

type FetchCall = { method: string; path: string; body: unknown };

function fakeControlPlane(initial: Answer) {
  const calls: FetchCall[] = [];
  const answers = new Map<string, Answer>();
  answers.set("GET /api/sidecar/upgrade", initial);
  let gate: Promise<void> | null = null;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    // A Request would stringify as "[object Object]"; the client only ever passes a URL string.
    const path = (typeof input === "string" ? input : input instanceof URL ? input.href : input.url).replace(
      "https://admin.example",
      "",
    );
    calls.push({ method, path, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (gate) {
      await gate;
    }
    const answer = answers.get(`${method} ${path}`) ?? { status: 404, body: "" };
    if ("throws" in answer) {
      throw answer.throws;
    }
    return {
      ok: answer.status >= 200 && answer.status < 300,
      status: answer.status,
      text: async () => (typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body)),
    } as Response;
  }) as typeof fetch;
  const client = new PlayerOneAdminClient({ baseUrl: "https://admin.example", instanceToken: "it_secret" }, fetchImpl); // secret-scan-ok: test fixture
  return {
    calls,
    client,
    answerStatus(answer: Answer) {
      answers.set("GET /api/sidecar/upgrade", answer);
    },
    answerUpgrade(answer: Answer) {
      answers.set("POST /api/sidecar/upgrade", answer);
    },
    /** Hold every answer until the returned release runs: a tick kept in flight. */
    hold(): () => void {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        gate = null;
        release();
      };
    },
  };
}

const AVAILABLE = {
  upgradeAvailable: true,
  current: { gateway: "0.3.300", ui: "0.3.300" },
  target: { name: "0.3.301", gateway: "0.3.301", ui: "0.3.301" },
  deadline: null,
  state: null,
  operationId: null,
};

const CURRENT = {
  upgradeAvailable: false,
  current: { gateway: "0.3.301", ui: "0.3.301" },
  target: null,
  deadline: null,
  state: null,
  operationId: null,
};

function fakeLogger() {
  return { info: vi.fn(), warn: vi.fn() };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetPlatformLinkForTests();
  // A self-hosted process: nothing in the environment names a control plane,
  // so only an injected client can make the link configured.
  for (const name of [
    "PLAYER_ONE_ADMIN_API_URL",
    "PLAYER_ONE_ADMIN_INSTANCE_TOKEN",
    "Sidecar__AdminApiUrl",
    "Sidecar__InstanceToken",
  ]) {
    vi.stubEnv(name, "");
  }
});

afterEach(() => {
  resetPlatformLinkForTests();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("startPlatformLink", () => {
  it("is silent and does nothing on a self-hosted install", () => {
    const logger = fakeLogger();
    const broadcast = vi.fn();
    expect(startPlatformLink({ broadcast, logger, env: {} })).toBeNull();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(getPlatformLinkSnapshot()).toEqual({
      configured: false,
      status: null,
      lastPolledAtMs: null,
      lastError: null,
    });
  });

  it("polls thirty seconds after boot, then every five minutes, broadcasting only when the status changes", async () => {
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    const broadcast = vi.fn();
    const logger = fakeLogger();
    const stop = startPlatformLink({ broadcast, logger, client: plane.client, random: () => 0.5 });
    expect(stop).toBeTypeOf("function");

    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_BOOT_DELAY_MS - 1);
    expect(plane.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(plane.calls).toEqual([{ method: "GET", path: "/api/sidecar/upgrade", body: undefined }]);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith(PLATFORM_UPGRADE_CHANGED_EVENT, { status: AVAILABLE }, { dropIfSlow: true });
    expect(getPlatformLinkSnapshot()).toMatchObject({ configured: true, status: AVAILABLE, lastError: null });

    // The same answer again: no second event.
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS);
    expect(plane.calls).toHaveLength(2);
    expect(broadcast).toHaveBeenCalledTimes(1);

    // A different answer: one more event.
    plane.answerStatus({ status: 200, body: CURRENT });
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS);
    expect(plane.calls).toHaveLength(3);
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenLastCalledWith(
      PLATFORM_UPGRADE_CHANGED_EVENT,
      { status: CURRENT },
      { dropIfSlow: true },
    );

    stop?.();
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS * 2);
    expect(plane.calls).toHaveLength(3);
  });

  it("keeps the last value through an outage and logs once for it, once for the recovery", async () => {
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    const broadcast = vi.fn();
    const logger = fakeLogger();
    startPlatformLink({ broadcast, logger, client: plane.client, random: () => 0.5 });
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_BOOT_DELAY_MS);
    const polledAt = getPlatformLinkSnapshot().lastPolledAtMs;
    expect(polledAt).not.toBeNull();

    plane.answerStatus({ throws: new Error("fetch failed") });
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS);
    expect(plane.calls).toHaveLength(3);
    expect(getPlatformLinkSnapshot()).toEqual({
      configured: true,
      status: AVAILABLE,
      lastPolledAtMs: polledAt,
      lastError: "fetch failed",
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain("fetch failed");
    // The value did not move, so nothing was broadcast for the failures.
    expect(broadcast).toHaveBeenCalledTimes(1);

    plane.answerStatus({ status: 200, body: AVAILABLE });
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS);
    expect(getPlatformLinkSnapshot().lastError).toBeNull();
    expect(logger.info.mock.calls.map(([line]) => line)).toContain("platform link restored");
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it("starts once: a second start returns a stop for the running poller rather than a second timer", async () => {
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    const logger = fakeLogger();
    const first = startPlatformLink({ broadcast: vi.fn(), logger, client: plane.client, random: () => 0.5 });
    const second = startPlatformLink({ broadcast: vi.fn(), logger, client: plane.client, random: () => 0.5 });
    expect(second).toBeTypeOf("function");
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_BOOT_DELAY_MS + PLATFORM_LINK_INTERVAL_MS);
    expect(plane.calls).toHaveLength(2);
    second?.();
    first?.();
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS);
    expect(plane.calls).toHaveLength(2);
  });

  it("starts once even while a tick is in flight: the timer is null then, and that must not read as stopped", async () => {
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    const logger = fakeLogger();
    startPlatformLink({ broadcast: vi.fn(), logger, client: plane.client, random: () => 0.5 });
    const release = plane.hold();
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_BOOT_DELAY_MS);
    expect(plane.calls).toHaveLength(1);
    // The tick is in flight: no timer is armed, which is exactly the window a
    // guard on the timer handle mistook for "not running".
    expect(vi.getTimerCount()).toBe(0);

    const second = startPlatformLink({ broadcast: vi.fn(), logger, client: plane.client, random: () => 0.5 });
    expect(second).toBeTypeOf("function");
    expect(vi.getTimerCount()).toBe(0);
    expect(logger.info).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(1);
    // One chain: one call per interval, not two.
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS);
    expect(plane.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS);
    expect(plane.calls).toHaveLength(3);

    // The second start's stop halts the running poller.
    second?.();
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS * 2);
    expect(plane.calls).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets a chain stopped mid-tick die out, so a later start runs alone and the stale stop is a no-op", async () => {
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    const logger = fakeLogger();
    const stopFirst = startPlatformLink({ broadcast: vi.fn(), logger, client: plane.client, random: () => 0.5 });
    const release = plane.hold();
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_BOOT_DELAY_MS);
    expect(plane.calls).toHaveLength(1);

    // Stop while the first tick is in flight, then start again before it settles.
    stopFirst?.();
    const stopSecond = startPlatformLink({ broadcast: vi.fn(), logger, client: plane.client, random: () => 0.5 });
    expect(stopSecond).toBeTypeOf("function");
    expect(vi.getTimerCount()).toBe(1);

    // The first chain's tick settles: it must not re-arm beside the new chain.
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_BOOT_DELAY_MS);
    expect(plane.calls).toHaveLength(2);

    // The first start's stop, called late, does not touch the second poller.
    stopFirst?.();
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS);
    expect(plane.calls).toHaveLength(3);

    stopSecond?.();
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS * 2);
    expect(plane.calls).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not keep the process alive: every timer it sets is unref'd", async () => {
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    const unref = vi.fn();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void) => {
      return {
        unref,
        ref: vi.fn(),
        hasRef: () => false,
        refresh: vi.fn(),
        [Symbol.toPrimitive]: () => 1,
        handler,
      } as never;
    }) as never);
    try {
      startPlatformLink({ broadcast: vi.fn(), logger: fakeLogger(), client: plane.client });
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(unref).toHaveBeenCalledTimes(1);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});

describe("the poll's hostile inputs", () => {
  it("treats a body that is not a status object as a failed poll and keeps the last value", async () => {
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    const broadcast = vi.fn();
    startPlatformLink({ broadcast, logger: fakeLogger(), client: plane.client, random: () => 0.5 });
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_BOOT_DELAY_MS);

    for (const body of [[], "a string", null, 42]) {
      plane.answerStatus({ status: 200, body });
      await vi.advanceTimersByTimeAsync(PLATFORM_LINK_INTERVAL_MS);
      expect(getPlatformLinkSnapshot().status, JSON.stringify(body)).toEqual(AVAILABLE);
      expect(getPlatformLinkSnapshot().lastError, JSON.stringify(body)).not.toBeNull();
    }
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it("bounds the error it keeps and never lets the credential into it", async () => {
    const plane = fakeControlPlane({ status: 502, body: `<html>\n${"x".repeat(5_000)}\n</html>` });
    startPlatformLink({ broadcast: vi.fn(), logger: fakeLogger(), client: plane.client });
    await vi.advanceTimersByTimeAsync(PLATFORM_LINK_BOOT_DELAY_MS);
    const { lastError } = getPlatformLinkSnapshot();
    expect(lastError).not.toBeNull();
    expect(lastError!.length).toBeLessThanOrEqual(203);
    expect(lastError).not.toContain("\n");
    expect(lastError).not.toContain("it_secret");
  });

  it("coerces a partial status to the contract's shape", () => {
    expect(normalizeUpgradeStatus({})).toEqual({
      upgradeAvailable: false,
      current: { gateway: "", ui: "" },
      target: null,
      deadline: null,
      state: null,
      operationId: null,
    });
    expect(normalizeUpgradeStatus({ upgradeAvailable: "yes", target: { gateway: "1" }, deadline: 5 })).toMatchObject({
      upgradeAvailable: false,
      target: null,
      deadline: null,
    });
    expect(normalizeUpgradeStatus({ target: { name: "0.3.301" } }).target).toEqual({
      name: "0.3.301",
      gateway: "",
      ui: "",
    });
    expect(() => normalizeUpgradeStatus([])).toThrow();
    expect(() => normalizeUpgradeStatus(null)).toThrow();
  });
});

describe("refreshPlatformLink", () => {
  it("answers unconfigured without a call when there is no control plane", async () => {
    expect(await refreshPlatformLink()).toEqual({
      configured: false,
      status: null,
      lastPolledAtMs: null,
      lastError: null,
    });
  });

  it("polls when the last attempt is older than the window and shares an in-flight poll", async () => {
    let now = 1_000_000;
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    startPlatformLink({ broadcast: vi.fn(), logger: fakeLogger(), client: plane.client, now: () => now });

    const [first, second] = await Promise.all([
      refreshPlatformLink({ maxAgeMs: PLATFORM_LINK_FRESH_MS }),
      refreshPlatformLink({ maxAgeMs: PLATFORM_LINK_FRESH_MS }),
    ]);
    expect(plane.calls).toHaveLength(1);
    expect(first.status).toEqual(AVAILABLE);
    expect(second).toEqual(first);

    // Fresh: no call.
    now += PLATFORM_LINK_FRESH_MS - 1;
    await refreshPlatformLink({ maxAgeMs: PLATFORM_LINK_FRESH_MS });
    expect(plane.calls).toHaveLength(1);

    // Stale: one call.
    now += 1;
    await refreshPlatformLink({ maxAgeMs: PLATFORM_LINK_FRESH_MS });
    expect(plane.calls).toHaveLength(2);

    // The window is measured from the last ATTEMPT, so an outage does not turn
    // every status read into a retry.
    plane.answerStatus({ throws: new Error("down") });
    now += PLATFORM_LINK_FRESH_MS;
    await refreshPlatformLink({ maxAgeMs: PLATFORM_LINK_FRESH_MS });
    expect(plane.calls).toHaveLength(3);
    await refreshPlatformLink({ maxAgeMs: PLATFORM_LINK_FRESH_MS });
    expect(plane.calls).toHaveLength(3);
    expect(getPlatformLinkSnapshot()).toMatchObject({ status: AVAILABLE, lastError: "down" });
  });
});

describe("requestPlatformUpgrade", () => {
  it("refuses without a control plane", async () => {
    expect(await requestPlatformUpgrade({ userId: "u1" })).toEqual({
      ok: false,
      reason: "not_configured",
      message: expect.stringContaining("not linked"),
    });
  });

  it("sends the acting user and answers the queued operation, then refreshes the status", async () => {
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    plane.answerUpgrade({ status: 202, body: { operationId: "op-1" } });
    startPlatformLink({ broadcast: vi.fn(), logger: fakeLogger(), client: plane.client });

    const result = await requestPlatformUpgrade({ userId: "user-1", userEmail: "person@example.test" }); // pii-ok: synthetic fixture
    expect(result).toEqual({ ok: true, operationId: "op-1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(plane.calls).toEqual([
      { method: "POST", path: "/api/sidecar/upgrade", body: { userId: "user-1", userEmail: "person@example.test" } }, // pii-ok: synthetic fixture
      { method: "GET", path: "/api/sidecar/upgrade", body: undefined },
    ]);
  });

  it("omits an absent or blank user rather than sending empty strings", async () => {
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    plane.answerUpgrade({ status: 202, body: { operationId: "op-2" } });
    startPlatformLink({ broadcast: vi.fn(), logger: fakeLogger(), client: plane.client });
    await requestPlatformUpgrade({ userId: "", userEmail: undefined });
    expect(plane.calls[0]).toEqual({ method: "POST", path: "/api/sidecar/upgrade", body: {} });
  });

  it("maps the control plane's refusals to busy, refused and failed with its sentence", async () => {
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    startPlatformLink({ broadcast: vi.fn(), logger: fakeLogger(), client: plane.client });

    plane.answerUpgrade({ status: 409, body: { message: "Instance already has an active operation", operation: {} } });
    expect(await requestPlatformUpgrade({})).toEqual({
      ok: false,
      reason: "busy",
      message: "Instance already has an active operation",
      status: 409,
    });

    plane.answerUpgrade({ status: 400, body: { message: "Nothing is published to this channel" } });
    expect(await requestPlatformUpgrade({})).toEqual({
      ok: false,
      reason: "refused",
      message: "Nothing is published to this channel",
      status: 400,
    });

    plane.answerUpgrade({ status: 503, body: "<html>gateway timeout</html>" });
    expect(await requestPlatformUpgrade({})).toEqual({
      ok: false,
      reason: "failed",
      message: "the control plane answered HTTP 503",
      status: 503,
    });

    plane.answerUpgrade({ throws: new Error("fetch failed") });
    expect(await requestPlatformUpgrade({})).toEqual({ ok: false, reason: "failed", message: "fetch failed" });

    plane.answerUpgrade({ status: 202, body: { accepted: true } });
    expect(await requestPlatformUpgrade({})).toMatchObject({ ok: false, reason: "failed" });
  });

  it("bounds a refusal sentence and never echoes the credential", async () => {
    const plane = fakeControlPlane({ status: 200, body: AVAILABLE });
    startPlatformLink({ broadcast: vi.fn(), logger: fakeLogger(), client: plane.client });
    plane.answerUpgrade({ status: 400, body: { message: `${"long ".repeat(100)}it_secret` } });
    const result = await requestPlatformUpgrade({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message.length).toBeLessThanOrEqual(203);
      expect(result.message).not.toContain("it_secret");
    }
  });
});

describe("jitterPlatformLinkInterval", () => {
  it("spreads the interval by a fifth either way and never below the freshness window", () => {
    expect(jitterPlatformLinkInterval(PLATFORM_LINK_INTERVAL_MS, () => 0)).toBe(PLATFORM_LINK_INTERVAL_MS * 0.8);
    expect(jitterPlatformLinkInterval(PLATFORM_LINK_INTERVAL_MS, () => 1)).toBe(PLATFORM_LINK_INTERVAL_MS * 1.2);
    expect(jitterPlatformLinkInterval(PLATFORM_LINK_INTERVAL_MS, () => 0.5)).toBe(PLATFORM_LINK_INTERVAL_MS);
    expect(jitterPlatformLinkInterval(1, () => 0)).toBe(PLATFORM_LINK_FRESH_MS);
  });
});
