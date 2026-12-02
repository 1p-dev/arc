import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing as seamTesting } from "../../canon/provider-result.js";
import { FailoverError } from "../failover-error.js";
import { accountProbeDeps, probeProviderAccount } from "./account-probe.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "./store.js";

vi.mock("../agent-paths.js", () => ({
  resolvePlayerOneCodingAgentDir: () => path.join("/tmp", "probe-test-agent"),
}));

vi.mock("../../plugins/providers.runtime.js", () => ({
  resolvePluginProviders: () => [],
}));

const routerRoute = vi.hoisted(() => vi.fn((_params: unknown): unknown => undefined));
vi.mock("./router-account-route.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./router-account-route.js")>()),
  resolveRouterAccountRouteForAgent: (params: unknown) => routerRoute(params),
}));

const originalDeps = { ...accountProbeDeps };

const completeSimple = vi.fn();
const getApiKeyForModel = vi.fn();
const prepareProviderRuntimeAuth = vi.fn();
const resolveModelWithRegistry = vi.fn();

const MODEL = { provider: "zai", id: "glm-5.2", api: "openai-completions" };

function stubLogger() {
  const record = () => () => {};
  return {
    subsystem: "canon-classify",
    isEnabled: () => true,
    trace: record(),
    debug: record(),
    info: record(),
    warn: record(),
    error: record(),
    fatal: record(),
    raw: () => {},
    child: () => stubLogger(),
  } as never;
}

beforeEach(() => {
  completeSimple.mockReset().mockResolvedValue({ stopReason: "stop", content: [] });
  getApiKeyForModel
    .mockReset()
    .mockResolvedValue({ apiKey: "resolved-key", profileId: "zai:default", mode: "api-key", source: "test" });
  prepareProviderRuntimeAuth.mockReset().mockResolvedValue(undefined);
  resolveModelWithRegistry.mockReset().mockReturnValue(MODEL);
  Object.assign(accountProbeDeps, {
    discoverAuthStorage: vi.fn(() => ({}) as never),
    discoverModels: vi.fn(async () => ({}) as never),
    resolveModelWithRegistry,
    getApiKeyForModel,
    prepareProviderRuntimeAuth,
    completeSimple,
  });
  seamTesting.setDepsForTest({ logger: stubLogger() });
});

afterEach(() => {
  Object.assign(accountProbeDeps, originalDeps);
  seamTesting.setDepsForTest(null);
  seamTesting.clearRegistryForTest();
});

function probe(overrides: Partial<Parameters<typeof probeProviderAccount>[0]> = {}) {
  return probeProviderAccount({
    config: {},
    provider: "zai",
    model: "glm-5.2",
    profileId: "zai:default",
    timeoutMs: 5_000,
    maxTokens: 8,
    ...overrides,
  });
}

describe("probeProviderAccount (slim, #500)", () => {
  it("makes ONE pinned completion: exact profile, no system prompt, no retries, floored tokens", async () => {
    const result = await probe();
    expect(result.status).toBe("ok");
    expect(getApiKeyForModel).toHaveBeenCalledWith(expect.objectContaining({ profileId: "zai:default" }));
    expect(completeSimple).toHaveBeenCalledTimes(1);
    const [model, context, options] = completeSimple.mock.calls[0];
    expect(model).toBe(MODEL);
    expect(context.systemPrompt).toBeUndefined();
    expect(context.messages).toHaveLength(1);
    expect(options).toMatchObject({ apiKey: "resolved-key", maxTokens: 16, maxRetries: 0 });
  });

  it("returns the canonical seam verdict as structured data on failure", async () => {
    completeSimple.mockRejectedValue(
      new FailoverError("429 Insufficient balance. Please recharge.", {
        reason: "billing",
        provider: "zai",
        model: "glm-5.2",
      }),
    );
    const result = await probe();
    expect(result).toMatchObject({
      status: "billing",
      reason: "billing",
      error: expect.stringContaining("Insufficient balance"),
    });
  });

  it("fails closed when the completion resolves with an error stop", async () => {
    completeSimple.mockResolvedValue({ stopReason: "error", errorMessage: "boom", content: [] });
    const result = await probe();
    expect(result.status).not.toBe("ok");
    expect(result.error).toContain("boom");
  });

  it("reports an unknown model as model_not_found without touching the wire", async () => {
    resolveModelWithRegistry.mockReturnValue(undefined);
    const result = await probe();
    expect(result.reason).toBe("model_not_found");
    expect(completeSimple).not.toHaveBeenCalled();
  });

  it("prepares the model for simple completion, so lazy transports are registered", async () => {
    // Found live on mai (#500): ollama died with "No API provider registered"
    // because the slim path skipped the preparation the runner did implicitly.
    const prepareModelForSimpleCompletion = vi.fn((args: { model: unknown }) => args.model);
    Object.assign(accountProbeDeps, { prepareModelForSimpleCompletion });
    await probe();
    expect(prepareModelForSimpleCompletion).toHaveBeenCalledTimes(1);
    expect(prepareModelForSimpleCompletion).toHaveBeenCalledWith(expect.objectContaining({ model: MODEL }));
  });

  it("dispatches the transport-prepared model, not the raw row", async () => {
    const swapped = { ...MODEL, api: "player-one-custom:probe" };
    Object.assign(accountProbeDeps, {
      prepareModelForSimpleCompletion: vi.fn(() => swapped),
    });
    await probe();
    const [model] = completeSimple.mock.calls[0];
    expect(model).toBe(swapped);
  });

  it("probes the plugin-prepared endpoint and credential when a provider rewrites them", async () => {
    prepareProviderRuntimeAuth.mockResolvedValue({
      apiKey: "runtime-key",
      baseUrl: "https://entitlement.example",
    });
    await probe();
    const [model, , options] = completeSimple.mock.calls[0];
    expect(model.baseUrl).toBe("https://entitlement.example");
    expect(options.apiKey).toBe("runtime-key");
  });

  it("gives a reasoning-capable Google model its catalogue default effort, not pi-ai's broken disabled-thinking fallback", async () => {
    // pi-ai's Google streamSimple defaults to thinking:{enabled:false} when no
    // reasoning option is given, and its getDisabledThinkingConfig sends
    // thinkingLevel "MINIMAL" for gemini-3.8-flash, which the live API rejects.
    const GOOGLE_MODEL = { provider: "google", id: "gemini-3.8-flash", api: "google-generative-ai", reasoning: true };
    resolveModelWithRegistry.mockReturnValue(GOOGLE_MODEL);
    await probe({ provider: "google", model: "gemini-3.8-flash" });
    const [, , options] = completeSimple.mock.calls[0];
    // Catalogue revision 215 starts this row at its middle rung.
    expect(options.reasoning).toBe("medium");
  });

  it("leaves non-Google and non-reasoning models without a reasoning option", async () => {
    await probe();
    const [, , options] = completeSimple.mock.calls[0];
    expect(options.reasoning).toBeUndefined();
  });

  it("forces the timeout reason when the probe deadline aborts the call", async () => {
    vi.useFakeTimers();
    try {
      completeSimple.mockImplementation(
        (_model: unknown, _context: unknown, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(new Error("This operation was aborted")));
          }),
      );
      const pending = probe({ timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_100);
      const result = await pending;
      expect(result).toMatchObject({ status: "timeout", reason: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

// Full-integration S5 (review re-read P3): testing a derived router account tests that account, not the pool.
describe("probeProviderAccount on a derived router account", () => {
  async function sent(route: unknown) {
    routerRoute.mockReset().mockReturnValue(route);
    await probe({ profileId: "zai:a1" });
    const options = completeSimple.mock.calls.at(-1)?.[2] as {
      onPayload?: (p: unknown, m: unknown) => Promise<unknown>;
    };
    const body: Record<string, unknown> = { model: MODEL.id };
    await options?.onPayload?.(body, MODEL);
    return body.model;
  }

  it("names the account's prefix when the probed account is derived, and the plain id otherwise", async () => {
    expect(await sent({ route: { profileId: "zai:a1", prefix: "a1" }, ref: "8640a1b2c3d4e5f6" })).toBe(
      `a1/${MODEL.id}`,
    );
    expect(routerRoute).toHaveBeenCalledWith(expect.objectContaining({ provider: "zai", modelId: MODEL.id }));
    expect(await sent(undefined)).toBe(MODEL.id);
  });

  it("reports the prefixed model id in the probe result when a derived route is active", async () => {
    routerRoute.mockReset().mockReturnValue({ route: { profileId: "zai:a1", prefix: "a1" }, ref: "8640a1b2c3d4e5f6" });
    const okResult = await probe({ profileId: "zai:a1" });
    expect(okResult.model).toBe(`a1/${MODEL.id}`);

    completeSimple.mockResolvedValueOnce({ stopReason: "error", errorMessage: "rate limited", content: [] });
    const failResult = await probe({ profileId: "zai:a1" });
    expect(failResult.model).toBe(`a1/${MODEL.id}`);

    routerRoute.mockReset().mockReturnValue(undefined);
    const poolResult = await probe({ profileId: "zai:default" });
    expect(poolResult.model).toBe(`zai/${MODEL.id}`);
  });
});

describe("probeProviderAccount uses the live providers-store address over stale models.json", () => {
  it("routes the probe to the moved store address even when models.json still holds the old address", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "account-probe-store-"));
    setProvidersDbPathForTests(path.join(tmp, "providers.db"));
    try {
      upsertProvider(
        {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: "http://127.0.0.1:8317/v1",
          api: "openai-completions",
          enabled: true,
          discovery: true,
        },
        "connect",
      );
      const staleRegistryModel = {
        provider: "cliproxy",
        id: "gpt-5.4",
        name: "gpt-5.4",
        api: "openai-completions",
        baseUrl: "https://providers.1p.dev/v1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8_192, // secret-scan-ok: model output token limit field
      };
      accountProbeDeps.discoverModels = vi.fn(
        async () =>
          ({ find: () => staleRegistryModel }) as unknown as Awaited<ReturnType<typeof originalDeps.discoverModels>>,
      );
      accountProbeDeps.resolveModelWithRegistry = originalDeps.resolveModelWithRegistry;

      const result = await probe({
        config: {},
        provider: "cliproxy",
        model: "gpt-5.4",
        profileId: "cliproxy:default",
      });
      expect(result.status).toBe("ok");
      const probedModel = completeSimple.mock.calls.at(-1)?.[0] as { baseUrl?: string } | undefined;
      expect(probedModel?.baseUrl).toBe("http://127.0.0.1:8317/v1");
    } finally {
      closeProvidersStore();
      setProvidersDbPathForTests(null);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
