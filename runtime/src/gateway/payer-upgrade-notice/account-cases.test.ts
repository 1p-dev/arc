/** Each routing setting that makes another account pay or ends a chat with an error, and its neighbors that don't. */
import { describe, expect, it } from "vitest";
import { listRefOnArc } from "../../agents/routing/entries-on-arc.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import { compilePredicate, matchesPredicate, type RoutingContext } from "../../agents/routing/providers.js";
import type { ModelRoutingConfig, RoutingListRef } from "../../config/types.model-routing.js";
import * as cases from "./account-cases.js";
import { leftOutAhead, skippedInChat, skippedInLists } from "./written-entries.js";

const KEY = "claude:key";
const PLAN = "claude:plan";
const OPUS = "claude/opus";
const FOR_CLAUDE = `${OPUS}@${PLAN}[harness=claude]`;

function pool(accountOrder: string[]): AccountPool {
  return { id: "main", name: "Main", isDefault: false, accountOrder, strategy: { kind: "inherit" } };
}

/** The router's order in short: the first rule that matches, the pool's own list, then the default. */
function resolveIn(table: ModelRoutingConfig, pools: readonly AccountPool[]) {
  return (ctx: RoutingContext): cases.ResolvedSummary | undefined => {
    const poolId = ctx.resolvedPool?.poolId ?? ctx.poolId;
    const active = pools.find((candidate) => candidate.id === poolId) ?? pools[0];
    const rule = table.rules?.find(
      ({ enabled, when }) =>
        enabled !== false && when.every((pred) => matchesPredicate(compilePredicate(pred).compiled, ctx)),
    );
    const own = active.strategy.kind === "profile" ? { list: active.strategy.profileId } : undefined;
    const use = rule?.use ?? own ?? table.default ?? { models: [] };
    const written = "list" in use ? table.lists?.[use.list]?.models : "models" in use ? use.models : undefined;
    const onArc = listRefOnArc({ models: written ?? [] });
    const [first, ...fallbacks] = ("models" in onArc ? (onArc.models ?? []) : []).map((raw) =>
      raw.replace(/\[[^\]]*\]$/, ""),
    );
    if (!first) {
      return undefined;
    }
    const [primary, primaryAccount] = first.split("@");
    const source = rule ? "rule" : own ? "pool_strategy" : "default";
    return { primary, primaryAccount, fallbacks, source, matchedRuleId: rule?.id, poolId: active.id };
  };
}

function facts(table: ModelRoutingConfig, over: Partial<cases.AccountFacts> = {}): cases.AccountFacts {
  const providerOf = (id: string) => id.split(":")[0];
  return {
    table,
    pools: [pool([PLAN, KEY])],
    channels: ["telegram"],
    providerOf,
    pickedProviderOf: providerOf,
    routerOf: () => undefined,
    mayRotate: () => true,
    fillsInOrder: () => false,
    resolve: resolveIn(table, over.pools ?? [pool([PLAN, KEY])]),
    ...over,
  };
}

const named = (...models: string[]): ModelRoutingConfig => ({ default: { models } });
const rule = (provider: string, value: string, models: string[], enabled = true): ModelRoutingConfig => ({
  rules: [{ id: "r1", enabled, when: [{ provider, value }], use: { models } }],
});

describe("a chat with a picked account", () => {
  const chat = (over: Partial<cases.AccountChat> = {}): cases.AccountChat => ({
    name: "Invoices",
    account: PLAN,
    picked: true,
    poolId: "main",
    webRoute: { model: OPUS, account: KEY },
    ...over,
  });

  it("pays from that account, not from the one its default names", () => {
    expect(cases.pickedAccountWins(chat(), facts({}))).toEqual({
      chat: "Invoices",
      now: PLAN,
      before: KEY,
      model: OPUS,
      poolId: "main",
      poolStepsIn: true,
      onRouter: false,
    });
  });

  it("changes nothing for a placed account, the same account, another pool's, or one behind the same router", () => {
    expect(cases.pickedAccountWins(chat({ picked: false }), facts({}))).toBeUndefined();
    expect(cases.pickedAccountWins(chat({ account: KEY }), facts({}))).toBeUndefined();
    expect(cases.pickedAccountWins(chat({ webRoute: { model: OPUS } }), facts({}))).toBeUndefined();
    expect(cases.pickedAccountWins(chat(), facts({}, { pools: [pool([KEY])] }))).toBeUndefined();
    expect(cases.pickedAccountWins(chat(), facts({}, { routerOf: () => "router" }))).toBeUndefined();
  });
});

describe("a chat on an account Arc placed", () => {
  const byDefault = { model: OPUS, account: KEY };
  const chat = (over: Partial<cases.AccountChat> = {}): cases.AccountChat => ({
    name: "Support",
    account: PLAN,
    picked: false,
    poolId: "main",
    webRoute: byDefault,
    plainRoute: byDefault,
    ...over,
  });
  const changes = (over: Partial<cases.AccountChat> = {}, facet: Partial<cases.AccountFacts> = {}) =>
    cases.placedAccountWins(chat(over), facts({}, facet)).map(({ now, before, uses }) => [now, before, uses]);

  it("pays for messages from the web app and side questions, where the default's account did", () => {
    expect(changes()).toEqual([[PLAN, KEY, ["web", "side"]]]);
  });

  it("never gives way to the account a channel's rule names", () => {
    const channelRoute = { model: OPUS, account: KEY };
    expect(changes({ webRoute: { model: OPUS }, plainRoute: { model: OPUS }, channelRoute })).toEqual([]);
  });

  it("pays for one of the two where only that one's route named an account", () => {
    expect(changes({ plainRoute: { model: OPUS } })).toEqual([[PLAN, KEY, ["web"]]]);
    // An account named beside another model never answered for this one.
    expect(changes({ channelRoute: { model: "claude/sonnet" } })).toEqual([[PLAN, KEY, ["web"]]]);
    expect(changes({ webRoute: { model: OPUS } })).toEqual([[PLAN, KEY, ["side"]]]);
  });

  it("changes nothing for a picked account, the same account or another pool's", () => {
    expect(changes({ picked: true })).toEqual([]);
    expect(changes({ account: KEY })).toEqual([]);
    expect(changes({}, { pools: [pool([PLAN])] })).toEqual([]);
  });

  it("changes nothing behind the same router, unless the provider allows no switching", () => {
    const routerOf = () => "router";
    expect(changes({}, { routerOf })).toEqual([]);
    expect(changes({}, { routerOf, mayRotate: () => false })).toEqual([[PLAN, KEY, ["web", "side"]]]);
  });
});

describe("an account the routing names", () => {
  it("starts new channel chats where another account of its pool could be chosen", () => {
    const starts = (table: ModelRoutingConfig, over: Partial<cases.AccountFacts> = {}) =>
      cases.namedAccountStartsChannelChats(facts(table, over));
    const table = named(`${OPUS}@${KEY}`);
    expect(starts(table)).toEqual([KEY]);
    expect(starts(table, { channels: [] })).toEqual([]);
    expect(starts(table, { mayRotate: () => false })).toEqual([]);
    // The pool's first account: chosen anyway where the pool fills in order, not where it spreads.
    const first = named(`${OPUS}@${PLAN}`);
    expect(starts(first)).toEqual([PLAN]);
    expect(starts(first, { fillsInOrder: () => true })).toEqual([]);
  });

  it("isn't one a new channel chat starts on when only a rule for other work names it", () => {
    const table = { ...rule("task", "job", [`${OPUS}@${KEY}`]), ...named(OPUS) };
    expect(cases.namedAccountStartsChannelChats(facts(table))).toEqual([]);
    const agentRule = { ...rule("agent", "nova", [`${OPUS}@${KEY}`]), ...named(OPUS) };
    expect(cases.namedAccountStartsChannelChats(facts(agentRule))).toEqual([]);
    expect(cases.namedAccountStartsChannelChats(facts(agentRule, { agentIds: ["nova"] }))).toEqual([KEY]);
  });

  it("starts new channel chats where only a project's rule names it", () => {
    const table = { ...rule("project", "website", [`${OPUS}@${KEY}`]), ...named(OPUS) };
    expect(cases.namedAccountStartsChannelChats(facts(table))).toEqual([]);
    expect(cases.namedAccountStartsChannelChats(facts(table, { projectIds: ["website", "studio"] }))).toEqual([KEY]);
  });

  it("is found on a chat's own route", () => {
    const chatUses = [{ models: [`${OPUS}@${KEY}`] }];
    expect(cases.namedAccounts(facts(named(OPUS), { chatUses }))).toEqual([KEY]);
  });

  it("is found in a pool's own routing profile", () => {
    const table = { ...named(OPUS), lists: { own: { models: [`${OPUS}@${KEY}`] } } };
    const own: AccountPool = { ...pool([PLAN, KEY]), strategy: { kind: "profile", profileId: "own" } };
    expect(cases.namedAccounts(facts(table))).toEqual([]);
    expect(cases.namedAccounts(facts(table, { pools: [own] }))).toEqual([KEY]);
    expect(cases.namedAccountStartsChannelChats(facts(table, { pools: [own] }))).toEqual([KEY]);
  });

  it("is followed by the pool's others at its limit, where the provider allows switching", () => {
    const table = named(`${OPUS}@${KEY}[high]`);
    expect(cases.poolStepsInForNamedAccount(facts(table))).toEqual([KEY]);
    expect(cases.poolStepsInForNamedAccount(facts(table, { mayRotate: () => false }))).toEqual([]);
    expect(cases.poolStepsInForNamedAccount(facts(table, { pools: [pool([KEY])] }))).toEqual([]);
    expect(cases.poolStepsInForNamedAccount(facts(named(OPUS)))).toEqual([]);
    expect(cases.poolStepsInForNamedAccount(facts(rule("scope", "auto-title", [`${OPUS}@${KEY}`])))).toEqual([]);
    expect(cases.poolStepsInForNamedAccount(facts(rule("task", "job", [`${OPUS}@${KEY}`])))).toEqual([KEY]);
  });

  it("is asked in the list's order where one list names the model on several accounts", () => {
    expect(cases.listOrdersAccounts(facts(named(`${OPUS}@${KEY}`, `${OPUS}@${PLAN}`)))).toEqual([OPUS]);
    expect(cases.listOrdersAccounts(facts(named(`${OPUS}@${KEY}`, `claude/sonnet@${PLAN}`)))).toEqual([]);
  });

  it("is the first one a turn on Arc reads, past an entry written for a coding harness", () => {
    const models = [FOR_CLAUDE, `${OPUS}@${KEY}`];
    const listed: ModelRoutingConfig = { default: { list: "shared" }, lists: { shared: { models } } };
    for (const table of [named(...models), listed]) {
      expect(cases.namedAccounts(facts(table))).toEqual([KEY]);
      expect(cases.poolStepsInForNamedAccount(facts(table))).toEqual([KEY]);
      // The harness's entry gives Arc no second account to ask.
      expect(cases.listOrdersAccounts(facts(table))).toEqual([]);
    }
    // Written for harnesses alone, a list is read whole.
    expect(cases.poolStepsInForNamedAccount(facts(named(FOR_CLAUDE)))).toEqual([PLAN]);
    expect(cases.namedAccounts(facts(named(OPUS), { chatUses: [{ models }] }))).toEqual([KEY]);
  });
});

describe("a channel rule with one model", () => {
  const behind = named(OPUS, "claude/sonnet");
  const found = (table: ModelRoutingConfig, over: Partial<cases.AccountFacts> = {}) =>
    cases.singleModelChannelRules(facts({ ...behind, ...table }, over)).map(({ rule: { id }, model }) => [id, model]);

  it("has nothing behind it, by channel, by surface and through a named list", () => {
    expect(found(rule("channel", "telegram", [OPUS]))).toEqual([["r1", OPUS]]);
    expect(found(rule("surface", "messaging", [OPUS]))).toEqual([["r1", OPUS]]);
    const listed = { ...rule("channel", "telegram", []), lists: { solo: { models: [OPUS] } } };
    listed.rules = [{ id: "r1", when: [{ provider: "channel", value: "telegram" }], use: { list: "solo" } }];
    expect(found(listed)).toEqual([["r1", OPUS]]);
  });

  it("counts what the list behind it had after its first entry as written, where Arc leaves an entry out", () => {
    const channel = rule("channel", "telegram", [OPUS]);
    const further = (table: ModelRoutingConfig, over: Partial<cases.AccountFacts> = {}) =>
      cases.singleModelChannelRules(facts({ ...channel, ...table }, over)).map((one) => one.further);
    expect(further(named(OPUS, "claude/sonnet[harness=claude]"))).toEqual([true]);
    expect(further(named(FOR_CLAUDE, "claude/sonnet"))).toEqual([true]);
    // Its first entry never followed the rule's model, and a short name may stand for the same model.
    expect(further(named("claude/sonnet[harness=claude]", OPUS))).toEqual([]);
    expect(further(named(OPUS, "opus[harness=claude]"))).toEqual([]);
    expect(further(named(OPUS, "claude/sonnet"))).toEqual([false]);
    // A pool's own Auto pick answers before the default does.
    const auto: AccountPool = { ...pool([PLAN, KEY]), strategy: { kind: "auto", models: [OPUS] } };
    const ofRule = { primary: OPUS, fallbacks: [], source: "rule", matchedRuleId: "r1", poolId: "main" };
    const ofPool = { primary: OPUS, fallbacks: [], source: "pool_strategy", poolId: "main" };
    const resolve = (ctx: RoutingContext) => (ctx.messageChannel ? ofRule : ofPool);
    expect(further(named(OPUS, "claude/sonnet[harness=claude]"), { pools: [auto], resolve })).toEqual([]);
  });

  it("isn't one when it lists two models, is off, or covers no channel message", () => {
    expect(found(rule("channel", "telegram", [OPUS, "claude/sonnet"]))).toEqual([]);
    expect(found(rule("channel", "telegram", [OPUS], false))).toEqual([]);
    expect(found(rule("channel", "slack", [OPUS]))).toEqual([]);
    expect(found(rule("surface", "voice", [OPUS]))).toEqual([]);
    expect(found(rule("agent", "nova", [OPUS]))).toEqual([]);
  });

  it("changes nothing where the general default has no other model", () => {
    expect(found({ ...rule("channel", "telegram", [OPUS]), ...named(OPUS) })).toEqual([]);
    expect(found({ ...rule("channel", "telegram", [OPUS]), ...named(`${OPUS}@${KEY}`, `${OPUS}@${PLAN}`) })).toEqual(
      [],
    );
  });

  it("changes nothing where the default's only model is another one", () => {
    expect(found({ ...rule("channel", "telegram", [OPUS]), ...named("claude/sonnet") })).toEqual([]);
  });

  it("counts one model on two accounts as one", () => {
    expect(found(rule("channel", "telegram", [`${OPUS}@${KEY}`, `${OPUS}@${PLAN}`]))).toEqual([["r1", OPUS]]);
  });

  it("isn't one an earlier rule always comes before", () => {
    const table = rule("channel", "telegram", [OPUS]);
    const earlier = {
      id: "r0",
      when: [{ provider: "surface", value: "messaging" }],
      use: { models: [OPUS, "claude/haiku"] },
    };
    expect(found({ rules: [earlier, ...(table.rules ?? [])] })).toEqual([]);
  });

  it("names the agent's rule that stood behind it", () => {
    const agentRule = {
      id: "nova",
      when: [{ provider: "agent", value: "nova" }],
      use: { models: [OPUS, "claude/haiku"] },
    };
    const table = { ...named(OPUS), rules: [...(rule("channel", "telegram", [OPUS]).rules ?? []), agentRule] };
    const [only] = cases.singleModelChannelRules(facts(table, { agentIds: ["nova", "rex"] }));
    expect(only).toMatchObject({ rule: { id: "r1" }, model: OPUS, behindRule: { id: "nova" } });
  });
});

describe("an entry for a coding harness that Arc leaves out", () => {
  const models = [FOR_CLAUDE, `${OPUS}@${KEY}`];
  const SONNET = "claude/sonnet";
  const told = (table: ModelRoutingConfig, over: Partial<cases.AccountFacts> = {}) =>
    skippedInLists(facts(table, over)).map(({ when, entries }) => [when, ...entries.map((e) => e.account ?? e.model)]);

  it("is told in the default, a rule, a named list and a pool's own routing", () => {
    const listed = { lists: { own: { models } } };
    const own: AccountPool = { ...pool([PLAN, KEY]), strategy: { kind: "profile", profileId: "own" } };
    expect(told(named(...models))).toEqual([["first", PLAN]]);
    expect(told(rule("agent", "nova", models))).toEqual([["first", PLAN]]);
    expect(told(rule("channel", "telegram", models))).toEqual([["first", PLAN]]);
    expect(told({ ...listed, default: { list: "own" } })).toEqual([["first", PLAN]]);
    expect(told(listed, { pools: [own] })).toEqual([["first", PLAN]]);
  });

  it("is told of an Auto pick wherever it stands in the list, and not of a pool's own, which is read whole", () => {
    const last = { auto: true as const, models: [`${OPUS}@${KEY}`, FOR_CLAUDE] };
    expect(told({ default: last })).toEqual([["first", PLAN]]);
    expect(told({ rules: [{ id: "r1", when: [{ provider: "agent", value: "nova" }], use: last }] })).toEqual([
      ["first", PLAN],
    ]);
    const ofPool: AccountPool = { ...pool([PLAN, KEY]), strategy: { kind: "auto", models: last.models } };
    expect(told({}, { pools: [ofPool] })).toEqual([]);
  });

  it("counts only when a model fails where it stands behind Arc's first, and not for a channel's rule", () => {
    const behind = [`${OPUS}@${KEY}`, FOR_CLAUDE, SONNET];
    expect(told(named(...behind))).toEqual([["fails", PLAN]]);
    expect(told(rule("agent", "nova", behind))).toEqual([["fails", PLAN]]);
    expect(told(rule("channel", "webchat", behind))).toEqual([["fails", PLAN]]);
    expect(told(rule("channel", "telegram", behind))).toEqual([]);
    expect(told(rule("surface", "messaging", behind))).toEqual([]);
    expect(told(named(FOR_CLAUDE, `${OPUS}@${KEY}`, `${SONNET}[harness=codex]`))).toEqual([
      ["first", PLAN],
      ["fails", SONNET],
    ]);
  });

  it("is told where no entry for Arc can be paid, ahead of it or behind", () => {
    const pools = [pool([PLAN])];
    expect(told(named(...models), { pools })).toEqual([["first", PLAN]]);
    const behind = [`${OPUS}@${KEY}`, FOR_CLAUDE];
    expect(told(named(...behind), { pools })).toEqual([["first", PLAN]]);
    expect(told(rule("channel", "telegram", behind), { pools })).toEqual([["first", PLAN]]);
    expect(told(named(...models), { providerOf: () => undefined, pickedProviderOf: () => undefined })).toEqual([
      ["first", PLAN],
    ]);
  });

  it("counts a first entry on an account used only when picked as one that can answer only where a person chose it", () => {
    const onlyPicked = { providerOf: (id: string) => (id === KEY ? undefined : id.split(":")[0]) };
    const behind = [`${OPUS}@${KEY}`, FOR_CLAUDE];
    expect(told(rule("agent", "nova", behind), onlyPicked)).toEqual([["first", PLAN]]);
    expect(told(rule("channel", "telegram", behind), onlyPicked)).toEqual([["first", PLAN]]);
    const ofChat = (use: RoutingListRef, setBy?: string) =>
      skippedInChat(
        "Invoices",
        { sessionId: "s" },
        facts({}, { ...onlyPicked, chatRouteOf: () => ({ use, setBy }) }),
      ).map(({ when, named: on }) => [when, on?.account]);
    expect(ofChat({ models: behind }, "operator")).toEqual([["fails", KEY]]);
    expect(ofChat({ models: behind })).toEqual([["first", undefined]]);
    expect(ofChat({ auto: true, models: behind }, "operator")).toEqual([["first", undefined]]);
  });

  it("marks an account no chat can be put on, and pays from the Default Pool until a pool is stored", () => {
    const table = named(...models);
    expect(skippedInLists(facts(table))[0]?.entries[0]?.unpickable).toBeUndefined();
    const gone = (id: string) => (id === PLAN ? undefined : id.split(":")[0]);
    expect(skippedInLists(facts(table, { pickedProviderOf: gone }))[0]?.entries[0]?.unpickable).toBe(true);
    expect(skippedInLists(facts(table, { pools: [] }))).toMatchObject([{ when: "first", poolIds: ["default"] }]);
  });

  it("isn't told where Arc still asks the same entry in the same place, or the list is for harnesses alone", () => {
    expect(told(named(FOR_CLAUDE, `${OPUS}@${PLAN}`))).toEqual([]);
    expect(told(named(`${OPUS}@${KEY}`, FOR_CLAUDE, `${OPUS}@${PLAN}`))).toEqual([]);
    expect(told(named(FOR_CLAUDE))).toEqual([]);
    expect(told(named(FOR_CLAUDE, `${OPUS}@${KEY}`, `${OPUS}@${PLAN}`))).toEqual([["first", PLAN]]);
    // Arc asks the first one as before, so the second still counts only after it.
    expect(told(named(FOR_CLAUDE, `${OPUS}@${KEY}[harness=codex]`, `${OPUS}@${PLAN}`))).toEqual([["fails", KEY]]);
  });

  it("isn't told of a rule that is off, only for work on a harness, or for a pool that isn't there", () => {
    expect(told(rule("agent", "nova", models, false))).toEqual([]);
    expect(told(rule("scope", "harness:claude", models))).toEqual([]);
    expect(told(rule("pool", "gone", models))).toEqual([]);
    expect(told(rule("pool", "main", models))).toEqual([["first", PLAN]]);
  });

  it("is told by name for a chat's own routing, in its order also where that is an Auto pick", () => {
    const ctx = { sessionId: "agent:nova:aa:invoices" };
    const ofChat = (use: RoutingListRef) => skippedInChat("Invoices", ctx, facts({}, { chatRouteOf: () => ({ use }) }));
    expect(ofChat({ models })).toMatchObject([{ chat: "Invoices", when: "first", poolIds: ["main"] }]);
    const last = [`${OPUS}@${KEY}`, FOR_CLAUDE];
    expect(ofChat({ models: last })).toMatchObject([{ when: "fails" }]);
    expect(ofChat({ auto: true, models: last })).toMatchObject([{ when: "fails" }]);
    expect(ofChat({ models: [OPUS] })).toEqual([]);
  });

  it("leaves unsaid what answered before, unless it stands behind the entry that answers", () => {
    const unsure = (table: ModelRoutingConfig) => {
      const at = facts(table);
      return leftOutAhead({ poolId: "main" }, at.resolve({ poolId: "main" })!, at);
    };
    expect(unsure(named(...models))).toBe(true);
    expect(unsure({ default: { auto: true, models: [`${OPUS}@${KEY}`, FOR_CLAUDE] } })).toBe(true);
    expect(unsure(named(`${OPUS}@${KEY}`, FOR_CLAUDE))).toBe(false);
    expect(unsure(named(`${OPUS}@${KEY}`))).toBe(false);
    expect(cases.namedAccountStartsChannelChats(facts(named(...models)))).toEqual([]);
    expect(cases.namedAccountStartsChannelChats(facts(named(`${OPUS}@${KEY}`, FOR_CLAUDE)))).toEqual([KEY]);
  });

  it("names no account that paid before in a chat's line", () => {
    const chat = { name: "Invoices", account: PLAN, poolId: "main" };
    const known = { model: OPUS, account: KEY };
    const unsure = { model: OPUS, unsure: true as const };
    expect(cases.pickedAccountWins({ ...chat, picked: true, webRoute: unsure }, facts({}))).toBeUndefined();
    const placed = { ...chat, picked: false };
    expect(cases.placedAccountWins({ ...placed, webRoute: unsure, plainRoute: unsure }, facts({}))).toEqual([]);
    const onChannel = { ...placed, webRoute: known, channelRoute: unsure, plainRoute: known };
    expect(cases.placedAccountWins(onChannel, facts({})).map(({ uses }) => uses)).toEqual([["web"]]);
  });
});

describe("the pools that pay after the changes", () => {
  const none = { picked: [], placed: [], channelStarts: [], poolStepsIn: [], skipped: [] };

  it("are the changed chats' own and every one with an account the routing names", () => {
    const other: AccountPool = { ...pool([PLAN]), id: "other" };
    const both = facts({}, { pools: [pool([PLAN, KEY]), other] });
    expect(cases.poolsPaying({ ...none, poolStepsIn: [KEY] }, both)).toEqual(["main"]);
    expect(cases.poolsPaying({ ...none, channelStarts: [PLAN] }, both)).toEqual(["main", "other"]);
    const picked = [{ chat: "Invoices", now: PLAN, before: KEY, model: OPUS, poolId: "other", poolStepsIn: true }];
    expect(cases.poolsPaying({ ...none, picked }, both)).toEqual(["other"]);
    const skipped = [{ entries: [], when: "first" as const, poolIds: ["other"] }];
    expect(cases.poolsPaying({ ...none, skipped }, both)).toEqual(["other"]);
    expect(cases.poolsPaying(none, both)).toEqual([]);
  });
});
