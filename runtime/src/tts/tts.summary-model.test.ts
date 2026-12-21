/**
 * The spoken-reply summariser runs on the cheap model the router picks for a
 * background job (the operator's ruling, 2026-09-25: "summaries cheap"), at its
 * route entry's level. A configured `messages.tts.summaryModel` still wins, and
 * runs at the provider's own default. The router's answer is faked here; the
 * need tier's own tests pin what it picks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { providerAccountFailureTesting } from "../agents/cooldown/provider-account-failure.js";

const mocks = vi.hoisted(() => ({
  completeSimple: vi.fn(),
  resolveModelForJob: vi.fn(),
  jobAccount: vi.fn(),
  ensureAuthProfileStore: vi.fn(),
}));

const markAuthProfileFailure = vi.fn(async (_params: { profileId: string; reason: string }) => {});
const markProfileProbeFloor = vi.fn(async (_params: { profileId: string; until: number }) => {});
const noteGenuineProviderRateLimitAsync = vi.fn(async (_params: { provider: string; profileId: string }) => {});

function makeTwoAccountStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "mini:acct-a": { type: "api_key", provider: MINI.provider, key: "key-a" },
      "mini:acct-b": { type: "api_key", provider: MINI.provider, key: "key-b" },
    },
    usageStats: {},
  } as AuthProfileStore;
}

vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: mocks.ensureAuthProfileStore,
}));

vi.mock("../agents/pi-api-registry.js", () => ({ completeSimple: mocks.completeSimple, streamSimple: vi.fn() }));
vi.mock("../agents/model-selection.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/model-selection.js")>();
  return {
    ...actual,
    resolveModelForJob: mocks.resolveModelForJob,
    // The real account read, watched for the pool it is handed.
    jobAccount: (params: Parameters<typeof actual.jobAccount>[0]) => {
      mocks.jobAccount(params);
      return actual.jobAccount(params);
    },
  };
});
vi.mock("../agents/pi-embedded-runner/model.js", () => ({
  resolveModelAsync: vi.fn(async (provider: string, id: string) => ({
    model:
      provider === "cloud-ollama"
        ? { provider, id, name: id, api: "ollama", baseUrl: "https://ollama.com", reasoning: true, input: ["text"] }
        : provider === "amazon-bedrock"
          ? {
              provider,
              id,
              name: id,
              api: "bedrock-converse-stream",
              baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
              reasoning: true,
              input: ["text"],
            }
          : { provider, id, name: id, api: "openai-completions", reasoning: true, input: ["text"] },
  })),
}));
vi.mock("../agents/custom-api-registry.js", () => ({ ensureCustomApiRegistered: vi.fn() }));
// Only the credential lookup is faked: the key rule (requireApiKeyUnlessAwsSdk)
// is the real one, so a summary on the host's AWS credentials is proven to send
// no key rather than throw.
vi.mock("../agents/model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/model-auth.js")>()),
  getApiKeyForModel: vi.fn(async () => ({ apiKey: "test-key", source: "test", mode: "api-key" })),
}));

useFixtureCatalogue();

const { _test, resolveTtsConfig } = await import("./tts.js");

const MINI = fixtureModel("l7-mini");
const FLAGSHIP = fixtureModel("l7-flagship");
const LONG = "A reply long enough to need summarising before it is spoken. ".repeat(20);

function summarise(tts: Record<string, unknown> = {}) {
  const cfg = { messages: { tts } };
  return _test.summarizeText({ text: LONG, targetLength: 200, cfg, config: resolveTtsConfig(cfg), timeoutMs: 5_000 });
}

beforeEach(() => {
  mocks.completeSimple
    .mockReset()
    .mockResolvedValue({ content: [{ type: "text", text: "Summary" }], stopReason: "stop" });
  mocks.resolveModelForJob.mockReset().mockReturnValue({
    ref: { provider: MINI.provider, model: MINI.id },
    thinking: "low",
  });
  mocks.jobAccount.mockReset();
  mocks.ensureAuthProfileStore.mockReset().mockReturnValue(makeTwoAccountStore());
  markAuthProfileFailure.mockReset().mockResolvedValue(undefined);
  markProfileProbeFloor.mockReset().mockResolvedValue(undefined);
  noteGenuineProviderRateLimitAsync.mockReset().mockResolvedValue(undefined);
  providerAccountFailureTesting.setDepsForTest({
    markAuthProfileFailure,
    markProfileProbeFloor,
    noteGenuineProviderRateLimitAsync,
  } as unknown as Parameters<typeof providerAccountFailureTesting.setDepsForTest>[0]);
});

afterEach(() => {
  providerAccountFailureTesting.setDepsForTest(null);
});

describe("the spoken-reply summariser's model", () => {
  it("is the cheap pick, at its route entry's level", async () => {
    await summarise();
    expect(mocks.resolveModelForJob).toHaveBeenCalledWith(expect.objectContaining({ need: "cheap" }));
    const [model, , options] = mocks.completeSimple.mock.calls[0] ?? [];
    expect(model).toMatchObject({ provider: MINI.provider, id: MINI.id });
    expect(options).toMatchObject({ reasoning: "low" });
  });

  it("hands its level to the transport, so an Ollama pick at off sends think:false", async () => {
    mocks.resolveModelForJob.mockReturnValue({
      ref: { provider: "cloud-ollama", model: "gemma4:31b" },
      thinking: "off",
    });
    await summarise();
    const [model] = mocks.completeSimple.mock.calls[0] ?? [];
    // The Ollama transport is registered per level; this one fixes off into it.
    expect(model).toMatchObject({
      provider: "cloud-ollama",
      api: "player-one-ollama-simple:cloud-ollama:https%3A%2F%2Follama.com:off",
    });
  });

  it("stays on the account of the chat the reply answers, with its credential", async () => {
    mocks.resolveModelForJob.mockReturnValue({
      ref: { provider: MINI.provider, model: MINI.id },
      thinking: "low",
      profileId: "mini:me",
    });
    const cfg = { messages: { tts: {} } };
    await _test.summarizeText({
      text: LONG,
      targetLength: 200,
      cfg,
      config: resolveTtsConfig(cfg),
      timeoutMs: 5_000,
      session: { agentId: "main", modelProvider: MINI.provider, model: MINI.id, authProfileOverride: "mini:me" },
    });
    expect(mocks.resolveModelForJob).toHaveBeenCalledWith(
      expect.objectContaining({
        need: "cheap",
        agentId: "main",
        account: { provider: MINI.provider, model: MINI.id, profileId: "mini:me" },
        attended: true,
      }),
    );
    const { getApiKeyForModel } = await import("../agents/model-auth.js");
    expect(getApiKeyForModel).toHaveBeenLastCalledWith(expect.objectContaining({ profileId: "mini:me" }));
  });

  it("is the configured summaryModel when one is set, at the provider's own default", async () => {
    await summarise({ summaryModel: FLAGSHIP.ref });
    const [model, , options] = mocks.completeSimple.mock.calls[0] ?? [];
    expect(model).toMatchObject({ provider: FLAGSHIP.provider, id: FLAGSHIP.id });
    expect(options).not.toHaveProperty("reasoning");
    expect(mocks.resolveModelForJob).not.toHaveBeenCalled();
  });

  it("runs on Amazon Bedrock with the host's own AWS credentials, sending no key, through the Bedrock shaper", async () => {
    const { getApiKeyForModel } = await import("../agents/model-auth.js");
    vi.mocked(getApiKeyForModel).mockResolvedValueOnce({ source: "aws-sdk default chain", mode: "aws-sdk" });
    await summarise({ summaryModel: "amazon-bedrock/global.anthropic.claude-haiku-5-5" });
    const [model, , options] = mocks.completeSimple.mock.calls[0] ?? [];
    expect(model).toMatchObject({ provider: "amazon-bedrock", id: "global.anthropic.claude-haiku-5-5" });
    expect(String((model as { api?: string }).api)).toMatch(/^player-one-bedrock-shaped:/);
    expect((options as { apiKey?: string }).apiKey).toBeUndefined();
  });

  it("still refuses a provider that needs a key when none resolves", async () => {
    const { getApiKeyForModel } = await import("../agents/model-auth.js");
    vi.mocked(getApiKeyForModel).mockResolvedValueOnce({ source: "none", mode: "api-key" });
    await expect(summarise({ summaryModel: FLAGSHIP.ref })).rejects.toThrow("No API key resolved");
  });

  it("is nothing when nothing is connected, and the summary is refused", async () => {
    mocks.resolveModelForJob.mockReturnValue(undefined);
    await expect(summarise()).rejects.toThrow("no model provider is connected");
  });

  it("reports a thrown genuine rate limit once against the resolved summary account only", async () => {
    const { getApiKeyForModel } = await import("../agents/model-auth.js");
    vi.mocked(getApiKeyForModel).mockResolvedValueOnce({
      apiKey: "key-a",
      source: "profile:mini:acct-a",
      mode: "api-key",
      profileId: "mini:acct-a",
    });
    mocks.completeSimple.mockRejectedValueOnce(new Error("429 rate_limit_error: rate limit exceeded"));

    await expect(summarise()).rejects.toThrow("429 rate_limit_error");

    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(markAuthProfileFailure.mock.calls[0]?.[0]).toMatchObject({
      profileId: "mini:acct-a",
      reason: "rate_limit",
    });
    expect(noteGenuineProviderRateLimitAsync).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync.mock.calls[0]?.[0]).toMatchObject({
      provider: MINI.provider,
      profileId: "mini:acct-a",
    });
  });

  it("reports a stopReason error once against the resolved summary account", async () => {
    const { getApiKeyForModel } = await import("../agents/model-auth.js");
    vi.mocked(getApiKeyForModel).mockResolvedValueOnce({
      apiKey: "key-a",
      source: "profile:mini:acct-a",
      mode: "api-key",
      profileId: "mini:acct-a",
    });
    mocks.completeSimple.mockResolvedValueOnce({
      content: [],
      stopReason: "error",
      errorMessage: "429 rate limit exceeded",
    });

    await expect(summarise()).rejects.toThrow("No summary returned");

    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync.mock.calls[0]?.[0]).toMatchObject({
      provider: MINI.provider,
      profileId: "mini:acct-a",
    });
  });

  it("never cools an account when summarization times out", async () => {
    const { getApiKeyForModel } = await import("../agents/model-auth.js");
    vi.mocked(getApiKeyForModel).mockResolvedValueOnce({
      apiKey: "key-a",
      source: "profile:mini:acct-a",
      mode: "api-key",
      profileId: "mini:acct-a",
    });
    mocks.completeSimple.mockRejectedValueOnce(
      Object.assign(new Error("The operation was aborted"), { name: "AbortError" }),
    );

    await expect(summarise()).rejects.toThrow("Summarization timed out");

    expect(markAuthProfileFailure).not.toHaveBeenCalled();
    expect(noteGenuineProviderRateLimitAsync).not.toHaveBeenCalled();
  });

  it("cools nothing on a format 400 and preserves retryAfterMs on stopReason 429", async () => {
    const { getApiKeyForModel } = await import("../agents/model-auth.js");
    vi.mocked(getApiKeyForModel).mockResolvedValueOnce({
      apiKey: "key-a",
      source: "profile:mini:acct-a",
      mode: "api-key",
      profileId: "mini:acct-a",
    });
    mocks.completeSimple.mockRejectedValueOnce(
      Object.assign(new Error("400 invalid_request_error: max_tokens unsupported"), { status: 400 }),
    );
    await expect(summarise()).rejects.toThrow("400 invalid_request_error");
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
    expect(markProfileProbeFloor).not.toHaveBeenCalled();

    vi.mocked(getApiKeyForModel).mockResolvedValueOnce({
      apiKey: "key-a",
      source: "profile:mini:acct-a",
      mode: "api-key",
      profileId: "mini:acct-a",
    });
    mocks.completeSimple.mockResolvedValueOnce({
      content: [],
      stopReason: "error",
      status: 429,
      retryAfterMs: 45_000,
      errorMessage: "rate limit exceeded",
    });
    await expect(summarise()).rejects.toThrow("No summary returned");

    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(markProfileProbeFloor).toHaveBeenCalledTimes(1);
    expect(markProfileProbeFloor.mock.calls[0]?.[0]).toMatchObject({ profileId: "mini:acct-a" });
    expect(noteGenuineProviderRateLimitAsync).toHaveBeenCalledTimes(1);
  });

  it("preserves @<viaProfileId> on configured summaryModel and passes allowedProfiles to getApiKeyForModel", async () => {
    const { getApiKeyForModel } = await import("../agents/model-auth.js");
    await summarise({ summaryModel: `${FLAGSHIP.ref}@${FLAGSHIP.provider}:via:cliproxy:a1` });
    const [model] = mocks.completeSimple.mock.calls[0] ?? [];
    expect(model).toMatchObject({ provider: FLAGSHIP.provider, id: FLAGSHIP.id });
    expect(getApiKeyForModel).toHaveBeenLastCalledWith(
      expect.objectContaining({
        allowedProfiles: [`${FLAGSHIP.provider}:via:cliproxy:a1`],
        profileId: `${FLAGSHIP.provider}:via:cliproxy:a1`,
      }),
    );
  });

  it("threads the chat session's poolId into resolveModelForJob and getApiKeyForModel alongside allowedProfiles", async () => {
    mocks.resolveModelForJob.mockReturnValue({
      ref: { provider: MINI.provider, model: MINI.id },
      thinking: "low",
      profileId: `${MINI.provider}:via:cliproxy:b1`,
      allowedProfileIds: [`${MINI.provider}:via:cliproxy:b1`],
    });
    const cfg = { messages: { tts: {} } };
    await _test.summarizeText({
      text: LONG,
      targetLength: 200,
      cfg,
      config: resolveTtsConfig(cfg),
      timeoutMs: 5_000,
      session: {
        agentId: "main",
        modelProvider: MINI.provider,
        model: MINI.id,
        poolId: "pool-client-b",
        poolAssignedBy: "operator",
      },
    });
    // The pool goes on as resolved, with its source, so the job never judges the operator's pick again: in a
    // project with no pool settings a bare pool other than Default Pool would be ignored there.
    const resolvedPool = { poolId: "pool-client-b", source: "session_explicit" };
    expect(mocks.resolveModelForJob).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "pool-client-b",
        resolvedPool,
      }),
    );
    expect(mocks.jobAccount).toHaveBeenCalledWith(expect.objectContaining({ resolvedPool }));
    const { getApiKeyForModel } = await import("../agents/model-auth.js");
    expect(getApiKeyForModel).toHaveBeenLastCalledWith(
      expect.objectContaining({
        poolId: "pool-client-b",
        allowedProfiles: [`${MINI.provider}:via:cliproxy:b1`],
      }),
    );
  });
});
