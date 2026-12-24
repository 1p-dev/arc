/** Each routing setting that makes another account pay or ends a chat with an error, and its neighbors that don't. */
import { describe, expect, it } from "vitest";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import { compilePredicate, matchesPredicate, type RoutingContext } from "../../agents/routing/providers.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import * as cases from "./account-cases.js";

const KEY = "claude:key";
const PLAN = "claude:plan";
const OPUS = "claude/opus";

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
    const models = "list" in use ? table.lists?.[use.list]?.models : "models" in use ? use.models : undefined;
    const [first, ...fallbacks] = (models ?? []).map((raw) => raw.replace(/\[[^\]]*\]$/, ""));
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

describe("a side question on a channel", () => {
  const chat = (over: Partial<cases.AccountChat> = {}): cases.AccountChat => ({
    name: "Support",
    account: PLAN,
    picked: false,
    poolId: "main",
    webRoute: { model: OPUS },
    channelRoute: { model: OPUS, account: KEY },
    ...over,
  });

  it("follows the account the channel's rule names, not the placed one", () => {
    expect(cases.sideQuestionFollowsRule(chat(), facts({}))).toMatchObject({ now: KEY, before: PLAN });
  });

  it("moves from the default's account where the default names one for the same model", () => {
    const placed = { account: PLAN, channelRoute: { model: OPUS, account: PLAN } };
    const byDefault = chat({ ...placed, plainRoute: { model: OPUS, account: KEY } });
    expect(cases.sideQuestionFollowsRule(byDefault, facts({}))).toMatchObject({ now: PLAN, before: KEY });
    // An account named beside another model never answered for this one: the placed one did.
    const otherModel = chat({ plainRoute: { model: "claude/sonnet", account: KEY } });
    expect(cases.sideQuestionFollowsRule(otherModel, facts({}))).toMatchObject({ now: KEY, before: PLAN });
  });

  it("changes nothing for a picked account, the same account, or where both routes name the same one", () => {
    expect(cases.sideQuestionFollowsRule(chat({ picked: true }), facts({}))).toBeUndefined();
    expect(cases.sideQuestionFollowsRule(chat({ account: KEY }), facts({}))).toBeUndefined();
    const both = chat({ plainRoute: { model: OPUS, account: KEY } });
    expect(cases.sideQuestionFollowsRule(both, facts({}))).toBeUndefined();
  });

  it("moves to the placed account where the channel's rule names none and the default names one", () => {
    const routes = { channelRoute: { model: OPUS }, plainRoute: { model: OPUS, account: KEY } };
    expect(cases.sideQuestionFollowsRule(chat(routes), facts({}))).toMatchObject({
      now: PLAN,
      before: KEY,
      placedNow: true,
      placedBefore: false,
    });
  });

  it("stays on the placed account where the named one is on the same router, unless the provider allows no switching", () => {
    const routerOf = () => "router";
    expect(cases.sideQuestionFollowsRule(chat(), facts({}, { routerOf }))).toBeUndefined();
    expect(cases.sideQuestionFollowsRule(chat(), facts({}, { routerOf, mayRotate: () => false }))).toMatchObject({
      now: KEY,
      before: PLAN,
    });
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

describe("a pool filled in order", () => {
  const routerOf = (id: string) => (id === PLAN ? "router" : undefined);

  it("lets another account answer while one rests, with one of them behind a router", () => {
    expect(cases.poolsPassingOverRests(facts({}, { fillsInOrder: () => true, routerOf }))).toEqual(["Main"]);
    expect(cases.poolsPassingOverRests(facts({}, { routerOf }))).toEqual([]);
    expect(cases.poolsPassingOverRests(facts({}, { fillsInOrder: () => true }))).toEqual([]);
  });
});
