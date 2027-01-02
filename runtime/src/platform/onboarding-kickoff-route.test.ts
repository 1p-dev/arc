import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureOnboardingKickoffRouteReady, ONBOARDING_KICKOFF_ROUTE_WAIT_MS } from "./onboarding-kickoff-route.js";
import { ensureOnboardingKickoff, ONBOARDING_SESSION_KEY } from "./onboarding-kickoff.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ensureOnboardingKickoffRouteReady (T-1212)", () => {
  it("fast-paths without re-priming when a usable route is already resolved and nothing is in flight", async () => {
    const primeCatalog = vi.fn(async () => {});
    const invalidateRouteCache = vi.fn();
    const resolveRoute = vi.fn(() => ({
      primary: { provider: "cliproxy", model: "claude-haiku-5-5" },
      fallbacks: [],
      source: "platform" as const,
      reason: "implicit",
    }));

    const ready = await ensureOnboardingKickoffRouteReady({
      loadConfig: () => ({}),
      waitForPlanCheck: async () => true,
      waitForDiscovery: async () => true,
      invalidateRouteCache,
      primeCatalog,
      resolveRoute: resolveRoute as never,
    });

    expect(ready).toBe(true);
    expect(resolveRoute).toHaveBeenCalledTimes(1);
    expect(resolveRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          agentId: "main",
          sessionId: ONBOARDING_SESSION_KEY,
          need: "cheap",
          attended: true,
        }),
      }),
    );
    expect(primeCatalog).not.toHaveBeenCalled();
    expect(invalidateRouteCache).not.toHaveBeenCalled();
  });

  it("waits for an in-flight discovery pass, re-primes the router catalogue, and succeeds once a model resolves", async () => {
    let primed = false;
    let discoveryFinished = false;
    const order: string[] = [];

    const ready = await ensureOnboardingKickoffRouteReady({
      budgetMs: 2_000,
      loadConfig: () => ({}),
      waitForPlanCheck: async () => {
        order.push("wait-plan");
        return true;
      },
      waitForDiscovery: async () => {
        order.push("wait-discovery");
        await new Promise((resolve) => setTimeout(resolve, 15));
        discoveryFinished = true;
        return true;
      },
      invalidateRouteCache: () => {
        order.push("invalidate");
      },
      primeCatalog: async () => {
        order.push("prime");
        if (discoveryFinished) {
          primed = true;
        }
      },
      resolveRoute: (() => ({
        primary: primed ? { provider: "cliproxy", model: "claude-haiku-5-5" } : undefined,
        fallbacks: [],
        source: primed ? "platform" : "none",
        reason: primed ? "implicit" : "no connected provider has a model to lead with",
      })) as never,
    });

    expect(ready).toBe(true);
    expect(order).toEqual(["wait-plan", "wait-discovery", "invalidate", "prime"]);
  });

  it("waits for an in-flight Player One claim plan check before checking discovery and priming", async () => {
    let planLanded = false;
    let primed = false;
    const order: string[] = [];

    const ready = await ensureOnboardingKickoffRouteReady({
      budgetMs: 2_000,
      loadConfig: () => ({}),
      waitForPlanCheck: async () => {
        order.push("wait-plan");
        await new Promise((resolve) => setTimeout(resolve, 15));
        planLanded = true;
        return true;
      },
      waitForDiscovery: async () => {
        order.push("wait-discovery");
        return true;
      },
      invalidateRouteCache: () => {
        order.push("invalidate");
      },
      primeCatalog: async () => {
        order.push("prime");
        if (planLanded) {
          primed = true;
        }
      },
      resolveRoute: (() => ({
        primary: primed ? { provider: "player-one-trial", model: "player-one-ai" } : undefined,
        fallbacks: [],
        source: primed ? "platform" : "none",
        reason: primed ? "implicit" : "no provider is connected",
      })) as never,
    });

    expect(ready).toBe(true);
    expect(order).toEqual(["wait-plan", "wait-discovery", "invalidate", "prime"]);
  });

  it("never hangs: returns false once the bounded budget expires while discovery or prime is stuck", async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const waitForDiscovery = vi.fn(
      (timeoutMs: number) =>
        new Promise<boolean>((resolve) => {
          setTimeout(() => {
            nowMs += timeoutMs;
            resolve(false);
          }, timeoutMs);
        }),
    );
    const primeCatalog = vi.fn(async () => {});

    const pending = ensureOnboardingKickoffRouteReady({
      budgetMs: 500,
      now: () => nowMs,
      loadConfig: () => ({}),
      waitForPlanCheck: async () => true,
      waitForDiscovery,
      invalidateRouteCache: () => {},
      primeCatalog,
      resolveRoute: (() => ({
        primary: undefined,
        fallbacks: [],
        source: "none",
        reason: "no provider is connected",
      })) as never,
    });

    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBe(false);
    expect(waitForDiscovery).toHaveBeenCalledWith(500);
    expect(primeCatalog).not.toHaveBeenCalled();
  });

  it("caps default budget at 3000ms", () => {
    expect(ONBOARDING_KICKOFF_ROUTE_WAIT_MS).toBe(3_000);
  });
});

describe("ensureOnboardingKickoff route-readiness gating (T-1212)", () => {
  it("returns waiting_for_route without enqueueing while no usable route exists, then delivers once ready", async () => {
    let routeReady = false;
    const deliver = vi.fn(async () => ({
      deliveryId: "del-1",
      sessionKey: ONBOARDING_SESSION_KEY,
      idempotencyKey: "onboarding-kickoff:sess-1:initial",
      status: "queued" as const,
      deduplicated: false,
      enqueuedAt: 1,
    }));

    const sharedDeps = {
      ensureSession: async () => ({
        agentId: "main",
        sessionId: "sess-1",
        filePath: "/tmp/unused.jsonl",
        created: true,
      }),
      inspectTranscript: async () => ({
        action: "deliver" as const,
        attempt: 1,
        idempotencyKey: "onboarding-kickoff:sess-1:initial",
        reason: "initial" as const,
      }),
      deliveryStatus: async () => ({ status: "missing" as const }),
      ensureRouteReady: async () => routeReady,
      readLanguageHint: () => undefined,
      readTimeZoneHint: () => undefined,
      readCardFacts: () => undefined,
      deliver,
    };

    const held = await ensureOnboardingKickoff(sharedDeps);
    expect(held).toEqual({ ensured: false, reason: "waiting_for_route" });
    expect(deliver).not.toHaveBeenCalled();

    routeReady = true;
    const delivered = await ensureOnboardingKickoff(sharedDeps);
    expect(delivered).toEqual({ ensured: true, status: "queued" });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("logs route wait, ready/timeout outcomes with waitedMs, and kickoff defer/enqueue", async () => {
    const routeLines: string[] = [];
    let nowMs = 10_000;
    const ready = await ensureOnboardingKickoffRouteReady({
      budgetMs: 2_000,
      now: () => nowMs,
      loadConfig: () => ({}),
      waitForPlanCheck: async () => {
        nowMs += 40;
        return true;
      },
      waitForDiscovery: async () => {
        nowMs += 80;
        return true;
      },
      resolveRoute: (() => ({
        primary: { provider: "openai", model: "gpt-5.4" },
        fallbacks: [],
        source: "platform",
        reason: "implicit",
      })) as never,
      log: { info: (m) => routeLines.push(m) },
    });
    expect(ready).toBe(true);
    expect(routeLines).toEqual([
      "evt=onboarding_kickoff.route_wait budgetMs=2000",
      "evt=onboarding_kickoff.route_ready via=ready waitedMs=120",
    ]);

    const timeoutLines: string[] = [];
    let timeoutNow = 5_000;
    const timedOut = await ensureOnboardingKickoffRouteReady({
      budgetMs: 300,
      now: () => timeoutNow,
      loadConfig: () => ({}),
      waitForPlanCheck: async () => {
        timeoutNow += 300;
        return false;
      },
      waitForDiscovery: async () => false,
      resolveRoute: (() => ({
        primary: undefined,
        fallbacks: [],
        source: "none",
        reason: "no provider is connected",
      })) as never,
      log: { info: (m) => timeoutLines.push(m) },
    });
    expect(timedOut).toBe(false);
    expect(timeoutLines).toEqual([
      "evt=onboarding_kickoff.route_wait budgetMs=300",
      "evt=onboarding_kickoff.waiting_for_route reason=timeout waitedMs=300 budgetMs=300",
    ]);

    const kickoffLines: string[] = [];
    let canDeliver = false;
    const kickoffDeps = {
      ensureSession: async () => ({
        agentId: "main",
        sessionId: "sess-log",
        filePath: "/tmp/unused.jsonl",
        created: true,
      }),
      inspectTranscript: async () => ({
        action: "deliver" as const,
        attempt: 1,
        idempotencyKey: "onboarding-kickoff:sess-log:initial",
        reason: "initial" as const,
      }),
      deliveryStatus: async () => ({ status: "missing" as const }),
      ensureRouteReady: async () => canDeliver,
      readLanguageHint: () => undefined,
      readTimeZoneHint: () => undefined,
      readCardFacts: () => undefined,
      deliver: async () => ({
        deliveryId: "del-log",
        sessionKey: ONBOARDING_SESSION_KEY,
        idempotencyKey: "onboarding-kickoff:sess-log:initial",
        status: "queued" as const,
        deduplicated: false,
        enqueuedAt: 1,
      }),
      log: { info: (m: string) => kickoffLines.push(m) },
    };

    await ensureOnboardingKickoff(kickoffDeps);
    canDeliver = true;
    await ensureOnboardingKickoff(kickoffDeps);
    expect(kickoffLines).toEqual([
      "evt=onboarding_kickoff.deferred reason=waiting_for_route attempt=1",
      "evt=onboarding_kickoff.enqueued status=queued attempt=1 deliveryId=del-log",
    ]);
  });
});
