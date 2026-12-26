/**
 * The spoken-reply summariser runs on the cheap model the router picks for a
 * background job (the operator's ruling, 2026-09-25: "summaries cheap"), at its
 * route entry's level. A configured `messages.tts.summaryModel` still wins, and
 * runs at the provider's own default. The router's answer is faked here; the
 * need tier's own tests pin what it picks.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { createProjectPoolFixture, LOCAL_POOL_ID } from "../../test/helpers/project-pools.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { providerAccountFailureTesting } from "../agents/cooldown/provider-account-failure.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../agents/providers/virtual-account-adapter.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { sessionRowPoolInput, setInheritedOperatorPoolProver } from "../agents/routing/session-pool-rule.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../agents/routing/store.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { setSessionProjectId } from "../projects/store.js";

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
      profileId: `${MINI.provider}:me`,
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
        authProfileOverride: `${MINI.provider}:me`,
      },
    });
    expect(mocks.resolveModelForJob).toHaveBeenCalledWith(
      expect.objectContaining({
        need: "cheap",
        agentId: "main",
        account: { provider: MINI.provider, model: MINI.id, profileId: `${MINI.provider}:me` },
        attended: true,
      }),
    );
    const { getApiKeyForModel } = await import("../agents/model-auth.js");
    expect(getApiKeyForModel).toHaveBeenLastCalledWith(expect.objectContaining({ profileId: `${MINI.provider}:me` }));
  });

  it("names no account when the chat's is another provider's, so one that is on for Chat is chosen", async () => {
    const cfg = { messages: { tts: {} } };
    await _test.summarizeText({
      text: LONG,
      targetLength: 200,
      cfg,
      config: resolveTtsConfig(cfg),
      timeoutMs: 5_000,
      session: { agentId: "main", modelProvider: MINI.provider, model: MINI.id, authProfileOverride: "anthropic:work" },
    });
    expect(mocks.resolveModelForJob).toHaveBeenCalledWith(
      expect.objectContaining({ account: { provider: MINI.provider, model: MINI.id } }),
    );
    const { getApiKeyForModel } = await import("../agents/model-auth.js");
    const asked = vi.mocked(getApiKeyForModel).mock.lastCall?.[0];
    expect(asked).toMatchObject({ routableFor: "chat" });
    expect(asked).not.toHaveProperty("profileId");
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

  describe("on the account of a chat, with the real choice of account", () => {
    const CHATS = `${MINI.provider}:via:cliproxy:a1`;
    const KEPT_OUT = `${MINI.provider}:kept-out`;
    const ON_FOR_CHAT = `${MINI.provider}:on`;
    let dir = "";

    /** Summarises for a chat on the router account `CHATS`; the key the summary was asked with, if it was. */
    async function keyAsked(params: { serves: string; chatsPlace?: "not_routable"; onForChat?: boolean }) {
      mocks.ensureAuthProfileStore.mockReturnValue({
        version: 1,
        profiles: {
          [CHATS]: {
            type: "api_key",
            provider: MINI.provider,
            key: "key-chats", // secret-scan-ok: inert fixture
            servedModels: [params.serves],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "a1",
              label: "CLIProxyAPI",
            },
          },
          [KEPT_OUT]: { type: "api_key", provider: MINI.provider, key: "key-kept-out" }, // secret-scan-ok: inert fixture
          ...(params.onForChat
            ? { [ON_FOR_CHAT]: { type: "api_key", provider: MINI.provider, key: "key-on" } } // secret-scan-ok: inert fixture
            : {}),
        },
        accountPlace: {
          [CHATS]: params.chatsPlace ?? "routable",
          [KEPT_OUT]: "not_routable",
          ...(params.onForChat ? { [ON_FOR_CHAT]: "routable" } : {}),
        },
      } as AuthProfileStore);
      // The pool's list is the whole choice, the account kept out of chat ahead of the one that is on.
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [CHATS, KEPT_OUT, ...(params.onForChat ? [ON_FOR_CHAT] : [])],
        strategy: { kind: "inherit" },
      });
      mocks.resolveModelForJob.mockReturnValue({
        ref: { provider: MINI.provider, model: MINI.id },
        profileId: CHATS,
      });
      const actual = await vi.importActual<typeof import("../agents/model-auth.js")>("../agents/model-auth.js");
      const { getApiKeyForModel } = await import("../agents/model-auth.js");
      vi.mocked(getApiKeyForModel).mockImplementationOnce(actual.getApiKeyForModel);
      const failure = await summarise().then(
        () => undefined,
        (error: unknown) => error,
      );
      const options = mocks.completeSimple.mock.calls[0]?.[2] as { apiKey?: string } | undefined;
      return { key: options?.apiKey, failure };
    }

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-summary-account-"));
      setRoutingDbPathForTests(path.join(dir, "routing.db"));
      registerVirtualAccountAdapter({
        id: "cliproxy",
        connectionHealth: () => ({ healthy: true }),
      } as unknown as VirtualAccountAdapter);
    });

    afterEach(() => {
      clearVirtualAccountAdaptersForTests();
      closeRoutingStore();
      setRoutingDbPathForTests(null);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it("runs on that account when it serves the model, one that is only when picked included", async () => {
      expect(await keyAsked({ serves: MINI.id, onForChat: true })).toEqual({ key: "key-chats" });
      mocks.completeSimple.mockClear();
      expect(await keyAsked({ serves: MINI.id, chatsPlace: "not_routable", onForChat: true })).toEqual({
        key: "key-chats",
      });
    });

    it("runs on one that is on for Chat when the chat's doesn't serve the model", async () => {
      expect(await keyAsked({ serves: "another-model", onForChat: true })).toEqual({ key: "key-on" });
    });

    it("is refused, and nothing is asked, when only an account kept out of chat could serve the model", async () => {
      const { key, failure } = await keyAsked({ serves: "another-model" });
      expect(key).toBeUndefined();
      expect(failure).toMatchObject({ reason: "kept-out", provider: MINI.provider, kind: "chat" });
      expect(mocks.completeSimple).not.toHaveBeenCalled();
    });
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

  it.each([
    { name: "the cheap pick", tts: {} },
    { name: "a configured summaryModel", tts: { summaryModel: FLAGSHIP.ref } },
  ])("makes no summary on $name when the pools the chat's project allows cannot be read", async ({ tts }) => {
    const pools = createProjectPoolFixture();
    pools.setUp();
    try {
      const sessionKey = "agent:main:spoken-chat";
      setSessionProjectId(sessionKey, pools.pooledProjectId);
      getPlayerOneDb()
        .prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?")
        .run("[", pools.pooledProjectId);
      const cfg = { messages: { tts } };

      await expect(
        _test.summarizeText({
          text: LONG,
          targetLength: 200,
          cfg,
          config: resolveTtsConfig(cfg),
          timeoutMs: 5_000,
          session: { agentId: "main", sessionKey },
        }),
      ).rejects.toThrow("account pool settings could not be read");

      expect(mocks.resolveModelForJob).not.toHaveBeenCalled();
      expect(mocks.completeSimple).not.toHaveBeenCalled();
    } finally {
      pools.tearDown();
    }
  });

  it("makes no summary when the chat's project cannot be read", async () => {
    const pools = createProjectPoolFixture();
    pools.setUp();
    try {
      const sessionKey = "agent:main:spoken-chat";
      setSessionProjectId(sessionKey, pools.pooledProjectId);
      getPlayerOneDb().exec("DROP TABLE session_projects");
      const cfg = { messages: { tts: {} } };

      await expect(
        _test.summarizeText({
          text: LONG,
          targetLength: 200,
          cfg,
          config: resolveTtsConfig(cfg),
          timeoutMs: 5_000,
          session: { agentId: "main", sessionKey },
        }),
      ).rejects.toThrow("session_projects");

      expect(mocks.resolveModelForJob).not.toHaveBeenCalled();
      expect(mocks.completeSimple).not.toHaveBeenCalled();
    } finally {
      pools.tearDown();
    }
  });

  it("makes no summary when the chat's own row cannot be read", async () => {
    const { SessionStore } = await import("../config/sessions/session-store.js");
    const read = vi.spyOn(SessionStore, "getStrict").mockReturnValue({ state: "unavailable" });
    const pools = createProjectPoolFixture();
    pools.setUp();
    try {
      const cfg = { messages: { tts: {} } };
      await expect(
        _test.summarizeText({
          text: LONG,
          targetLength: 200,
          cfg,
          config: resolveTtsConfig(cfg),
          timeoutMs: 5_000,
          session: { agentId: "main", sessionKey: "agent:main:spoken-chat" },
        }),
      ).rejects.toThrow(
        "own account pool could not be read: the chat store did not answer. If this goes on, restart Arc",
      );
      expect(mocks.resolveModelForJob).not.toHaveBeenCalled();
      expect(mocks.completeSimple).not.toHaveBeenCalled();
    } finally {
      pools.tearDown();
      read.mockRestore();
    }
  });

  it.each([
    {
      name: "makes no summary for a child chat whose parent cannot be read",
      proof: { kind: "unreadable" as const },
      paysFrom: undefined,
    },
    {
      name: "pays for a child chat's summary from the pool the operator picked for its parent",
      proof: { kind: "proven" as const },
      paysFrom: "client-b",
    },
    {
      name: "pays for a child chat's summary from its project's pool when the operator picked none",
      proof: { kind: "not_operator" as const },
      paysFrom: LOCAL_POOL_ID,
    },
  ])("$name", async ({ proof, paysFrom }) => {
    const pools = createProjectPoolFixture();
    pools.setUp();
    setInheritedOperatorPoolProver({ prove: () => proof });
    try {
      const sessionKey = "agent:main:subagent:spoken-child";
      setSessionProjectId(sessionKey, pools.pooledProjectId);
      writeAccountPool({
        id: "client-b",
        name: "Client B",
        isDefault: false,
        accountOrder: ["mini:acct-b"],
        strategy: { kind: "inherit" },
      });
      const cfg = { messages: { tts: {} } };
      const summary = _test.summarizeText({
        text: LONG,
        targetLength: 200,
        cfg,
        config: resolveTtsConfig(cfg),
        timeoutMs: 5_000,
        session: {
          agentId: "main",
          sessionKey,
          sessionPool: sessionRowPoolInput({
            spawnedBy: "agent:main:aa:parent",
            poolId: "client-b",
            poolAssignedBy: "inherited",
          }),
        },
      });

      if (paysFrom) {
        await summary;
        expect(mocks.resolveModelForJob).toHaveBeenCalledWith(expect.objectContaining({ poolId: paysFrom }));
      } else {
        await expect(summary).rejects.toThrow("account pool settings could not be read");
        expect(mocks.resolveModelForJob).not.toHaveBeenCalled();
        expect(mocks.completeSimple).not.toHaveBeenCalled();
      }
    } finally {
      setInheritedOperatorPoolProver(undefined);
      pools.tearDown();
    }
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
        sessionPool: { sessionPoolId: "pool-client-b", sessionPoolAssignedBy: "operator" },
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
