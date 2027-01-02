import type { Api, AssistantMessageEventStream, Context, Model, ProviderStreamOptions } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { FailoverError } from "../agents/failover-error.js";
import { TEST_HARNESS_PROVIDER_ID } from "../agents/test-harness/catalog.js";
import { accountPlanMetadata } from "../canon/account-plan.js";
import { OPENAI_CODEX_REGISTRY_PROVIDER } from "../catalog/register-curated-providers.js";
import { setGlobalPluginLogger } from "../logging/tagged-log.js";

/** The info lines the endpoint logged through the tagged logger. */
const infoLines: string[] = [];

/** A new sink gives the tagged logger a new de-duplication memory, so each case starts clean. */
function captureInfoLines(): void {
  infoLines.length = 0;
  setGlobalPluginLogger({ info: (message: string) => infoLines.push(message), warn: vi.fn(), error: vi.fn() });
}

const mocks = vi.hoisted(() => ({
  applyLocalNoAuthHeaderOverride: vi.fn((model: unknown) => model),
  discoverAuthStorage: vi.fn(() => ({ credentials: true })),
  discoverModels: vi.fn(),
  find: vi.fn(),
  getAll: vi.fn(),
  getApiKeyForModel: vi.fn(),
  getBuiltInApiProvider: vi.fn(),
  resolveModelAuthMode: vi.fn(),
  authStore: undefined as AuthProfileStore | undefined,
  storeLoads: 0,
}));

vi.mock("../agents/agent-paths.js", () => ({
  resolvePlayerOneCodingAgentDir: () => "/test/agent",
}));

vi.mock("../agents/model-auth.js", () => ({
  applyLocalNoAuthHeaderOverride: mocks.applyLocalNoAuthHeaderOverride,
  getApiKeyForModel: mocks.getApiKeyForModel,
  resolveModelAuthMode: mocks.resolveModelAuthMode,
}));

// The account-plan cost seam reads the auth store for a provider whose
// catalogue declares the plan switch; everything else here never reaches it.
vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => {
    mocks.storeLoads += 1;
    return mocks.authStore;
  },
}));

vi.mock("../agents/pi-api-registry.js", () => ({
  getBuiltInApiProvider: mocks.getBuiltInApiProvider,
}));

vi.mock("../agents/pi-model-discovery.js", () => ({
  discoverAuthStorage: mocks.discoverAuthStorage,
  discoverModels: mocks.discoverModels,
}));

// The row's own provider says whether its sign-in may be carried there
// (`carriesSignIn`). Here that is the OpenAI plugin's own rule, called without
// loading the plugin, so the ChatGPT cases below still run the real rule end to end.
vi.mock("../plugins/provider-runtime.js", async (importOriginal) => {
  const { isChatGptSignInConnection } = await import("../../extensions/openai-codex/chatgpt-sign-in.js");
  return {
    ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
    resolveProviderCarriesSignIn: ({ model }: { model: Model<Api> }) => isChatGptSignInConnection(model),
  };
});

function model(provider: string, id: string, api: Api = "openai-completions"): Model<Api> {
  return {
    provider,
    id,
    name: id,
    api,
    baseUrl: "https://provider.example/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

describe("raw protocol model resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.discoverModels.mockResolvedValue({
      find: mocks.find,
      getAll: mocks.getAll,
    });
    mocks.getBuiltInApiProvider.mockImplementation((api: Api) =>
      api === "openai-completions" ? { stream: vi.fn(), streamSimple: vi.fn() } : undefined,
    );
    mocks.resolveModelAuthMode.mockReturnValue("api-key");
    mocks.getApiKeyForModel.mockResolvedValue({
      apiKey: "provider-secret", // secret-scan-ok: test fixture
      source: "test",
      mode: "api-key",
    });
  });

  it("lists only immutable models whose credential can reach their upstream", async () => {
    const callable = model("openai", "gpt-test");
    const pluginApi = model("plugin", "plugin-test", "plugin-api");
    // An OAuth credential on an api whose adapter would put it in `x-api-key`.
    // Still refused after the 2026-09-04 ruling: "any type of connected
    // anthropic account" is about the Anthropic WIRE, not about every provider.
    const oauth = model("anthropic", "claude-test", "openai-completions");
    mocks.getAll.mockReturnValue([callable, pluginApi, oauth]);
    mocks.resolveModelAuthMode.mockImplementation((provider: string) =>
      provider === "anthropic" ? "oauth" : "api-key",
    );
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");

    const listed = await listProtocolProxyModels();

    expect(listed.map((entry) => entry.id)).toEqual(["openai/gpt-test"]);
    expect(mocks.discoverModels).toHaveBeenCalledWith(expect.anything(), "/test/agent", {
      apiProviderResolver: mocks.getBuiltInApiProvider,
      refreshProviderDiscovery: false,
    });
    expect(mocks.getApiKeyForModel).toHaveBeenCalledTimes(1);
    expect(mocks.getApiKeyForModel).toHaveBeenCalledWith(
      expect.objectContaining({ allowProviderPlugins: false, apiKeyOnly: true }),
    );
  });

  it("names chat as the kind of the account it picks, so an automatic account serves before a kept-out one", async () => {
    const callable = model("openai", "gpt-test");
    mocks.find.mockImplementation((provider: string, id: string) =>
      provider === "openai" && id === "gpt-test" ? callable : null,
    );
    const { resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    await expect(resolveProtocolProxyModel({ requested: "openai/gpt-test" })).resolves.toMatchObject({
      id: "openai/gpt-test",
    });
    // One pick: the account order itself narrows to keys before it leaves out the kept-out accounts (model-auth.ts).
    expect(mocks.getApiKeyForModel).toHaveBeenCalledTimes(1);
    expect(mocks.getApiKeyForModel).toHaveBeenCalledWith(
      expect.objectContaining({ routableFor: "chat", apiKeyOnly: true }),
    );
  });

  it("tells its caller when the only account that could serve is used only when picked, and of no other failure", async () => {
    const callable = model("openai", "gpt-test");
    mocks.getAll.mockReturnValue([callable]);
    mocks.find.mockImplementation((provider: string, id: string) =>
      provider === "openai" && id === "gpt-test" ? callable : null,
    );
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");
    const onKeptForPick = vi.fn();

    mocks.getApiKeyForModel.mockRejectedValue(new Error("no key"));
    await expect(listProtocolProxyModels(undefined, { harness: false }, { onKeptForPick })).resolves.toEqual([]);
    await expect(resolveProtocolProxyModel({ requested: "openai/gpt-test", onKeptForPick })).resolves.toBeUndefined();
    expect(onKeptForPick).not.toHaveBeenCalled();

    mocks.getApiKeyForModel.mockRejectedValue(
      new FailoverError("only when picked", {
        reason: "no_usable_account",
        code: "only_when_picked",
        provider: "openai",
      }),
    );
    await expect(listProtocolProxyModels(undefined, { harness: false }, { onKeptForPick })).resolves.toEqual([]);
    expect(onKeptForPick).toHaveBeenCalledTimes(1);
    await expect(resolveProtocolProxyModel({ requested: "openai/gpt-test", onKeptForPick })).resolves.toBeUndefined();
    expect(onKeptForPick).toHaveBeenCalledTimes(2);
  });

  it("excludes ambient credential markers and the loopback test harness", async () => {
    const ambient = model("google-vertex", "gemini-test");
    const harness = model(TEST_HARNESS_PROVIDER_ID, "echo-test");
    mocks.getAll.mockReturnValue([ambient, harness]);
    mocks.find.mockImplementation((provider: string, id: string) =>
      provider === ambient.provider && id === ambient.id
        ? ambient
        : provider === harness.provider && id === harness.id
          ? harness
          : null,
    );
    mocks.getApiKeyForModel.mockResolvedValue({
      apiKey: "gcp-vertex-credentials",
      source: "gcloud adc",
      mode: "api-key",
    });
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    await expect(listProtocolProxyModels()).resolves.toEqual([]);
    await expect(
      resolveProtocolProxyModel({ requested: `${ambient.provider}/${ambient.id}` }),
    ).resolves.toBeUndefined();
    await expect(
      resolveProtocolProxyModel({ requested: `${harness.provider}/${harness.id}` }),
    ).resolves.toBeUndefined();
  });

  it("lists an Anthropic-wire model held by a subscription, and asks for no key", async () => {
    // Any connected Anthropic account serves Anthropic models. RED at the parent commit, where
    // `apiKeyOnly` was passed unconditionally and an oauth mode was refused
    // before the resolver was even called.
    const claude = model("anthropic", "claude-sonnet-4-6", "anthropic-messages");
    mocks.getAll.mockReturnValue([claude]);
    mocks.getBuiltInApiProvider.mockImplementation((api: Api) =>
      api === "anthropic-messages" ? { stream: vi.fn(), streamSimple: vi.fn() } : undefined,
    );
    mocks.resolveModelAuthMode.mockReturnValue("oauth");
    mocks.getApiKeyForModel.mockResolvedValue({
      apiKey: "sk-ant-oat01-subscription", // secret-scan-ok: test fixture
      source: "profile:anthropic-sub",
      mode: "oauth",
    });
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");

    const listed = await listProtocolProxyModels();

    expect(listed.map((entry) => entry.id)).toEqual(["anthropic/claude-sonnet-4-6"]);
    expect(mocks.getApiKeyForModel).toHaveBeenCalledWith(expect.not.objectContaining({ apiKeyOnly: true }));
  });

  it("lists an Anthropic-wire model held by a setup token, and one held by a key", async () => {
    // A mixed instance: three accounts of different kinds, one list.
    const claude = model("anthropic", "claude-sonnet-4-6", "anthropic-messages");
    mocks.getAll.mockReturnValue([claude]);
    mocks.getBuiltInApiProvider.mockImplementation((api: Api) =>
      api === "anthropic-messages" ? { stream: vi.fn(), streamSimple: vi.fn() } : undefined,
    );
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");

    for (const mode of ["token", "mixed", "api-key"]) {
      mocks.resolveModelAuthMode.mockReturnValue(mode);
      mocks.getApiKeyForModel.mockResolvedValue({
        apiKey: "sk-ant-oat01-setup", // secret-scan-ok: test fixture
        source: `profile:${mode}`,
        mode: mode === "mixed" ? "oauth" : mode,
      });
      await expect(listProtocolProxyModels()).resolves.toHaveLength(1);
    }
  });

  it("still refuses an ambient credential on the Anthropic wire", async () => {
    // The control that the widening is about credential KIND, not about
    // skipping the filter: aws-sdk carries no forwardable secret at all, and a
    // marker is an inert placeholder, so neither becomes a listed model.
    const claude = model("anthropic", "claude-sonnet-4-6", "anthropic-messages");
    mocks.getAll.mockReturnValue([claude]);
    mocks.getBuiltInApiProvider.mockImplementation((api: Api) =>
      api === "anthropic-messages" ? { stream: vi.fn(), streamSimple: vi.fn() } : undefined,
    );
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");

    mocks.resolveModelAuthMode.mockReturnValue("aws-sdk");
    mocks.getApiKeyForModel.mockResolvedValue({ source: "aws-sdk default chain", mode: "aws-sdk" });
    await expect(listProtocolProxyModels()).resolves.toEqual([]);

    mocks.resolveModelAuthMode.mockReturnValue("oauth");
    mocks.getApiKeyForModel.mockResolvedValue({ apiKey: "oauth:anthropic", source: "marker", mode: "oauth" });
    await expect(listProtocolProxyModels()).resolves.toEqual([]);
  });

  it("requires an exact qualified provider/model and never falls back", async () => {
    const callable = model("openai", "gpt-test");
    mocks.find.mockImplementation((provider: string, id: string) =>
      provider === "openai" && id === "gpt-test" ? callable : null,
    );
    const { resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    await expect(resolveProtocolProxyModel({ requested: "openai/gpt-test" })).resolves.toMatchObject({
      id: "openai/gpt-test",
      apiKey: "provider-secret",
    });
    for (const requested of [undefined, "", "gpt-test", "agent:main", "openai/missing"]) {
      await expect(resolveProtocolProxyModel({ requested })).resolves.toBeUndefined();
    }

    expect(mocks.find).toHaveBeenCalledWith("openai", "gpt-test");
    expect(mocks.find).toHaveBeenCalledWith("openai", "missing");
    expect(mocks.find).not.toHaveBeenCalledWith("agent:main", expect.anything());
  });

  it("passes the stored provider key only in immutable stream options", async () => {
    const stream = vi.fn(() => ({ result: vi.fn() }) as unknown as AssistantMessageEventStream);
    const resolved = {
      id: "openai/gpt-test",
      model: model("openai", "gpt-test"),
      apiKey: "provider-secret", // secret-scan-ok: test fixture
      stream,
    };
    const context: Context = {
      systemPrompt: "caller system",
      messages: [{ role: "user", content: "caller input", timestamp: 1 }],
    };
    const { runProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    runProtocolProxyModel({
      resolved,
      context,
      options: {
        temperature: 0.2,
        apiKey: "attacker-value", // secret-scan-ok: deliberate runtime boundary fixture
      } as Omit<ProviderStreamOptions, "apiKey">,
    });

    expect(stream).toHaveBeenCalledWith(resolved.model, context, {
      temperature: 0.2,
      apiKey: "provider-secret",
    });
  });
});

/** A ChatGPT access token: a JWT whose auth claim names the account, as ChatGPT issues it. */
function chatGptToken(accountId: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "none" }),
    encode({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
    "sig",
  ].join(".");
}

describe("a ChatGPT subscription serves its Codex rows (operator, 2026-11-11)", () => {
  const CODEX = OPENAI_CODEX_REGISTRY_PROVIDER;
  const SIGN_IN = chatGptToken("acct-operator");

  /** A row on the ChatGPT subscription's connection, as the runtime registers it. */
  function codexRow(overrides: Partial<Model<Api>> = {}): Model<Api> {
    return { ...model(CODEX.id, "gpt-codex-test", CODEX.api), baseUrl: CODEX.baseUrl, ...overrides };
  }

  function serve(rows: Model<Api>[]): void {
    mocks.getAll.mockReturnValue(rows);
    mocks.find.mockImplementation(
      (provider: string, id: string) => rows.find((row) => row.provider === provider && row.id === id) ?? null,
    );
  }

  function signedIn(mode: "oauth" | "token" | "mixed" = "oauth"): void {
    mocks.resolveModelAuthMode.mockReturnValue(mode);
    mocks.getApiKeyForModel.mockResolvedValue({
      apiKey: SIGN_IN,
      source: `profile:${CODEX.id}:default`,
      mode: mode === "mixed" ? "oauth" : mode,
      profileId: `${CODEX.id}:default`,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.discoverModels.mockResolvedValue({ find: mocks.find, getAll: mocks.getAll });
    // Every wire named here has a built-in adapter, so only the credential rule decides.
    mocks.getBuiltInApiProvider.mockImplementation(() => ({ stream: vi.fn(), streamSimple: vi.fn() }));
  });

  it("lists and resolves a Codex row held by a ChatGPT sign-in, asking for no key and naming no account", async () => {
    // RED at the parent commit: the rule was `anthropic-messages` alone, so an
    // oauth mode on any other wire was refused before the resolver was called.
    const row = codexRow();
    serve([row]);
    signedIn();
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    const listed = await listProtocolProxyModels();
    const resolved = await resolveProtocolProxyModel({ requested: `${CODEX.id}/${row.id}` });

    expect(listed.map((entry) => entry.id)).toEqual([`${CODEX.id}/${row.id}`]);
    expect(resolved).toMatchObject({ id: `${CODEX.id}/${row.id}`, apiKey: SIGN_IN });
    expect(mocks.getApiKeyForModel).toHaveBeenCalledWith(expect.not.objectContaining({ apiKeyOnly: true }));
    // The account is the runtime's own choice (its order, cooldowns and
    // refresh, as a chat turn's): the proxy pins no profile and states no
    // preference.
    for (const [call] of mocks.getApiKeyForModel.mock.calls) {
      expect(call).not.toHaveProperty("profileId");
      expect(call).not.toHaveProperty("preferredProfile");
    }
  });

  it("lists the one model an account serves when it is not the provider's first", async () => {
    const routed = (prefix: string, servedModels: string[]) => ({
      type: "api_key" as const,
      provider: CODEX.id,
      key: "router-key", // secret-scan-ok: test fixture
      accountKind: "subscription" as const,
      servedModels,
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix,
        ref: `${prefix}.json`,
        label: prefix,
      },
    });
    const rows = ["gpt-a", "gpt-b", "gpt-c", "gpt-d"].map((id) => codexRow({ id }));
    serve(rows);
    signedIn();
    // As the runtime's own resolver answers: the first account that serves the model asked for, else a refusal.
    mocks.getApiKeyForModel.mockImplementation(async ({ model: asked }: { model: Model<Api> }) => {
      const served = Object.entries(mocks.authStore?.profiles ?? {}).find(([, credential]) =>
        (credential as { servedModels?: string[] }).servedModels?.includes(asked.id),
      );
      if (!served) {
        throw new Error(`No account serves ${asked.id}`);
      }
      return { apiKey: SIGN_IN, source: `profile:${served[0]}`, mode: "oauth", profileId: served[0] };
    });
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");
    const listedBy = async (profiles: Record<string, unknown>) => {
      mocks.authStore = { version: 1, profiles } as AuthProfileStore;
      return (await listProtocolProxyModels(undefined, { harness: true })).map((entry) => [
        entry.model.id,
        entry.profileId,
      ]);
    };

    try {
      expect(await listedBy({ one: routed("one", ["gpt-c"]) })).toEqual([["gpt-c", "one"]]);
      // Each model on an account that serves it, and one question per set of accounts, not per model.
      mocks.getApiKeyForModel.mockClear();
      expect(await listedBy({ one: routed("one", ["gpt-c"]), two: routed("two", ["gpt-a", "gpt-b"]) })).toEqual([
        ["gpt-a", "two"],
        ["gpt-b", "two"],
        ["gpt-c", "one"],
      ]);
      expect(mocks.getApiKeyForModel).toHaveBeenCalledTimes(3);
    } finally {
      mocks.authStore = undefined;
    }
  });

  it("carries a ChatGPT sign-in to the ChatGPT connection and to nothing that resembles it", async () => {
    const hostile: Array<[string, Model<Api>]> = [
      ["the per-token Responses wire", codexRow({ api: "openai-responses", baseUrl: "https://api.openai.com/v1" })],
      ["another host", codexRow({ baseUrl: "https://evil.example/backend-api" })],
      ["a lookalike host", codexRow({ baseUrl: "https://chatgpt.com.evil.example/backend-api" })],
      ["a host under the real one", codexRow({ baseUrl: "https://evil.chatgpt.com/backend-api" })],
      ["plain http", codexRow({ baseUrl: "http://chatgpt.com/backend-api" })],
      ["another port", codexRow({ baseUrl: "https://chatgpt.com:8443/backend-api" })],
      ["no base URL", codexRow({ baseUrl: "" })],
      ["a base URL that does not parse", codexRow({ baseUrl: "chatgpt.com/backend-api" })],
      ["another provider on the Codex wire", codexRow({ provider: "openai" })],
      ["a custom provider on the Codex wire", codexRow({ provider: "custom-codex" })],
    ];
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    for (const [label, row] of hostile) {
      serve([row]);
      for (const mode of ["oauth", "token", "mixed"] as const) {
        signedIn(mode);
        await expect(listProtocolProxyModels(), `${label} (${mode})`).resolves.toEqual([]);
        await expect(
          resolveProtocolProxyModel({ requested: `${row.provider}/${row.id}` }),
          `${label} (${mode})`,
        ).resolves.toBeUndefined();
      }
      // Where the provider reads as key-only, the resolver is asked for keys
      // alone, and a sign-in it hands back anyway is still not carried.
      mocks.resolveModelAuthMode.mockReturnValue("api-key");
      await expect(listProtocolProxyModels(), `${label} (api-key)`).resolves.toEqual([]);
    }
    expect(mocks.getApiKeyForModel).not.toHaveBeenCalledWith(expect.not.objectContaining({ apiKeyOnly: true }));
  });

  it("still refuses a sign-in of every other provider, whatever its wire", async () => {
    const others: Model<Api>[] = [
      model("xai", "grok-test", "openai-completions"),
      model("github-copilot", "copilot-test", "openai-completions"),
      model("openai", "gpt-test", "openai-responses"),
      model("google-gemini-cli", "gemini-test", "google-generative-ai"),
      model("openrouter", "router-test", "openai-completions"),
    ];
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    for (const row of others) {
      serve([row]);
      for (const mode of ["oauth", "token", "mixed"] as const) {
        signedIn(mode);
        await expect(listProtocolProxyModels(), `${row.provider} (${mode})`).resolves.toEqual([]);
        await expect(
          resolveProtocolProxyModel({ requested: `${row.provider}/${row.id}` }),
          `${row.provider} (${mode})`,
        ).resolves.toBeUndefined();
      }
    }
    expect(mocks.getApiKeyForModel).not.toHaveBeenCalled();
  });

  it("decides each wire of a provider on its own, so a sign-in is never listed against a per-token row", async () => {
    // RED with the listing memoised per provider alone: it resolved one
    // credential for the provider's first row and reused it, so the sign-in
    // the subscription row may carry was listed against the per-token row
    // behind it as well.
    const subscription = codexRow();
    const perToken = codexRow({ id: "gpt-per-token", api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
    serve([subscription, perToken]);
    signedIn();
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");

    const listed = await listProtocolProxyModels();

    expect(listed.map((entry) => entry.id)).toEqual([`${CODEX.id}/${subscription.id}`]);
  });

  it("lists a Claude subscription and a ChatGPT subscription side by side, each on its own wire", async () => {
    const claude = model("anthropic", "claude-sonnet-4-6", "anthropic-messages");
    const codex = codexRow();
    serve([claude, codex]);
    mocks.resolveModelAuthMode.mockReturnValue("oauth");
    mocks.getApiKeyForModel.mockImplementation(async ({ model: asked }: { model: Model<Api> }) => ({
      apiKey: asked.provider === "anthropic" ? "sk-ant-oat01-subscription" : SIGN_IN, // secret-scan-ok: test fixture
      source: `profile:${asked.provider}:default`,
      mode: "oauth",
    }));
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");

    const listed = await listProtocolProxyModels();

    expect(listed.map((entry) => [entry.id, entry.apiKey])).toEqual([
      [`anthropic/${claude.id}`, "sk-ant-oat01-subscription"], // secret-scan-ok: test fixture
      [`${CODEX.id}/${codex.id}`, SIGN_IN],
    ]);
  });

  it("leaves a model unavailable when its sign-in cannot be refreshed, as a Claude one is, and tries no other model", async () => {
    // An expired access token is refreshed inside the runtime's own resolver,
    // under its lock; a dead or revoked refresh chain throws there. Either
    // way the endpoint answers "unavailable" for the model asked for and
    // looks no further: there is no fallback to another model on this path.
    const rows = [model("anthropic", "claude-sonnet-4-6", "anthropic-messages"), codexRow()];
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    for (const row of rows) {
      vi.clearAllMocks();
      serve([row]);
      mocks.resolveModelAuthMode.mockReturnValue("oauth");
      mocks.getApiKeyForModel.mockRejectedValue(
        new Error(`OAuth session for ${row.provider} can no longer be refreshed. Reconnect this provider account.`),
      );

      await expect(listProtocolProxyModels(), row.provider).resolves.toEqual([]);
      await expect(
        resolveProtocolProxyModel({ requested: `${row.provider}/${row.id}` }),
        row.provider,
      ).resolves.toBeUndefined();
      expect(mocks.find.mock.calls, row.provider).toEqual([[row.provider, row.id]]);
    }
  });

  it("logs at info, by a stable event name, a sign-in it cannot turn into a credential, without the token, the account or the error text", async () => {
    // RED before the log: the catch returned undefined silently, so a dead
    // sign-in was a 404 for a model that exists, with nothing in the journal.
    const row = codexRow();
    serve([row]);
    mocks.resolveModelAuthMode.mockReturnValue("oauth");
    mocks.getApiKeyForModel.mockRejectedValue(
      Object.assign(new Error(`refresh refused for ${SIGN_IN} acct-operator`), { name: "OAuthRefreshError" }),
    );
    captureInfoLines();
    const { resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    await expect(resolveProtocolProxyModel({ requested: `${CODEX.id}/${row.id}` })).resolves.toBeUndefined();

    expect(infoLines).toEqual([
      `[llm-endpoint] lvl=info evt=llm-endpoint-signin-unusable error=OAuthRefreshError mode=oauth provider=${CODEX.id}`,
    ]);
  });

  it("logs the same unusable sign-in once, however many requests meet it", async () => {
    // RED when it logged per request: a key holder could write one info line
    // per call by asking for a model whose sign-in is dead.
    const row = codexRow();
    serve([row]);
    mocks.resolveModelAuthMode.mockReturnValue("oauth");
    mocks.getApiKeyForModel.mockRejectedValue(new Error("refresh refused"));
    captureInfoLines();
    const { resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    for (let request = 0; request < 20; request++) {
      await resolveProtocolProxyModel({ requested: `${CODEX.id}/${row.id}` });
    }

    expect(infoLines).toHaveLength(1);
  });

  it("logs no sign-in event for a plain-key provider whose key does not resolve", async () => {
    const row = model("openai", "gpt-test");
    serve([row]);
    mocks.resolveModelAuthMode.mockReturnValue("api-key");
    mocks.getApiKeyForModel.mockRejectedValue(new Error("no key"));
    mocks.getBuiltInApiProvider.mockImplementation(() => ({ stream: vi.fn(), streamSimple: vi.fn() }));
    captureInfoLines();
    const { resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    await expect(resolveProtocolProxyModel({ requested: "openai/gpt-test" })).resolves.toBeUndefined();

    expect(infoLines).toEqual([]);
  });

  it("prices a Codex row at zero whatever the registry says, because every ChatGPT account is on a plan", async () => {
    // The shipped catalogue's `account.plan: "always"` for this provider, read
    // through the seam every turn uses (agents/account-plan-cost.ts).
    const row = codexRow({ cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } });
    serve([row]);
    signedIn();
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    const resolved = await resolveProtocolProxyModel({ requested: `${CODEX.id}/${row.id}` });
    const [listed] = await listProtocolProxyModels();

    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    expect(resolved?.model.cost).toEqual(zero);
    expect(listed?.model.cost).toEqual(zero);
  });
});

describe("the proxy prices an account on a plan at zero", () => {
  useFixtureCatalogue();

  const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const LISTED = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.discoverModels.mockResolvedValue({ find: mocks.find, getAll: mocks.getAll });
    mocks.getBuiltInApiProvider.mockImplementation((api: Api) =>
      api === "openai-completions" ? { stream: vi.fn(), streamSimple: vi.fn() } : undefined,
    );
    mocks.resolveModelAuthMode.mockReturnValue("api-key");
  });

  it("hands the upstream call a zero-cost model when the resolved account is on a plan, and the listed one otherwise", async () => {
    // The fixture's priced provider with the plan switch.
    const plan = fixtureModel("plan-priced");
    const planModel = { ...model(plan.provider, plan.id), cost: { ...LISTED } };
    mocks.getAll.mockReturnValue([planModel]);
    mocks.find.mockImplementation((provider: string, id: string) =>
      provider === plan.provider && id === plan.id ? planModel : null,
    );
    mocks.authStore = {
      version: 1,
      profiles: {
        [`${plan.provider}:flat`]: { type: "api_key", provider: plan.provider, metadata: accountPlanMetadata(true) },
        [`${plan.provider}:metered`]: {
          type: "api_key",
          provider: plan.provider,
          metadata: accountPlanMetadata(false),
        },
      } as AuthProfileStore["profiles"],
    };
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");

    for (const [account, cost] of [
      ["flat", ZERO],
      ["metered", LISTED],
    ] as const) {
      mocks.getApiKeyForModel.mockResolvedValue({
        apiKey: "provider-secret", // secret-scan-ok: test fixture
        source: `profile:${plan.provider}:${account}`,
        mode: "api-key",
        profileId: `${plan.provider}:${account}`,
      });
      const resolved = await resolveProtocolProxyModel({ requested: `${plan.provider}/${plan.id}` });
      expect(resolved?.model.cost, account).toEqual(cost);
      const listed = await listProtocolProxyModels();
      expect(
        listed.map((entry) => entry.model.cost),
        account,
      ).toEqual([cost]);
    }
    // The registry's own row is never changed: the next resolution starts from the listed price.
    expect(planModel.cost).toEqual(LISTED);
  });
  // T-1480b818ebe6: the strict Anthropic endpoint lists the models on every request, and the plan check read the
  // auth store (a clone plus a file read on the gateway) once per row. It reads it once per list now, and every row
  // is priced exactly as the per-row read priced it.
  it("reads the auth store once per list, and prices every row exactly as a read per row did", async () => {
    const plan = fixtureModel("plan-priced");
    const rows = Array.from({ length: 12 }, (_, i) => ({
      ...model(plan.provider, `${plan.id}-v${i}`),
      cost: { ...LISTED },
    }));
    mocks.getAll.mockReturnValue(rows);
    mocks.authStore = {
      version: 1,
      profiles: {
        [`${plan.provider}:flat`]: { type: "api_key", provider: plan.provider, metadata: accountPlanMetadata(true) },
        [`${plan.provider}:metered`]: {
          type: "api_key",
          provider: plan.provider,
          metadata: accountPlanMetadata(false),
        },
      } as AuthProfileStore["profiles"],
    };
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");
    const { applyAccountPlanCost } = await import("../agents/account-plan-cost.js");
    for (const account of ["flat", "metered"] as const) {
      const auth = {
        apiKey: "provider-secret", // secret-scan-ok: test fixture
        source: `profile:${plan.provider}:${account}`,
        mode: "api-key" as const,
        profileId: `${plan.provider}:${account}`,
      };
      mocks.getApiKeyForModel.mockResolvedValue(auth);
      // Before: each row priced on its own read of the store.
      mocks.storeLoads = 0;
      const perRow = rows.map((row) => applyAccountPlanCost(row, auth, { agentDir: "/test/agent" }));
      expect(mocks.storeLoads, account).toBe(rows.length);
      // Now: one read for which accounts serve which row, and one for the prices.
      mocks.storeLoads = 0;
      const listed = await listProtocolProxyModels();
      expect(mocks.storeLoads, account).toBe(2);
      const byId = new Map(listed.map((entry) => [entry.model.id, entry.model]));
      expect(JSON.stringify(rows.map((row) => byId.get(row.id))), account).toBe(JSON.stringify(perRow));
    }
  });

  // Review of #699 (P3): a new wire's resolution awaits, and the store can change meanwhile. A row priced after that
  // await reads the store again, as a read per row did, rather than the copy taken before it.
  it("reads the store again after a new wire's resolution, so a row after it is priced on the store as it is then", async () => {
    const plan = fixtureModel("plan-priced");
    // A provider with no curated billing facts: the owner sets its billing, so its rows read the store too.
    const router = "router-fixture";
    const before = { ...model(plan.provider, `${plan.id}-a`), cost: { ...LISTED } };
    const routed = { ...model(router, "routed-model"), cost: { ...LISTED } };
    const after = { ...model(plan.provider, `${plan.id}-b`), cost: { ...LISTED } };
    mocks.getAll.mockReturnValue([before, routed, after]);
    const storeWith = (onPlan: boolean): AuthProfileStore => ({
      version: 1,
      profiles: {
        [`${plan.provider}:main`]: { type: "api_key", provider: plan.provider, metadata: accountPlanMetadata(onPlan) },
        [`${router}:key`]: { type: "api_key", provider: router },
      } as AuthProfileStore["profiles"],
    });
    mocks.authStore = storeWith(true);
    mocks.getApiKeyForModel.mockImplementation(async ({ model: asked }: { model: Model<Api> }) => {
      if (asked.provider === router) {
        // The operator takes the account off its plan while this wire's resolution awaits.
        mocks.authStore = storeWith(false);
        return { apiKey: "router-secret", source: "test", mode: "api-key", profileId: `${router}:key` }; // secret-scan-ok: test fixture
      }
      return { apiKey: "plan-secret", source: "test", mode: "api-key", profileId: `${plan.provider}:main` }; // secret-scan-ok: test fixture
    });
    const { listProtocolProxyModels } = await import("./protocol-proxy-inference.js");

    mocks.storeLoads = 0;
    const listed = await listProtocolProxyModels();
    const costOf = (id: string) => listed.find((entry) => entry.model.id === id)?.model.cost;

    expect(costOf(before.id)).toEqual(ZERO);
    expect(costOf(after.id)).toEqual(LISTED);
    // One read for which accounts serve which row, one before the new wire, one after it: still not one per row.
    expect(mocks.storeLoads).toBe(3);
  });
});
