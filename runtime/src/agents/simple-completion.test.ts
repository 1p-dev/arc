import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { providerAccountFailureTesting } from "./cooldown/provider-account-failure.js";

const completeSimple = vi.hoisted(() => vi.fn());
const getApiKeyForModel = vi.hoisted(() => vi.fn());
const requireApiKey = vi.hoisted(() => vi.fn());
const resolveDefaultModelForAgent = vi.hoisted(() => vi.fn());
const resolveModelForJob = vi.hoisted(() => vi.fn());
const resolveModelAsync = vi.hoisted(() => vi.fn());
const prepareModelForSimpleCompletion = vi.hoisted(() => vi.fn());
const ensureAuthProfileStore = vi.hoisted(() => vi.fn());

vi.mock("./pi-api-registry.js", () => ({ completeSimple }));
vi.mock("./model-auth.js", () => ({ getApiKeyForModel, requireApiKey, requireApiKeyUnlessAwsSdk: requireApiKey }));
vi.mock("./model-selection.js", () => ({ resolveDefaultModelForAgent, resolveModelForJob }));
vi.mock("./pi-embedded-runner/model.js", () => ({ resolveModelAsync }));
vi.mock("./simple-completion-transport.js", () => ({ prepareModelForSimpleCompletion }));
vi.mock("./auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.js")>()),
  ensureAuthProfileStore,
}));

const routerRoute = vi.hoisted(() => vi.fn((_params: unknown): unknown => undefined));
vi.mock("./providers/router-account-route.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers/router-account-route.js")>()),
  resolveRouterAccountRouteForAgent: (params: unknown) => routerRoute(params),
}));

import { completeSimpleText } from "./simple-completion.js";

const OLLAMA_ROW = { provider: "cloud-ollama", id: "deepseek-v4.1-flash", api: "ollama" };
const ANTHROPIC_ROW = { provider: "anthropic", id: "claude-haiku-4-5", api: "anthropic-messages" };
const markAuthProfileFailure = vi.fn(async (_params: { profileId: string; reason: string }) => {});
const markProfileProbeFloor = vi.fn(async (_params: { profileId: string; until: number }) => {});
const noteGenuineProviderRateLimitAsync = vi.fn(async (_params: { provider: string; profileId: string }) => {});

function makeTwoAccountStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "key-a" },
      "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "key-b" },
    },
    usageStats: {},
  } as AuthProfileStore;
}

describe("completeSimpleText", () => {
  beforeEach(() => {
    for (const mock of [
      completeSimple,
      getApiKeyForModel,
      requireApiKey,
      resolveDefaultModelForAgent,
      resolveModelForJob,
      resolveModelAsync,
      prepareModelForSimpleCompletion,
      ensureAuthProfileStore,
      markAuthProfileFailure,
      markProfileProbeFloor,
      noteGenuineProviderRateLimitAsync,
    ]) {
      mock.mockReset();
    }
    resolveModelAsync.mockResolvedValue({ model: OLLAMA_ROW });
    prepareModelForSimpleCompletion.mockImplementation(({ model }) => model);
    getApiKeyForModel.mockResolvedValue({ apiKey: "key", mode: "api-key" });
    requireApiKey.mockReturnValue("key");
    ensureAuthProfileStore.mockReturnValue(makeTwoAccountStore());
    markAuthProfileFailure.mockResolvedValue(undefined);
    markProfileProbeFloor.mockResolvedValue(undefined);
    noteGenuineProviderRateLimitAsync.mockResolvedValue(undefined);
    providerAccountFailureTesting.setDepsForTest({
      markAuthProfileFailure,
      markProfileProbeFloor,
      noteGenuineProviderRateLimitAsync,
    } as unknown as Parameters<typeof providerAccountFailureTesting.setDepsForTest>[0]);
    completeSimple.mockResolvedValue({ content: [{ type: "text", text: "ranked" }] });
  });

  afterEach(() => {
    providerAccountFailureTesting.setDepsForTest(null);
  });

  it("hands a pick's level to the transport, off included (on Ollama it is the request's think)", async () => {
    resolveModelForJob.mockReturnValue({
      ref: { provider: "cloud-ollama", model: "deepseek-v4.1-flash" },
      thinking: "off",
    });
    const text = await completeSimpleText({
      message: "rank these",
      cfg: {},
      need: "fast",
      maxTokens: 2000,
      timeoutMs: 1000,
      logLabel: "test",
    });

    expect(text).toBe("ranked");
    expect(prepareModelForSimpleCompletion).toHaveBeenCalledWith({ model: OLLAMA_ROW, cfg: {}, thinking: "off" });
    // Off still puts no level on the completion's options.
    expect(completeSimple.mock.calls[0]?.[2]).not.toHaveProperty("reasoning");
  });

  it("hands the caller's level to the transport too, and none when there is no level", async () => {
    await completeSimpleText({
      message: "rank these",
      cfg: {},
      modelRef: { provider: "cloud-ollama", model: "deepseek-v4.1-flash" },
      thinking: "max",
      maxTokens: 2000,
      timeoutMs: 1000,
      logLabel: "test",
    });
    expect(prepareModelForSimpleCompletion).toHaveBeenLastCalledWith({ model: OLLAMA_ROW, cfg: {}, thinking: "max" });
    expect(completeSimple.mock.calls[0]?.[2]).toMatchObject({ reasoning: "xhigh" });

    await completeSimpleText({
      message: "rank these",
      cfg: {},
      modelRef: { provider: "cloud-ollama", model: "deepseek-v4.1-flash" },
      maxTokens: 2000,
      timeoutMs: 1000,
      logLabel: "test",
    });
    expect(prepareModelForSimpleCompletion).toHaveBeenLastCalledWith({ model: OLLAMA_ROW, cfg: {} });
  });

  it("reports a thrown genuine rate limit once against the resolved account only", async () => {
    resolveModelAsync.mockResolvedValue({ model: ANTHROPIC_ROW });
    getApiKeyForModel.mockResolvedValue({
      apiKey: "key-a",
      mode: "api-key",
      profileId: "anthropic:acct-a",
    });
    completeSimple.mockRejectedValueOnce(new Error("429 rate_limit_error: rate limit exceeded"));

    await expect(
      completeSimpleText({
        message: "title this",
        cfg: {},
        modelRef: { provider: "anthropic", model: "claude-haiku-4-5" },
        maxTokens: 128,
        timeoutMs: 1000,
        logLabel: "auto-title",
      }),
    ).rejects.toThrow("429 rate_limit_error");

    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(markAuthProfileFailure.mock.calls[0]?.[0]).toMatchObject({
      profileId: "anthropic:acct-a",
      reason: "rate_limit",
    });
    expect(noteGenuineProviderRateLimitAsync).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync.mock.calls[0]?.[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:acct-a",
    });
  });

  it("reports a stopReason error once even when throwOnProviderError is true (auto-title path)", async () => {
    resolveModelAsync.mockResolvedValue({ model: ANTHROPIC_ROW });
    getApiKeyForModel.mockResolvedValue({
      apiKey: "key-a",
      mode: "api-key",
      profileId: "anthropic:acct-a",
    });
    completeSimple.mockResolvedValueOnce({
      content: [],
      stopReason: "error",
      errorMessage: "429 rate limit exceeded",
    });

    await expect(
      completeSimpleText({
        message: "title this",
        cfg: {},
        modelRef: { provider: "anthropic", model: "claude-haiku-4-5" },
        maxTokens: 128,
        timeoutMs: 1000,
        throwOnProviderError: true,
        logLabel: "auto-title",
      }),
    ).rejects.toThrow("429 rate limit exceeded");

    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync.mock.calls[0]?.[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:acct-a",
    });
  });

  it("reports a stopReason error once when throwOnProviderError is false (topic-label path)", async () => {
    resolveModelAsync.mockResolvedValue({ model: ANTHROPIC_ROW });
    getApiKeyForModel.mockResolvedValue({
      apiKey: "key-a",
      mode: "api-key",
      profileId: "anthropic:acct-a",
    });
    completeSimple.mockResolvedValueOnce({
      content: [],
      stopReason: "error",
      errorMessage: "429 rate limit exceeded",
    });

    const result = await completeSimpleText({
      message: "label this topic",
      cfg: {},
      modelRef: { provider: "anthropic", model: "claude-haiku-4-5" },
      maxTokens: 64,
      timeoutMs: 1000,
      logLabel: "auto-topic-label",
    });

    expect(result).toBeNull();
    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync.mock.calls[0]?.[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:acct-a",
    });
  });

  it("never cools an account on local timeout abort, provider timeout, or stopReason aborted", async () => {
    resolveModelAsync.mockResolvedValue({ model: ANTHROPIC_ROW });
    getApiKeyForModel.mockResolvedValue({
      apiKey: "key-a",
      mode: "api-key",
      profileId: "anthropic:acct-a",
    });
    completeSimple.mockImplementationOnce(
      (_model: unknown, _ctx: unknown, opts?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("429 stale body on aborted request"), { name: "AbortError" }));
          });
        }),
    );

    await expect(
      completeSimpleText({
        message: "title this",
        cfg: {},
        modelRef: { provider: "anthropic", model: "claude-haiku-4-5" },
        maxTokens: 64,
        timeoutMs: 15,
        logLabel: "auto-title",
      }),
    ).rejects.toThrow();

    completeSimple.mockRejectedValueOnce(new Error("Request timed out"));
    await expect(
      completeSimpleText({
        message: "title this",
        cfg: {},
        modelRef: { provider: "anthropic", model: "claude-haiku-4-5" },
        maxTokens: 64,
        timeoutMs: 1000,
        logLabel: "auto-title",
      }),
    ).rejects.toThrow("Request timed out");

    completeSimple.mockResolvedValueOnce({
      content: [],
      stopReason: "aborted",
      errorMessage: "Request was aborted",
    });
    await expect(
      completeSimpleText({
        message: "title this",
        cfg: {},
        modelRef: { provider: "anthropic", model: "claude-haiku-4-5" },
        maxTokens: 64,
        timeoutMs: 1000,
        throwOnProviderError: true,
        logLabel: "auto-title",
      }),
    ).rejects.toThrow("Request was aborted");

    expect(markAuthProfileFailure).not.toHaveBeenCalled();
    expect(noteGenuineProviderRateLimitAsync).not.toHaveBeenCalled();
  });

  it("never touches the account store when the call resolved without a profileId", async () => {
    resolveModelAsync.mockResolvedValue({ model: ANTHROPIC_ROW });
    getApiKeyForModel.mockResolvedValue({ apiKey: "env-key", mode: "api-key" });
    completeSimple.mockRejectedValueOnce(new Error("429 rate limit exceeded"));

    await expect(
      completeSimpleText({
        message: "title this",
        cfg: {},
        modelRef: { provider: "anthropic", model: "claude-haiku-4-5" },
        maxTokens: 64,
        timeoutMs: 1000,
        logLabel: "auto-title",
      }),
    ).rejects.toThrow("429 rate limit exceeded");

    expect(ensureAuthProfileStore).not.toHaveBeenCalled();
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
    expect(noteGenuineProviderRateLimitAsync).not.toHaveBeenCalled();
  });

  it("cools nothing on a format 400 from a title call, while a 429 with retryAfterMs still benches and sets the probe floor", async () => {
    resolveModelAsync.mockResolvedValue({ model: ANTHROPIC_ROW });
    getApiKeyForModel.mockResolvedValue({
      apiKey: "key-a",
      mode: "api-key",
      profileId: "anthropic:acct-a",
    });

    // Thrown format 400 (e.g. parameter refused by a model)
    completeSimple.mockRejectedValueOnce(
      Object.assign(new Error("400 invalid_request_error: temperature is not supported"), { status: 400 }),
    );
    await expect(
      completeSimpleText({
        message: "title this",
        cfg: {},
        modelRef: { provider: "anthropic", model: "claude-haiku-4-5" },
        maxTokens: 64,
        timeoutMs: 1000,
        logLabel: "auto-title",
      }),
    ).rejects.toThrow("400 invalid_request_error");

    // Resolved stopReason error with format 400
    completeSimple.mockResolvedValueOnce({
      content: [],
      stopReason: "error",
      status: 400,
      errorMessage: "400 invalid_request_error: thinking parameter not allowed",
    });
    await expect(
      completeSimpleText({
        message: "title this",
        cfg: {},
        modelRef: { provider: "anthropic", model: "claude-haiku-4-5" },
        maxTokens: 64,
        timeoutMs: 1000,
        throwOnProviderError: true,
        logLabel: "auto-title",
      }),
    ).rejects.toThrow("400 invalid_request_error");

    expect(markAuthProfileFailure).not.toHaveBeenCalled();
    expect(markProfileProbeFloor).not.toHaveBeenCalled();
    expect(noteGenuineProviderRateLimitAsync).not.toHaveBeenCalled();

    // Resolved stopReason error carrying status 429 + retryAfterMs still benches and sets probe floor
    completeSimple.mockResolvedValueOnce({
      content: [],
      stopReason: "error",
      status: 429,
      retryAfterMs: 45_000,
      errorMessage: "rate limit exceeded",
    });
    await expect(
      completeSimpleText({
        message: "title this",
        cfg: {},
        modelRef: { provider: "anthropic", model: "claude-haiku-4-5" },
        maxTokens: 64,
        timeoutMs: 1000,
        throwOnProviderError: true,
        logLabel: "auto-title",
      }),
    ).rejects.toThrow("rate limit exceeded");

    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(markProfileProbeFloor).toHaveBeenCalledTimes(1);
    expect(markProfileProbeFloor.mock.calls[0]?.[0]).toMatchObject({ profileId: "anthropic:acct-a" });
    expect(noteGenuineProviderRateLimitAsync).toHaveBeenCalledTimes(1);
  });
});

// Full-integration S5 (review P2-3): a one-shot completion (auto-title, a topic label, a helper chat) that resolved a
// derived router account names its prefix, so the account Arc books it to is the one that served it.
describe("completeSimpleText on a derived router account", () => {
  beforeEach(() => {
    routerRoute.mockReset();
    resolveModelAsync.mockResolvedValue({ model: ANTHROPIC_ROW });
    getApiKeyForModel.mockResolvedValue({ apiKey: "key", mode: "api-key", profileId: "cliproxy:a1" });
    completeSimple.mockResolvedValue({ content: [{ type: "text", text: "ranked" }] });
  });

  async function sentModel(): Promise<unknown> {
    await completeSimpleText({
      message: "hi",
      cfg: {},
      agentId: "main",
      modelRef: { provider: ANTHROPIC_ROW.provider, model: ANTHROPIC_ROW.id },
      maxTokens: 100,
      timeoutMs: 1000,
      logLabel: "test",
    } as never);
    const options = completeSimple.mock.calls.at(-1)?.[2] as {
      onPayload?: (p: unknown, m: unknown) => Promise<unknown>;
    };
    const body: Record<string, unknown> = { model: ANTHROPIC_ROW.id };
    await options?.onPayload?.(body, ANTHROPIC_ROW);
    return body.model;
  }

  it("asks for the route of the account it resolved, and names its prefix", async () => {
    routerRoute.mockReturnValue({ route: { profileId: "cliproxy:a1", prefix: "a1" }, ref: "8640a1b2c3d4e5f6" });
    expect(await sentModel()).toBe(`a1/${ANTHROPIC_ROW.id}`);
    expect(routerRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: ANTHROPIC_ROW.provider,
        profileId: "cliproxy:a1",
        modelId: ANTHROPIC_ROW.id,
      }),
    );
  });

  it("sends the plain id for any other account", async () => {
    routerRoute.mockReturnValue(undefined);
    expect(await sentModel()).toBe(ANTHROPIC_ROW.id);
  });
});
