/** @vitest-environment jsdom */

/**
 * The provider panel's tiles start with the accounts of the pool in force: the chat's on screen, else the project's,
 * else the Default Pool. While nobody can say which pool that is, the tiles keep the order they had.
 */
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountPool } from "@/gateway/accountPools";
import { NO_POOL_CONTEXT, type ActivePoolInfo, type PoolContext } from "@/gateway/poolContext";

const chat = vi.hoisted(() => ({ model: null as unknown, onHarness: false, agents: [] as unknown[] }));
vi.mock("@/contexts/ChatModelContext", () => ({ useChatModelOptional: () => chat.model }));
vi.mock("@/lib/harness-chat", () => ({ useIsHarnessChat: () => chat.onHarness }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => chat.agents }));

import { ChatPoolOnScreen, chatPoolInForce } from "@/components/pools/ChatPoolOnScreen";
import {
  buildHeaderChips,
  sortHeaderChipsByProviderOrder,
  type HeaderChip,
} from "@/components/shell/provider-status/header-chips";
import { orderChipsActiveFirst, tileOrderParts } from "@/components/shell/provider-status/tile-order";
import { headerChipTileState } from "@/components/shell/provider-status/tile-state";
import { poolTileOrder, useHeldPoolTileOrder, type PoolTileOrder } from "@/components/shell/provider-status/usePoolTileOrder";
import type { ProviderAccountsMap } from "@/gateway/providerAccounts";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { useChatPoolOnScreen } from "@/lib/chat-pool-on-screen";

const pool = (id: string, accountOrder: string[], rest: Partial<AccountPool> = {}): AccountPool => ({
  id,
  name: id,
  isDefault: id === "default",
  accountOrder,
  strategy: { kind: "inherit" },
  accountCount: accountOrder.length,
  ...rest,
});
const POOLS = [
  pool("default", ["claude:work", "chatgpt:work"]),
  pool("local", ["claude:local", "ollama:local"], {
    harnessSignIns: [{ profileId: "agy:pc", provider: "antigravity", nodeId: "pc", status: "signed-in", available: true }],
  }),
];
const LOCAL = ["claude:local", "ollama:local", "agy:pc"];
const base = { pools: POOLS, defaultPoolId: "default", chat: null, projectId: undefined, projects: [] };

const context = (active: Partial<ActivePoolInfo>): PoolContext => ({
  ...NO_POOL_CONTEXT,
  activePool: { id: "local", name: "Local", source: "session_explicit", exists: true, payerSummary: null, inheritedFallback: null, ...active },
});
const facts = (poolContext: PoolContext, rest: Record<string, unknown> = {}) => ({ poolContext, poolDraft: null, runOn: null, ...rest });
/** A started chat on Arc, unless said otherwise. */
const at = (place: Partial<Parameters<typeof chatPoolInForce>[1]> = {}) => ({ started: true, onHarness: false, agentKind: "embedded" as const, ...place });
const policy = (projectId: string) => ({ projectId, projectName: null, defaultPoolId: null, allowedPools: [], effectiveAllowedPools: [] });

afterEach(() => {
  cleanup();
  Object.assign(chat, { model: null, onHarness: false, agents: [] });
});

describe("which pool's accounts the tiles start with", () => {
  it("is the open chat's own pool, its sign-ins last, whatever the project says", () => {
    const order = poolTileOrder({ ...base, chat: { chat: "c1", poolId: "local" }, projectId: "p", projects: [{ id: "p", defaultPoolId: "default" }] });
    expect(order).toEqual({ place: "chat:c1", known: true, profileIds: LOCAL });
  });

  it("is the project's without a chat: its default pool, else the first it allows, else the Default Pool", () => {
    const of = (project: { defaultPoolId?: string; allowedPools?: string[] }) =>
      poolTileOrder({ ...base, projectId: "p", projects: [{ id: "p", ...project }] }).profileIds;
    expect(of({ defaultPoolId: "local", allowedPools: ["default"] })).toEqual(LOCAL);
    expect(of({ allowedPools: ["local", "default"] })).toEqual(LOCAL);
    expect(of({})).toEqual(["claude:work", "chatgpt:work"]);
  });

  it("is the Default Pool with neither", () => {
    expect(poolTileOrder(base).profileIds).toEqual(["claude:work", "chatgpt:work"]);
  });

  it("is none while the pool isn't known, was deleted, or can't be read", () => {
    const none = [
      poolTileOrder({ ...base, chat: { chat: "c1", poolId: null } }),
      poolTileOrder({ ...base, chat: { chat: "c1", poolId: "gone" } }),
      poolTileOrder({ ...base, pools: [] }),
      poolTileOrder({ ...base, projectId: "p" }),
      poolTileOrder({ ...base, projectId: "p", projects: [{ id: "p", defaultPoolId: "local", allowedPoolsUnreadable: true }] }),
    ];
    for (const order of none) expect(order).toMatchObject({ known: false, profileIds: [] });
  });
});

describe("the order of the tiles", () => {
  const chip = (key: string): HeaderChip => ({ key, profileId: key, family: "Claude", provider: null, percents: [], max: 0, tokenUsage: null, account: null });
  const chips = ["work", "busy", "local-1", "local-2"].map(chip);
  const parts = { work: 0, busy: 0, "local-1": 2, "local-2": 0 } as const;
  const keys = (order?: string[]) => orderChipsActiveFirst(chips, parts, order).map((each) => each.key);

  it("puts the pool's accounts first, those in use ahead in each group", () => {
    expect(keys(["local-1", "local-2"])).toEqual(["local-2", "local-1", "work", "busy"]);
    expect(keys(["busy", "work"])).toEqual(["busy", "work", "local-2", "local-1"]);
  });

  it("counts a paired computer's sign-in as its pool's account", () => {
    const usage = { provider: "antigravity", displayName: "Google", profileId: "agy:pc", windows: [] };
    const signIn = { harness: "antigravity", nodeId: "pc", computerName: "pc", agentIds: [], status: "signed-in" as const };
    const tile: HeaderChip = { ...chip("antigravity:pc"), profileId: undefined, provider: { ...usage, signIn } };
    const order = orderChipsActiveFirst([...chips, tile], { ...parts, "antigravity:pc": 0 }, ["local-2", "agy:pc"]);
    expect(order.map((each) => each.key)).toEqual(["local-2", "antigravity:pc", "work", "busy", "local-1"]);
  });

  it("goes by an account's first place in the pool", () => {
    expect(keys(["busy", "work", "busy"]).slice(0, 2)).toEqual(["busy", "work"]);
  });

  it("is as it was with no pool", () => {
    expect(keys()).toEqual(["work", "busy", "local-2", "local-1"]);
  });
});

describe("pool order for tiles without a single profileId", () => {
  const NOW = Date.UTC(2026, 11, 30, 8, 0, 0);

  function rankChips(
    accounts: ProviderAccountsMap,
    poolOrder: string[],
    defaultPoolOrder: string[] = [],
    providers: ProviderUsageSnapshot[] = [],
  ) {
    const built = buildHeaderChips({ providers, accounts, now: NOW });
    const usual = sortHeaderChipsByProviderOrder(built, [], accounts.accountOrder, defaultPoolOrder);
    const states = Object.fromEntries(usual.map((c) => [c.key, headerChipTileState(c, null, null)]));
    const parts = tileOrderParts(usual, states);
    return orderChipsActiveFirst(usual, parts, poolOrder);
  }

  it("places keyless config-defined providers (e.g. Dev Fake, Ollama, LM Studio, Bedrock) where their pool puts them", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:other": { provider: "anthropic", profileId: "anthropic:other", profileSource: "oauth", fetchedAt: 0 },
      },
      profiles: {
        "anthropic:other": { id: "anthropic:other", provider: "anthropic", type: "oauth" },
      },
      configAccountIds: {
        "dev-fake": ["dev-fake:config"],
        ollama: ["ollama:config"],
        lmstudio: ["lmstudio:config"],
        "amazon-bedrock": ["amazon-bedrock:config"],
      },
      providerIds: ["anthropic", "dev-fake", "ollama", "lmstudio", "amazon-bedrock"],
      headerChipModes: {
        anthropic: "usage",
        "dev-fake": "token-count",
        ollama: "token-count",
        lmstudio: "token-count",
        "amazon-bedrock": "token-count",
      },
    };

    const ordered = rankChips(accounts, ["lmstudio:config", "dev-fake:config", "amazon-bedrock:config"]);
    expect(ordered.map((c) => c.providerId)).toEqual([
      "lmstudio",
      "dev-fake",
      "amazon-bedrock",
      "anthropic",
      "ollama",
    ]);
    // Order only: keyless config tiles keep profileId undefined so tooltip/detail words do not change.
    expect(ordered.find((c) => c.providerId === "dev-fake")?.profileId).toBeUndefined();
  });

  it("places an unnamed xAI key where its pool puts it and leaves an env-only xAI key behind", () => {
    const baseAccounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:outside": { provider: "anthropic", profileId: "anthropic:outside", profileSource: "oauth", fetchedAt: 0 },
      },
      profiles: {
        "anthropic:outside": { id: "anthropic:outside", provider: "anthropic", type: "oauth" },
        "xai:default": { id: "xai:default", provider: "xai", type: "api_key" },
      },
      providerIds: ["anthropic", "xai"],
      headerChipModes: { anthropic: "usage", xai: "token-count" },
    };

    const unnamed = rankChips(baseAccounts, ["xai:default"]);
    expect(unnamed.map((c) => c.family)).toEqual(["Grok", "Claude"]);
    expect(unnamed[0]?.profileId).toBeUndefined();

    const outside = rankChips(baseAccounts, ["anthropic:outside"]);
    expect(outside.map((c) => c.family)).toEqual(["Claude", "Grok"]);

    // Env-only xAI has no profile row and no configAccountIds entry: stays outside every pool.
    const envOnly: ProviderAccountsMap = {
      ...baseAccounts,
      profiles: { "anthropic:outside": { id: "anthropic:outside", provider: "anthropic", type: "oauth" } },
    };
    expect(rankChips(envOnly, ["xai:config", "anthropic:outside"]).map((c) => c.family)).toEqual(["Claude", "Grok"]);
  });

  it("ranks a multi-account token-count tile by its earliest live account in the pool and ignores disabled siblings", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "xai:a": { provider: "xai", profileId: "xai:a", customName: "A", profileSource: "api_key", fetchedAt: 0 },
        "xai:b": { provider: "xai", profileId: "xai:b", customName: "B", profileSource: "api_key", fetchedAt: 0 },
        "cloud-ollama:work": { provider: "cloud-ollama", profileId: "cloud-ollama:work", customName: "Cloud", profileSource: "api_key", fetchedAt: 0 },
      },
      profiles: {
        "xai:a": { id: "xai:a", provider: "xai", type: "api_key", customName: "A" },
        "xai:b": { id: "xai:b", provider: "xai", type: "api_key", customName: "B" },
        "cloud-ollama:work": { id: "cloud-ollama:work", provider: "cloud-ollama", type: "api_key", customName: "Cloud" },
      },
      configAccountIds: { ollama: ["ollama:config"] },
      providerIds: ["xai", "ollama", "cloud-ollama"],
      headerChipModes: { xai: "token-count", ollama: "token-count", "cloud-ollama": "token-count" },
    };

    // xai:b is first in pool (index 0), ollama:config is index 1, xai:a is index 2 -> Grok ahead of Ollama.
    expect(rankChips(accounts, ["xai:b", "ollama:config", "xai:a"]).map((c) => c.family)).toEqual(["Grok", "Ollama"]);
    // cloud-ollama:work is index 0, xai:b is index 1 -> Ollama ahead of Grok.
    expect(rankChips(accounts, ["cloud-ollama:work", "xai:b"]).map((c) => c.family)).toEqual(["Ollama", "Grok"]);

    // If the only xAI account in the pool is disabled, Grok stays behind the pool's live Ollama tile.
    const disabledInPool: ProviderAccountsMap = {
      ...accounts,
      byProfile: {
        ...accounts.byProfile,
        "xai:a": { ...accounts.byProfile["xai:a"], disabled: { until: null, setAt: NOW - 1000 } },
      },
      profiles: {
        ...accounts.profiles,
        "xai:a": { ...accounts.profiles!["xai:a"], disabled: { until: null, setAt: NOW - 1000 } },
      },
    };
    expect(rankChips(disabledInPool, ["xai:a", "ollama:config"]).map((c) => c.family)).toEqual(["Ollama", "Grok"]);
  });

  it("places a key tile before its first usage reading where its pool puts it", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:outside": { provider: "anthropic", profileId: "anthropic:outside", profileSource: "oauth", fetchedAt: 0 },
      },
      profiles: {
        "anthropic:outside": { id: "anthropic:outside", provider: "anthropic", type: "oauth" },
        "kimi:default": { id: "kimi:default", provider: "kimi", type: "api_key" },
        "moonshot:a": { id: "moonshot:a", provider: "moonshot", type: "api_key" },
        "moonshot:b": { id: "moonshot:b", provider: "moonshot", type: "api_key" },
      },
      providerIds: ["anthropic", "kimi", "moonshot"],
      headerChipModes: { anthropic: "usage", kimi: "usage", moonshot: "usage" },
    };

    const ordered = rankChips(accounts, ["moonshot:b", "kimi:default", "moonshot:a"]);
    expect(ordered.map((c) => c.family)).toEqual(["Kimi API", "Kimi Code", "Claude"]);
    expect(ordered[0]?.profileId).toBeUndefined();
    expect(ordered[1]?.profileId).toBeUndefined();
    // Accounts outside the pool stay behind.
    expect(rankChips(accounts, ["anthropic:outside"]).map((c) => c.family)).toEqual(["Claude", "Kimi Code", "Kimi API"]);
  });

  it("keeps a profile-less sibling tile behind the pool when an in-pool sibling already owns its own tile", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:other": { provider: "anthropic", profileId: "anthropic:other", profileSource: "oauth", fetchedAt: 0 },
      },
      profiles: {
        "anthropic:other": { id: "anthropic:other", provider: "anthropic", type: "oauth" },
        "kimi:in-pool": { id: "kimi:in-pool", provider: "kimi", type: "api_key" },
      },
      providerIds: ["anthropic", "kimi"],
      headerChipModes: { anthropic: "usage", kimi: "usage" },
    };
    const providers: ProviderUsageSnapshot[] = [
      { provider: "kimi", displayName: "Kimi Code", profileId: "kimi:in-pool", windows: [] },
      { provider: "kimi", displayName: "Kimi Code", windows: [] },
    ];

    const ordered = rankChips(accounts, ["kimi:in-pool"], [], providers);
    expect(ordered.map((c) => c.key)).toEqual(["kimi:in-pool", "anthropic:other", "kimi:1"]);
    expect(ordered[2]?.poolMemberIds).toBeUndefined();
  });
});

describe("the order while the panel is open", () => {
  const order = (place: string, known: boolean, ...profileIds: string[]): PoolTileOrder => ({ place, known, profileIds });

  const show = (live: PoolTileOrder) =>
    renderHook((props) => useHeldPoolTileOrder(props.live, props.open), { initialProps: { live, open: true } });

  it("holds still, and is taken again when another chat's pool is known, or on the next opening", () => {
    const view = show(order("a", true, "1"));
    view.rerender({ live: order("a", true, "2"), open: true });
    expect(view.result.current).toEqual(["1"]);
    view.rerender({ live: order("b", false), open: true });
    expect(view.result.current).toEqual(["1"]);
    view.rerender({ live: order("b", true, "3"), open: true });
    expect(view.result.current).toEqual(["3"]);
    view.rerender({ live: order("b", true, "4"), open: false });
    expect(view.result.current).toEqual(["4"]);
  });

  it("doesn't jump when the pool is known only after the panel was opened", () => {
    const view = show(order("a", false));
    view.rerender({ live: order("a", true, "1"), open: true });
    expect(view.result.current).toEqual([]);
    view.rerender({ live: order("a", true, "1"), open: false });
    expect(view.result.current).toEqual(["1"]);
  });
});

describe("what the chat tells the shell", () => {
  const defaultPool = context({ id: "default", source: "default" });

  it("is its pool, or a pick not sent yet", () => {
    expect(chatPoolInForce(facts(context({})), at())).toBe("local");
    expect(chatPoolInForce(facts(context({}), { poolDraft: { poolId: "default", coversChildren: true } }), at())).toBe("default");
  });

  it("is nothing when the answer is missing, old, failed, or can't be read, or the pool was deleted", () => {
    expect(chatPoolInForce(facts(NO_POOL_CONTEXT), at())).toBeNull();
    expect(chatPoolInForce(facts(context({}), { poolContextOutdated: true }), at())).toBeNull();
    expect(chatPoolInForce(facts(context({}), { poolRouteFailed: true }), at())).toBeNull();
    expect(chatPoolInForce(facts(context({ storeUnavailableFenced: true })), at())).toBeNull();
    expect(chatPoolInForce(facts(context({ exists: false })), at())).toBeNull();
  });

  it("leaves out the Default Pool a coder falls back to in name only, also before the first message", () => {
    expect(chatPoolInForce(facts(defaultPool), at({ onHarness: true, agentKind: "acp" }))).toBeNull();
    expect(chatPoolInForce(facts(defaultPool), at({ onHarness: true, agentKind: undefined }))).toBeNull();
    expect(chatPoolInForce(facts(defaultPool), at({ started: false, agentKind: "acp" }))).toBeNull();
    expect(chatPoolInForce(facts(context({ source: "project" })), at({ onHarness: true, agentKind: "acp" }))).toBe("local");
  });

  it("is the Default Pool for a coder on Arc, and for an ordinary agent on a harness", () => {
    expect(chatPoolInForce(facts(defaultPool, { runOn: "arc" }), at({ started: false, agentKind: "acp" }))).toBe("default");
    expect(chatPoolInForce(facts(defaultPool), at({ agentKind: "acp" }))).toBe("default");
    expect(chatPoolInForce(facts(defaultPool), at({ onHarness: true }))).toBe("default");
  });

  it("is nothing in a new chat whose answer is still the last project's", () => {
    const ofA = { ...context({ source: "project" }), projectPoolPolicy: policy("a") };
    expect(chatPoolInForce(facts(ofA, { blankChatProjectId: "a" }), at({ started: false }))).toBe("local");
    expect(chatPoolInForce(facts(ofA, { blankChatProjectId: "b" }), at({ started: false }))).toBeNull();
    expect(chatPoolInForce(facts(ofA), at({ started: false }))).toBeNull();
    expect(chatPoolInForce(facts(ofA, { blankChatProjectId: "b" }), at())).toBe("local");
  });

  it("stands while the chat is on screen and goes with it", () => {
    const shell = renderHook(() => useChatPoolOnScreen());
    chat.model = facts(context({}));
    const view = render(<ChatPoolOnScreen sessionKey={"c1"} />);
    expect(shell.result.current).toEqual({ chat: "c1", poolId: "local" });
    act(() => view.unmount());
    expect(shell.result.current).toBeNull();
  });

  it("is the last chat to come, whichever of two leaves first", () => {
    const shell = renderHook(() => useChatPoolOnScreen());
    chat.model = facts(context({}));
    const first = render(<ChatPoolOnScreen sessionKey={"c1"} />);
    const second = render(<ChatPoolOnScreen sessionKey={"c2"} />);
    act(() => first.unmount());
    expect(shell.result.current).toEqual({ chat: "c2", poolId: "local" });
    const third = render(<ChatPoolOnScreen sessionKey={"c3"} />);
    expect(shell.result.current?.chat).toBe("c3");
    act(() => third.unmount());
    expect(shell.result.current?.chat).toBe("c2");
    act(() => second.unmount());
    expect(shell.result.current).toBeNull();
  });

  it("takes a new chat for another one with another agent or project", () => {
    const shell = renderHook(() => useChatPoolOnScreen());
    const seen = [{ agentId: "a" }, { agentId: "b" }, { agentId: "b", blankChatProjectId: "p" }].map((rest) => {
      chat.model = facts(context({}), rest);
      const view = render(<ChatPoolOnScreen sessionKey={null} />);
      const id = shell.result.current?.chat;
      act(() => view.unmount());
      return id;
    });
    expect(new Set(seen).size).toBe(3);
  });
});
