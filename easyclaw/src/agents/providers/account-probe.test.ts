import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing as seamTesting } from "../../canon/provider-result.js";
import { FailoverError } from "../failover-error.js";
import { accountProbeDeps, probeProviderAccount } from "./account-probe.js";

vi.mock("../agent-paths.js", () => ({
  resolveEasyCodingAgentDir: () => path.join("/tmp", "probe-test-agent"),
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
    expect(getApiKeyForModel).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "zai:default" }),
    );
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
    expect(prepareModelForSimpleCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ model: MODEL }),
    );
  });

  it("dispatches the transport-prepared model, not the raw row", async () => {
    const swapped = { ...MODEL, api: "openclaw-custom:probe" };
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

  it("forces the timeout reason when the probe deadline aborts the call", async () => {
    vi.useFakeTimers();
    try {
      completeSimple.mockImplementation(
        (_model: unknown, _context: unknown, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener("abort", () =>
              reject(new Error("This operation was aborted")),
            );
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
