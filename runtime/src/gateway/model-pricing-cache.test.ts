import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { modelKey } from "../agents/model-selection.js";
import type { PlayerOneConfig } from "../config/config.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "./maintenance-scheduler.js";
import {
  __resetGatewayModelPricingCacheForTest,
  collectConfiguredModelPricingRefs,
  getCachedGatewayModelPricing,
  MODEL_PRICING_REFRESH_JOB,
  refreshGatewayModelPricingCache,
  startGatewayModelPricingRefresh,
} from "./model-pricing-cache.js";

describe("model-pricing-cache", () => {
  beforeEach(() => {
    __resetGatewayModelPricingCacheForTest();
  });

  afterEach(() => {
    __resetGatewayModelPricingCacheForTest();
  });

  it("collects configured model refs while ignoring the deprecated compaction model", () => {
    // A Google row's other id (found by role) is collected under the row's own id.
    const spelled = realCatalogue.where(
      "a google row with an other id",
      (row) => row.provider === "google" && (row.otherIds?.length ?? 0) > 0,
    );
    const config = {
      agents: {
        defaults: {
          model: { primary: "gpt", fallbacks: ["anthropic/claude-sonnet-4-6"] },
          imageModel: { primary: `google/${spelled.row.otherIds?.[0] ?? ""}` },
          compaction: { model: "legacy-provider/legacy-compactor" },
          heartbeat: { model: "xai/grok-4" },
          models: {
            "openai/gpt-5.4": { alias: "gpt" },
          },
        },
        list: [
          {
            id: "router",
            model: { primary: "openrouter/anthropic/claude-opus-4-6" },
            subagents: { model: { primary: "openrouter/auto" } },
            heartbeat: { model: "anthropic/claude-opus-4-6" },
          },
        ],
      },
      channels: {
        modelByChannel: {
          slack: {
            C123: "gpt",
          },
        },
      },
      hooks: {
        gmail: { model: "anthropic/claude-opus-4-6" },
        mappings: [{ model: "zai/glm-5" }],
      },
      tools: {
        subagents: { model: { primary: "anthropic/claude-haiku-4-5" } },
        media: {
          models: [{ provider: "google", model: "gemini-2.5-pro" }],
          image: {
            models: [{ provider: "xai", model: "grok-4" }],
          },
        },
      },
      messages: {
        tts: {
          summaryModel: "openai/gpt-5.4",
        },
      },
    } as unknown as PlayerOneConfig;

    const refs = collectConfiguredModelPricingRefs(config).map((ref) => modelKey(ref.provider, ref.model));

    expect(refs).toEqual(
      expect.arrayContaining([
        "openai/gpt-5.4",
        "anthropic/claude-sonnet-4-6",
        spelled.ref,
        "anthropic/claude-opus-4-6",
        "xai/grok-4",
        "openrouter/anthropic/claude-opus-4-6",
        "openrouter/auto",
        "zai/glm-5",
        "anthropic/claude-haiku-4-5",
        "google/gemini-2.5-pro",
      ]),
    );
    expect(new Set(refs).size).toBe(refs.length);
    expect(refs).not.toContain("legacy-provider/legacy-compactor");
  });

  it("loads openrouter pricing and maps provider aliases, wrappers, and anthropic dotted ids", async () => {
    const config = {
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-4-6" },
        },
        list: [
          {
            id: "router",
            model: { primary: "openrouter/anthropic/claude-sonnet-4-6" },
          },
        ],
      },
      hooks: {
        mappings: [{ model: "xai/grok-4.20-experimental-beta-0304-reasoning" }],
      },
      tools: {
        subagents: { model: { primary: "zai/glm-5" } },
      },
    } as unknown as PlayerOneConfig;

    const fetchImpl = withFetchPreconnect(
      async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: "anthropic/claude-opus-4.6",
                pricing: {
                  prompt: "0.000005",
                  completion: "0.000025",
                  input_cache_read: "0.0000005",
                  input_cache_write: "0.00000625",
                },
              },
              {
                id: "anthropic/claude-sonnet-4.6",
                pricing: {
                  prompt: "0.000003",
                  completion: "0.000015",
                  input_cache_read: "0.0000003",
                },
              },
              {
                id: "x-ai/grok-4.20-experimental-beta-0304-reasoning",
                pricing: {
                  prompt: "0.000002",
                  completion: "0.00001",
                },
              },
              {
                id: "z-ai/glm-5",
                pricing: {
                  prompt: "0.000001",
                  completion: "0.000004",
                },
              },
            ],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );

    await refreshGatewayModelPricingCache({ config, fetchImpl });

    expect(getCachedGatewayModelPricing({ provider: "anthropic", model: "claude-opus-4-6" })).toEqual({
      input: 5,
      output: 25,
      cacheRead: 0.5,
      cacheWrite: 6.25,
    });
    expect(
      getCachedGatewayModelPricing({
        provider: "openrouter",
        model: "anthropic/claude-sonnet-4-6",
      }),
    ).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 0,
    });
    expect(
      getCachedGatewayModelPricing({
        provider: "xai",
        model: "grok-4.20-experimental-beta-0304-reasoning",
      }),
    ).toEqual({
      input: 2,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(getCachedGatewayModelPricing({ provider: "zai", model: "glm-5" })).toEqual({
      input: 1,
      output: 4,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it("does not recurse forever for native openrouter auto refs", async () => {
    const config = {
      agents: {
        defaults: {
          model: { primary: "openrouter/auto" },
        },
      },
    } as unknown as PlayerOneConfig;

    const fetchImpl = withFetchPreconnect(
      async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: "openrouter/auto",
                pricing: {
                  prompt: "0.000001",
                  completion: "0.000002",
                },
              },
            ],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );

    await expect(refreshGatewayModelPricingCache({ config, fetchImpl })).resolves.toBeUndefined();
    expect(getCachedGatewayModelPricing({ provider: "openrouter", model: "openrouter/auto" })).toEqual({
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });
});

// The daily refresh is a job on the gateway's maintenance scheduler (#13).
describe("the pricing refresh on the maintenance scheduler", () => {
  const DAY = 24 * 60 * 60_000;
  const config = {
    agents: { defaults: { model: { primary: "anthropic/claude-opus-4-6" } } },
  } as unknown as PlayerOneConfig;
  let gateway: MaintenanceScheduler;

  beforeEach(() => {
    vi.useFakeTimers();
    __resetGatewayModelPricingCacheForTest();
    __resetMaintenanceRegistrationsForTest();
    gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
  });

  afterEach(() => {
    void gateway.stop({ timeoutMs: 0 });
    __resetGatewayModelPricingCacheForTest();
    __resetMaintenanceRegistrationsForTest();
    __resetPeriodicTasksForTest();
    vi.useRealTimers();
  });

  /** Answers with Opus's price, or with a 503 while `down` says so; counts each request. */
  function catalogueSite(): { requests: () => number; down: (value: boolean) => void; fetch: typeof fetch } {
    let requests = 0;
    let down = false;
    return {
      requests: () => requests,
      down: (value) => {
        down = value;
      },
      fetch: withFetchPreconnect(async () => {
        requests += 1;
        if (down) {
          return new Response("unavailable", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            data: [{ id: "anthropic/claude-opus-4.6", pricing: { prompt: "0.000005", completion: "0.000025" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    };
  }

  it("fetches at the scheduler's start and then once a day, until its stop takes it off", async () => {
    const site = catalogueSite();
    const intervals = vi.spyOn(globalThis, "setInterval");
    const stop = startGatewayModelPricingRefresh({ config, fetchImpl: site.fetch });
    try {
      expect(gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
        [MODEL_PRICING_REFRESH_JOB, DAY],
      ]);
      expect(gateway.tasks.listTasks().tasks[0]).toMatchObject({ label: "Model pricing refresh", pausable: true });
      expect(intervals).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(10);
      expect(site.requests()).toBe(1);
      expect(getCachedGatewayModelPricing({ provider: "anthropic", model: "claude-opus-4-6" })).toMatchObject({
        input: 5,
        output: 25,
      });
      await vi.advanceTimersByTimeAsync(DAY - 1_000);
      expect(site.requests()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(site.requests()).toBe(2);

      stop();
      expect(gateway.snapshot().jobs).toEqual([]);
      await vi.advanceTimersByTimeAsync(3 * DAY);
      expect(site.requests()).toBe(2);
    } finally {
      intervals.mockRestore();
      stop();
    }
  });

  it("keeps the prices it had through a failed fetch, and tries again the next day", async () => {
    const site = catalogueSite();
    const stop = startGatewayModelPricingRefresh({ config, fetchImpl: site.fetch });
    try {
      await vi.advanceTimersByTimeAsync(10);
      site.down(true);
      await vi.advanceTimersByTimeAsync(DAY);
      expect(site.requests()).toBe(2);
      expect(gateway.snapshot().jobs[0]).toMatchObject({ lastOutcome: "failed" });
      expect(getCachedGatewayModelPricing({ provider: "anthropic", model: "claude-opus-4-6" })).toMatchObject({
        input: 5,
      });

      site.down(false);
      await vi.advanceTimersByTimeAsync(DAY);
      expect(site.requests()).toBe(3);
      expect(gateway.snapshot().jobs[0]).toMatchObject({ lastOutcome: "ok" });
    } finally {
      stop();
    }
  });

  it("replaces the job of an earlier start rather than refusing the name", () => {
    const site = catalogueSite();
    const left = startGatewayModelPricingRefresh({ config, fetchImpl: site.fetch });
    const next = startGatewayModelPricingRefresh({ config, fetchImpl: site.fetch });
    try {
      expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual([MODEL_PRICING_REFRESH_JOB]);
      left();
      expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual([MODEL_PRICING_REFRESH_JOB]);
    } finally {
      next();
    }
  });
});
