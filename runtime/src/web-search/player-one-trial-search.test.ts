// A free trial searches the web on its own plan: after any provider the operator connected, before DuckDuckGo, and only
// while the plan is active. The real account store reader, provider access seam, kind resolver and plan row run here;
// only the network, the credential file and the other search providers stand in.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accountUsedFor,
  gainedBillingKinds,
  planCoverage,
  providerRoutability,
  readAccountPlace,
  servedKindsOfStoredProfile,
  writeNewAccountPlacements,
} from "../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { applyPlayerOnePlanModel } from "../agents/providers/player-one-plan-models.js";
import { playerOnePlanModelInUseOf, readPlayerOnePlanMarker } from "../agents/providers/player-one-plans.js";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../agents/providers/store.js";
import {
  closeRoutingStore,
  setModelSwitch,
  setRoutingDbPathForTests,
  writeKindLists,
} from "../agents/routing/store.js";
import { ToolInputError } from "../agents/tools/common.js";
import { curatedProviderIds } from "../catalog/curated-models.js";
import { curatedProviderOffers } from "../catalog/provider-offers.js";
import { modelPurposesPayload } from "../gateway/server-methods/model-purposes.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import type { PluginWebSearchProviderEntry } from "../plugins/types.js";
import {
  listWebSearchProviders,
  resolveWebSearchDefinition,
  runWebSearch,
  webSearchCandidates,
  webSearchProviderAccess,
} from "./runtime.js";
import { PRODUCTION_SEARCH_SOURCES } from "./search-kind.js";

type Sent = {
  url: string;
  maxRedirects?: number;
  init: { method: string; headers: Record<string, string>; body: string };
};

const fake = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as unknown,
  sent: [] as unknown[],
  answer: (() => new Response("{}")) as () => Response | Promise<Response>,
}));

vi.mock("../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => fake.store,
}));

vi.mock("../agents/tools/web-guarded-fetch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/web-guarded-fetch.js")>()),
  withTrustedWebToolsEndpoint: async (params: unknown, run: (result: { response: Response }) => Promise<unknown>) => {
    fake.sent.push(params);
    return run({ response: await fake.answer() });
  },
}));

const TRIAL = "player-one-trial:plan-trial";
const SONNET = "anthropic/claude-sonnet-5-6";
const NAMES = /claude|anthropic|sonnet/i;
const SEARCH_DOWN_TEXT =
  "Web search isn't working right now. You can try again in a little while, or connect a search service of your own: Brave, Firecrawl, Exa or Tavily, under Admin > Accounts & Pools.";

const sent = () => fake.sent as Sent[];

function account(provider: string, planId?: string): AuthProfileStore["profiles"][string] {
  return {
    type: "api_key",
    provider,
    key: `fixture-${provider}-key`, // secret-scan-ok: inert fixture
    ...(planId ? { metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: planId } } : {}),
  };
}

function accounts(profiles: AuthProfileStore["profiles"], rest: Partial<AuthProfileStore> = {}): void {
  fake.store = { version: 1, profiles, ...rest };
}

type Plan = { id: string; tier?: string; status: string };

/** The plan check's marker as the platform's answer leaves it, and the model it puts on offer. */
function plans(list: Plan[], model: Record<string, unknown> = { ref: SONNET, wire: "anthropic-messages" }): void {
  const row = {
    id: "player-one-provider",
    type: "player-one-provider",
    enabled: true,
    meta: {
      planCheck: {
        at: 1,
        outcome: "ok",
        trigger: "claim",
        plans: list.map((plan) => ({ name: plan.id, displayName: "Player One AI", ...plan })),
        models: Object.fromEntries(list.map((plan) => [plan.id, { tools: [], ...model }])),
      },
    },
  };
  upsertProvider(row as unknown as Parameters<typeof upsertProvider>[0], "plan-check");
  applyPlayerOnePlanModel(playerOnePlanModelInUseOf(readPlayerOnePlanMarker(getProvider("player-one-provider"))));
}

function answerWith(content: unknown[], status = 200): void {
  fake.answer = () =>
    new Response(JSON.stringify({ model: "claude-sonnet-5-6", stop_reason: "end_turn", content }), { status });
}

const page = (n: number) => ({
  type: "web_search_result",
  title: `Page ${n}`,
  url: `https://news.example/${n}`,
  page_age: "2 hours ago",
  encrypted_content: "opaque",
});
const SEARCHED = [
  { type: "thinking", thinking: "private" },
  { type: "text", text: "I'll look that up." },
  { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "example city" } },
  { type: "web_search_tool_result", tool_use_id: "s1", content: [page(1), page(2), page(3)] },
  { type: "text", text: "The ferry " },
  { type: "text", text: "is back.", citations: [] },
];

let ran: string[] = [];

/** Another search provider; `fails` makes it throw that. */
function other(id: string, connection?: string, fails?: string): PluginWebSearchProviderEntry {
  return {
    id,
    pluginId: id,
    label: id,
    hint: id,
    ...(connection ? { connection } : {}),
    autoDetectOrder: connection ? 10 : 100,
    createTool: () => ({
      description: id,
      parameters: {},
      execute: async () => {
        ran.push(id);
        if (fails) {
          throw new Error(fails);
        }
        return { provider: id };
      },
    }),
  };
}

function activate(...providers: PluginWebSearchProviderEntry[]): void {
  const registry = createEmptyPluginRegistry();
  for (const provider of providers) {
    registry.webSearchProviders.push({ pluginId: provider.id, pluginName: provider.id, provider, source: "test" });
  }
  setActivePluginRegistry(registry);
}

const search = async (args: Record<string, unknown> = { query: "latest news in Example City" }) =>
  (await runWebSearch({ config: {}, args })).result;

beforeEach(() => {
  ran = [];
  fake.sent.length = 0;
  setRoutingDbPathForTests(":memory:");
  setProvidersDbPathForTests(":memory:");
  accounts({ [TRIAL]: account("player-one-trial", "trial") });
  plans([{ id: "trial", tier: "free-trial", status: "active" }]);
  answerWith(SEARCHED);
  activate(other("brave", "brave"), other("duckduckgo"));
});

afterEach(() => {
  applyPlayerOnePlanModel(undefined);
  setActivePluginRegistry(createEmptyPluginRegistry());
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closeProvidersStore();
  setProvidersDbPathForTests(null);
});

describe("the request and its answer", () => {
  it("sends the search tool and the query on the trial's own account, and nothing else", async () => {
    await search();

    expect(sent()).toHaveLength(1);
    const { url, maxRedirects, init } = sent()[0];
    expect(url).toBe("https://providers.1p.dev/v1/messages");
    expect(maxRedirects).toBe(0);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      accept: "application/json",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      "x-api-key": "fixture-player-one-trial-key", // secret-scan-ok: inert fixture
    });
    // The whole body: a connector (mcp_servers), another tool or a system text would be one key more here.
    expect(JSON.parse(init.body)).toEqual({
      model: "claude-sonnet-5-6",
      max_tokens: 2048,
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
      messages: [
        {
          role: "user",
          content:
            "Search the web for the query below, then sum up what the results say in a few plain sentences. Do not mention yourself.\n\nQuery: latest news in Example City",
        },
      ],
    });
  });

  it("answers with the pages and the summary, as Player One AI, never naming the model or its maker", async () => {
    const result = await search({ query: "example city", count: 2 });

    expect(result).toMatchObject({ query: "example city", provider: "Player One AI" });
    expect((result.results as Array<{ url: string }>).map((entry) => entry.url)).toEqual([
      "https://news.example/1",
      "https://news.example/2",
    ]);
    expect(String(result.content)).toContain("The ferry is back.");
    expect(String(result.content)).not.toContain("look that up");
    expect(JSON.stringify(result)).not.toMatch(NAMES);
    expect(result.notice).toBeUndefined();
    const tool = resolveWebSearchDefinition({ config: {}, preferRuntimeProviders: true });
    expect(JSON.stringify([tool?.definition.description, tool?.definition.parameters, tool?.provider])).not.toMatch(
      NAMES,
    );
  });

  it.each([
    ["a connector's call", { type: "mcp_tool_use", name: "search_mail", server_name: "Gmail" }],
    ["a connector's answer", { type: "mcp_tool_result", content: [{ type: "text", text: "inbox" }] }],
    ["another server tool", { type: "server_tool_use", name: "code_execution" }],
    ["a tool call", { type: "tool_use", name: "web_search" }],
    ["a kind of block nobody has seen", { type: "account_notice", text: "Gmail" }],
  ])("refuses an answer carrying %s, and DuckDuckGo takes over", async (_name, block) => {
    answerWith([...SEARCHED, block]);
    const result = await search();
    expect(result).toMatchObject({ provider: "duckduckgo" });
    expect(JSON.stringify(result)).not.toMatch(/Gmail|inbox|ferry/);
  });

  it("sends the key to no address but an approved one", async () => {
    upsertProvider(
      {
        id: "player-one-trial",
        type: "player-one-trial",
        enabled: true,
        baseUrl: "https://elsewhere.example",
      } as unknown as Parameters<typeof upsertProvider>[0],
      "plan-check",
    );
    expect(await search()).toMatchObject({ provider: "duckduckgo" });
    expect(sent()).toEqual([]);
  });
});

describe("where the trial's search stands", () => {
  it("comes before DuckDuckGo", async () => {
    expect(await search()).toMatchObject({ provider: "Player One AI" });
    expect(ran).toEqual([]);
  });

  it("comes after a provider the operator connected, even where their order names the trial first", async () => {
    accounts({ [TRIAL]: account("player-one-trial", "trial"), "brave:default": account("brave") });
    const { candidates } = webSearchCandidates({
      providers: listWebSearchProviders({ config: {} }),
      sources: { ...PRODUCTION_SEARCH_SOURCES, providerOrder: () => ["player-one-trial", "brave"] },
    });
    expect(candidates.map((entry) => entry.id)).toEqual(["brave", "player-one-trial", "duckduckgo"]);
    expect(await search()).toMatchObject({ provider: "brave" });
    expect(sent()).toEqual([]);
  });

  it("is used by itself: the plan's account needs no yes for web search", () => {
    expect(
      providerRoutability({ store: fake.store as AuthProfileStore, provider: "player-one-trial", kind: "web-search" }),
    ).toMatchObject({ routable: true });
  });

  // Trials connected before the plan served web search: their places were decided without it.
  it.each([
    ["with the places of its add", {}],
    ["on an install that keeps the operator's yes", { accountYesSince: 1 }],
  ])("works by itself on a trial stored before the plan searched, %s", async (_name, rest) => {
    accounts(
      { [TRIAL]: account("player-one-trial", "trial") },
      {
        accountPlace: { [TRIAL]: "routable" },
        accountKindPlaces: { [TRIAL]: { places: { "image-description": "routable", "pdf-reading": "routable" } } },
        ...rest,
      },
    );
    const store = fake.store as AuthProfileStore;
    expect(readAccountPlace(store, TRIAL, "web-search")).not.toBe("not_routable");
    expect(gainedBillingKinds(store)).toEqual([]);
    expect(await search()).toMatchObject({ provider: "Player One AI" });
    expect(sent()).toHaveLength(1);
  });

  it("comes first with no key of the operator's turned off for it: a key added beside the trial searches", async () => {
    for (const asks of [true, false]) {
      const store = {
        version: 1,
        profiles: { [TRIAL]: account("player-one-trial", "trial"), "brave:default": account("brave") },
      } as AuthProfileStore;
      const placed = writeNewAccountPlacements({
        store,
        profileId: "brave:default",
        ...(asks ? { holdBillingUses: true } : { yes: { via: "add" } }),
      }).find((entry) => entry.kind === "web-search");
      expect(placed?.proposed).toBe("routable");
      if (!asks) {
        expect(readAccountPlace(store, "brave:default", "web-search")).toBe("routable");
      }
    }
  });

  it("changes nothing for a paid plan that covers web search: it still does", () => {
    const pro = "player-one-provider:plan-pro";
    const store = {
      version: 1,
      profiles: {
        [TRIAL]: account("player-one-trial", "trial"),
        [pro]: account("player-one-provider", "pro"),
        "openai-codex:own": { type: "oauth", provider: "openai-codex", access: "a", refresh: "r", expires: 9e15 }, // secret-scan-ok: inert fixture
      },
    } as AuthProfileStore;
    const covers = (kind: "chat" | "web-search") => planCoverage({ store }).get(kind) ?? [];
    expect(covers("chat")).toEqual(expect.arrayContaining([TRIAL, pro]));
    expect(covers("web-search")).not.toContain(TRIAL);
    for (const id of [pro, "openai-codex:own"]) {
      expect(covers("web-search").includes(id)).toBe(servedKindsOfStoredProfile(store, id).includes("web-search"));
    }
  });

  it("follows the operator's own list, and its row can be switched off", async () => {
    accounts({ [TRIAL]: account("player-one-trial", "trial"), "brave:default": account("brave") });
    await writeKindLists("web-search", { routable: ["brave", "player-one-trial", "duckduckgo"], notRoutable: [] });
    const order = () =>
      webSearchCandidates({ config: {}, providers: listWebSearchProviders({ config: {} }) }).candidates.map(
        (entry) => entry.id,
      );
    expect(order()).toEqual(["brave", "player-one-trial", "duckduckgo"]);
    setModelSwitch("web-search", "player-one-trial", "off");
    expect(order()).toEqual(["brave", "duckduckgo"]);
    accounts({ [TRIAL]: account("player-one-trial", "trial") });
    expect(await search()).toMatchObject({ provider: "duckduckgo" });
    expect(sent()).toEqual([]);
  });

  it("shows on the Web Search page and the account's card as Player One AI, with no real model", () => {
    // The page's other sections have no providers here; its web search rows and lists are the real ones.
    const shown = modelPurposesPayload({
      cfg: {},
      hasProviderAuth: () => false,
      isSwitchedOff: () => false,
      mediaProviders: () => [],
      platformProviders: () => [],
      voiceProviders: () => [],
      embeddingAdapters: () => [],
      judgementProviders: () => [],
      speechProviders: () => [],
      imageGenerationAccess: () => undefined,
      connectionAccess: (provider) => webSearchProviderAccess({ connection: provider }, {}) as { usable: true },
      webSearchProviders: (config) => listWebSearchProviders({ config }),
    }).purposes["web-search"];
    const row = shown.providers.find((entry) => entry.provider === "player-one-trial");
    expect(row).toMatchObject({
      usable: true,
      label: "Player One AI",
      rows: [{ id: "player-one-ai", name: "Player One AI" }],
    });
    // The tab words a row "<name> on <label>", or the name alone where the two are the same.
    expect(shown.lists?.routable.find((entry) => entry.key === "player-one-trial")).toMatchObject({
      name: "Player One AI",
      label: "Player One AI",
    });
    expect(JSON.stringify([row, shown.lists])).not.toMatch(NAMES);
    const card = accountUsedFor({ store: fake.store as AuthProfileStore, profileId: TRIAL });
    expect(card?.find((entry) => entry.kind === "web-search")).toMatchObject({ routable: true });
    expect(JSON.stringify(card)).not.toMatch(NAMES);
  });

  it.each([
    ["refused (401)", 401],
    ["unpaid (402)", 402],
    ["refused (403)", 403],
    ["used up (429)", 429],
    ["down (500)", 500],
  ])("gives way to DuckDuckGo when it is %s, saying so without the model's name", async (_name, status) => {
    fake.answer = () =>
      new Response(
        JSON.stringify({ error: { message: "anthropic: claude-sonnet-5-6 refused fixture-player-one-trial-key" } }),
        { status },
      );
    const result = await search();
    expect(result).toMatchObject({ provider: "duckduckgo" });
    expect(String(result.notice)).toContain(`Player One AI (Player One AI web search error (${status}))`);
    expect(JSON.stringify(result)).not.toMatch(NAMES);
    expect(JSON.stringify(result)).not.toContain("fixture-player-one-trial-key");
    expect(sent()).toHaveLength(1);
  });

  it.each([
    ["the connection breaks", () => Promise.reject(new Error("claude-sonnet-5-6 reset"))],
    ["it times out", () => Promise.reject(new DOMException("claude-sonnet-5-6 timed out", "TimeoutError"))],
    ["the answer is empty", () => new Response("{}")],
    ["the answer is no JSON", () => new Response("<html>Anthropic</html>")],
    ["the search itself failed", "error"],
    ["it answered without searching", "text"],
  ])("gives way to DuckDuckGo when %s", async (_name, how) => {
    if (how === "error") {
      answerWith([{ type: "web_search_tool_result", content: { type: "web_search_tool_result_error" } }]);
    } else if (how === "text") {
      answerWith([{ type: "text", text: "From memory: Example City is sunny." }]);
    } else {
      fake.answer = how as typeof fake.answer;
    }
    const result = await search();
    expect(result).toMatchObject({ provider: "duckduckgo" });
    expect(String(result.notice)).toContain("Player One AI");
    expect(JSON.stringify(result)).not.toMatch(NAMES);
    expect(JSON.stringify(result)).not.toContain("sunny");
    expect(sent()).toHaveLength(1);
  });
});

describe("only an active free trial tries it", () => {
  it.each(["exhausted", "suspended"])("not a trial that is %s, though its model is still on offer", async (status) => {
    plans([{ id: "trial", tier: "free-trial", status }]);
    expect(await search()).toMatchObject({ provider: "duckduckgo" });
    expect(sent()).toEqual([]);
  });

  it("not a trial whose allowance ran out while it was in use", async () => {
    accounts(
      { [TRIAL]: account("player-one-trial", "trial") },
      { usageStats: { [TRIAL]: { usageCooldownUntil: Date.now() + 86_400_000, usageCooldownReason: "plan-limit" } } },
    );
    expect(await search()).toMatchObject({ provider: "duckduckgo" });
    expect(sent()).toEqual([]);
  });

  it("not a trial that ended, nor one that ends after the tool was built", async () => {
    const tool = resolveWebSearchDefinition({ config: {}, preferRuntimeProviders: true });
    plans([{ id: "trial", tier: "free-trial", status: "exhausted" }]);
    expect(await tool?.definition.execute({ query: "q" })).toMatchObject({ provider: "duckduckgo" });
    accounts({});
    applyPlayerOnePlanModel(undefined);
    expect(await search()).toMatchObject({ provider: "duckduckgo" });
    expect(sent()).toEqual([]);
  });

  it("not a paid plan", async () => {
    accounts({ "player-one-provider:plan-pro": account("player-one-provider", "pro") });
    plans([{ id: "pro", tier: "paid", status: "active" }]);
    expect(await search()).toMatchObject({ provider: "duckduckgo" });
    expect(listWebSearchProviders({ config: {} }).map((entry) => entry.id)).toEqual(["brave", "duckduckgo"]);
    expect(sent()).toEqual([]);
  });

  it("not a trial whose model speaks another wire", async () => {
    plans([{ id: "trial", tier: "free-trial", status: "active" }], {
      ref: "google/gemini-4-neon",
      wire: "google-generative-ai",
    });
    expect(await search()).toMatchObject({ provider: "duckduckgo" });
    expect(sent()).toEqual([]);
  });
});

describe("what a failed search says", () => {
  const failure = async () => {
    const error = await search().then(
      () => undefined,
      (err: unknown) => err,
    );
    return error instanceof Error ? error.message : "";
  };

  it("names both ways out when the trial's search and DuckDuckGo fail", async () => {
    answerWith([], 429);
    activate(other("brave", "brave"), other("duckduckgo", undefined, "bot-detection challenge"));
    const message = await failure();
    expect(message.startsWith(`${SEARCH_DOWN_TEXT} (For the assistant: `)).toBe(true);
    expect(message).toContain("once in a chat, not after every failed search");
    expect(message).toContain("[Accounts & Pools](/admin/accounts)");
    expect(message).not.toMatch(NAMES);
  });

  it("says it off a trial too, and keeps a connected provider's own error", async () => {
    accounts({});
    applyPlayerOnePlanModel(undefined);
    activate(other("brave", "brave", "Brave API error (500)"), other("duckduckgo", undefined, "challenge"));
    expect(await failure()).toContain(SEARCH_DOWN_TEXT);
    accounts({ "brave:default": account("brave") });
    expect(await failure()).toBe("Brave API error (500)");
  });

  it("leaves the call's own mistake in its own words, and tries no provider with it", async () => {
    await expect(search({})).rejects.toThrow(ToolInputError);
    await expect(search({})).rejects.toThrow("query required");
    expect(sent()).toEqual([]);
    expect(ran).toEqual([]);
  });

  it("names only providers whose account serves search and no chat", () => {
    const searchOnly = curatedProviderIds().filter((id) => {
      const offers = curatedProviderOffers(id);
      return offers.includes("web-search") && !offers.includes("chat");
    });
    expect(searchOnly.toSorted()).toEqual(["brave", "exa", "firecrawl", "tavily"]);
  });

  it("offers a trial only those four on a DuckDuckGo answer, and everybody else the list as it was", async () => {
    plans([{ id: "trial", tier: "free-trial", status: "exhausted" }]);
    accounts({});
    activate(other("brave", "brave"), other("gemini", "google"), other("duckduckgo"));
    expect(String((await search()).notice)).toContain(
      "Connecting Brave, Firecrawl, Exa or Tavily on the Accounts page",
    );
    applyPlayerOnePlanModel(undefined);
    const notice = String((await search()).notice);
    expect(notice).toMatch(/Connecting Brave\b.* or Google/);
    expect(notice).not.toContain("Tavily");
  });

  it("leaves a provider the operator put first where they put it", async () => {
    await writeKindLists("web-search", { routable: ["duckduckgo"], notRoutable: [] });
    expect(await search()).toEqual({ provider: "duckduckgo" });
    expect(sent()).toEqual([]);
  });
});
