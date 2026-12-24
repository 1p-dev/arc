/** Routing settings that change which account pays or can end a message with an error. Pure and read-only. */

import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import { compilePredicate, matchesPredicate, type RoutingContext } from "../../agents/routing/providers.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { ModelRoutingConfig, RoutingListRef, RoutingRule } from "../../config/types.model-routing.js";

export type ResolvedSummary = {
  primary: string;
  fallbacks: readonly string[];
  primaryAccount?: string;
  source: string;
  matchedRuleId?: string;
  poolId?: string;
};

export type AccountFacts = {
  table: ModelRoutingConfig;
  pools: readonly AccountPool[];
  channels: readonly string[];
  agentIds?: readonly string[];
  projectIds?: readonly string[];
  /** The routes chats carry of their own. */
  chatUses?: readonly RoutingListRef[];
  providerOf: (profileId: string) => string | undefined;
  pickedProviderOf: (profileId: string) => string | undefined;
  routerOf: (profileId: string) => string | undefined;
  mayRotate: (provider: string | undefined) => boolean;
  fillsInOrder: (pool: AccountPool) => boolean;
  resolve: (ctx: RoutingContext) => ResolvedSummary | undefined;
};

/** What named the route's account, where it isn't a rule or the default: the pool's own list, or the chat's own route. */
export type NamedBy = "pool" | "chat";

export type RouteEntry = { model: string; account?: string; rule?: RoutingRule; namedBy?: NamedBy };

const UNTOUCHED_SCOPES = new Set(["auto-title", "test", "flowdown-lint", "voice"]);
const CTX_KEY: Record<string, "agentId" | "projectId" | "poolId" | "taskKind" | "scope" | "jobId" | "flowId"> = {
  agent: "agentId",
  project: "projectId",
  pool: "poolId",
  task: "taskKind",
  scope: "scope",
  job: "jobId",
  flow: "flowId",
};

function parseEntry(raw: string): RouteEntry {
  const { model, profile } = splitTrailingAuthProfile(splitTrailingThinkingLevel(raw).ref);
  return { model, account: profile };
}

function writtenEntries(use: RoutingListRef | undefined, table: ModelRoutingConfig): RouteEntry[] {
  if (!use || "auto" in use) {
    return [];
  }
  const models = "list" in use ? table.lists?.[use.list]?.models : "models" in use ? use.models : undefined;
  return (models ?? []).map(parseEntry);
}

const enabledRules = ({ table }: AccountFacts): RoutingRule[] =>
  (table.rules ?? []).filter((rule) => rule.enabled !== false);

const poolProfileUses = ({ pools }: AccountFacts): RoutingListRef[] =>
  pools.flatMap((pool) => (pool.strategy.kind === "profile" ? [{ list: pool.strategy.profileId }] : []));

function touchedByLimitChange(rule: RoutingRule): boolean {
  return !rule.when.some(({ provider, value }) => {
    const vals = [value].flat().map((v) => v.toLowerCase());
    if (vals.length === 0) {
      return false;
    }
    if (provider === "scope") {
      return vals.every((v) => UNTOUCHED_SCOPES.has(v) || v.startsWith("harness:"));
    }
    return (
      (provider === "surface" && vals.every((v) => v === "voice")) ||
      (provider === "voice" && vals.every((v) => v === "on"))
    );
  });
}

function peersIn(pool: AccountPool, account: string, facts: AccountFacts): string[] {
  const provider = facts.providerOf(account);
  return provider && pool.accountOrder.includes(account)
    ? pool.accountOrder.filter((id) => facts.providerOf(id) === provider)
    : [];
}

/** Accounts named on the first entry of the default, any enabled rule, any pool routing profile or a chat's own route. */
export function namedAccounts(facts: AccountFacts): string[] {
  const uses = [
    facts.table.default,
    ...enabledRules(facts).map((r) => r.use),
    ...poolProfileUses(facts),
    ...(facts.chatUses ?? []),
  ];
  return [...new Set(uses.flatMap((use) => writtenEntries(use, facts.table)[0]?.account ?? []))];
}

/** The ids a rule's conditions on `provider` match, after none in particular: every other chat follows that one. */
function idsRulesName(provider: "agent" | "project", ids: readonly string[], facts: AccountFacts) {
  const conditions = enabledRules(facts)
    .flatMap((rule) => rule.when.filter((pred) => pred.provider === provider))
    .map((pred) => compilePredicate(pred).compiled);
  const matched = ids.filter((id) =>
    conditions.some((pred) => matchesPredicate(pred, provider === "agent" ? { agentId: id } : { projectId: id })),
  );
  return [undefined, ...matched];
}

/** Every agent and project the rules tell apart. */
function routedContexts(facts: AccountFacts): RoutingContext[] {
  const projects = idsRulesName("project", facts.projectIds ?? [], facts);
  return idsRulesName("agent", facts.agentIds ?? [], facts).flatMap((agentId) =>
    projects.map((projectId) => ({ ...(agentId ? { agentId } : {}), ...(projectId ? { projectId } : {}) })),
  );
}

export type ChannelRoute = { pool: AccountPool; route: ResolvedSummary };

/** The route a new chat gets on each channel in use, in each pool. */
export function channelRoutes(facts: AccountFacts): ChannelRoute[] {
  const contexts = routedContexts(facts);
  return facts.channels.flatMap((messageChannel) =>
    facts.pools.flatMap((pool) =>
      contexts.flatMap((context) => {
        const route = facts.resolve({
          ...context,
          surface: "messaging",
          messageChannel,
          poolId: pool.id,
          // The pool itself is the question here, so no project's list may set it aside.
          sessionPoolAssignedBy: "operator",
        });
        return route ? [{ pool, route }] : [];
      }),
    ),
  );
}

/** New channel chats start on the named account where another account in the pool could otherwise be chosen. */
export function namedAccountStartsChannelChats(facts: AccountFacts, routes = channelRoutes(facts)): string[] {
  const accounts = routes.flatMap(({ pool, route }) => {
    const account = route.primaryAccount;
    const peers = account ? peersIn(pool, account, facts) : [];
    const ok = account && facts.mayRotate(facts.providerOf(account)) && peers.length > 1;
    return ok && (!facts.fillsInOrder(pool) || peers[0] !== account) ? [account] : [];
  });
  return [...new Set(accounts)];
}

/** At the named account's limit, the pool's others answer before the next model. */
export function poolStepsInForNamedAccount(facts: AccountFacts): string[] {
  const uses = [
    facts.table.default,
    ...enabledRules(facts)
      .filter(touchedByLimitChange)
      .map((r) => r.use),
    ...poolProfileUses(facts),
  ];
  const named = [...new Set(uses.flatMap((use) => writtenEntries(use, facts.table)[0]?.account ?? []))];
  return named.filter(
    (account) =>
      facts.mayRotate(facts.providerOf(account)) &&
      facts.pools.some((pool) => peersIn(pool, account, facts).length > 1),
  );
}

function winningUseOf(pool: AccountPool, route: ResolvedSummary, facts: AccountFacts): RoutingListRef | undefined {
  if (route.source === "rule" && route.matchedRuleId) {
    return enabledRules(facts).find((rule) => rule.id === route.matchedRuleId)?.use;
  }
  if (route.source === "pool_strategy" && pool.strategy.kind === "profile") {
    return { list: pool.strategy.profileId };
  }
  return route.source === "default" ? facts.table.default : undefined;
}

/** One resolved channel list names the same model on several accounts: channels ask them in the list's order. */
export function listOrdersAccounts(facts: AccountFacts, routes = channelRoutes(facts)): string[] {
  const models = routes.flatMap(({ pool, route }) => {
    const entries = writtenEntries(winningUseOf(pool, route, facts), facts.table);
    const [first] = entries;
    if (!first?.account || !facts.mayRotate(facts.providerOf(first.account))) {
      return [];
    }
    const peers = peersIn(pool, first.account, facts);
    const same = entries.flatMap((e) => (e.model === first.model ? (e.account ?? []) : []));
    return new Set(same.filter((id) => peers.includes(id))).size > 1 ? [route.primary] : [];
  });
  return [...new Set(models)];
}

function channelMatches(rule: RoutingRule, channels: readonly string[]): string[] {
  const placed = rule.when.filter((pred) => pred.provider === "channel" || pred.provider === "surface");
  const matches = placed.map((pred) => compilePredicate(pred).compiled);
  return placed.length === 0
    ? []
    : channels.filter((messageChannel) =>
        matches.every((p) => matchesPredicate(p, { surface: "messaging", messageChannel })),
      );
}

/** What a rule's other conditions ask for, as a chat it covers would have it. */
function contextBesideChannel(rule: RoutingRule): RoutingContext {
  const ctx: RoutingContext = {};
  for (const { provider, op = "eq", value } of rule.when) {
    const first = Array.isArray(value) ? value[0] : value;
    if (op === "matches" || !first) {
      continue;
    }
    if (provider === "voice") {
      ctx.voiceMode = first === "on";
    } else if (CTX_KEY[provider]) {
      ctx[CTX_KEY[provider]] = first;
    }
  }
  return ctx;
}

/** The different models of a route: one model on two accounts is still one. */
function modelsOf(route: ResolvedSummary | undefined): Set<string> {
  return new Set(route ? [route.primary, ...route.fallbacks].map((raw) => parseEntry(raw).model) : []);
}

export type SingleModelRule = { rule: RoutingRule; model: string; behindRule?: RoutingRule; behindPool?: boolean };

function singleModelIn(rule: RoutingRule, ctx: RoutingContext, facts: AccountFacts): SingleModelRule | undefined {
  const own = facts.resolve(ctx);
  if (own?.matchedRuleId !== rule.id || modelsOf(own).size !== 1) {
    return undefined;
  }
  // What stood behind the rule was read from the chat's key, agent and pool, which say no channel and no project.
  const behind = facts.resolve({
    ...ctx,
    surface: undefined,
    messageChannel: undefined,
    projectId: undefined,
    poolId: undefined,
    ...(own.poolId ? { resolvedPool: { poolId: own.poolId, source: "project" as const } } : {}),
  });
  // Its fallbacks alone followed the rule's model: its own first model never did.
  if (!behind?.fallbacks.some((raw) => parseEntry(raw).model !== own.primary)) {
    return undefined;
  }
  const behindRule =
    behind.source === "rule" ? enabledRules(facts).find((other) => other.id === behind.matchedRuleId) : undefined;
  return { rule, model: own.primary, behindRule, behindPool: behind.source === "pool_strategy" };
}

/** Channel rules a chat resolves to with one model, where another model stood behind them before. */
export function singleModelChannelRules(facts: AccountFacts): SingleModelRule[] {
  return enabledRules(facts).flatMap((rule) => {
    if (writtenEntries(rule.use, facts.table).length === 0) {
      return [];
    }
    const beside = contextBesideChannel(rule);
    for (const messageChannel of channelMatches(rule, facts.channels)) {
      for (const context of routedContexts(facts)) {
        const found = singleModelIn(rule, { ...context, ...beside, surface: "messaging", messageChannel }, facts);
        if (found) {
          return [found];
        }
      }
    }
    return [];
  });
}

/** A pool filled in order, with an account behind a router: chats return to their own account after a rest. */
export function poolsPassingOverRests(facts: AccountFacts): string[] {
  const routed = (pool: AccountPool) => pool.accountOrder.filter((id) => facts.routerOf(id) !== undefined);
  return facts.pools
    .filter((pool) => facts.fillsInOrder(pool) && routed(pool).some((id) => peersIn(pool, id, facts).length > 1))
    .map((pool) => pool.name);
}

export type AccountChat = {
  name: string;
  account: string;
  picked: boolean;
  poolId?: string;
  webRoute?: RouteEntry;
  channelRoute?: RouteEntry;
  /** The route without a channel or surface, which side questions followed before. */
  plainRoute?: RouteEntry;
};

export type ChatAccountChange = {
  chat: string;
  now: string;
  before: string;
  model: string;
  poolStepsIn: boolean;
  onRouter?: boolean;
  rule?: RoutingRule;
  namedBy?: NamedBy;
};

function sharesPool(
  chat: { account: string; poolId?: string },
  named: string,
  ownProvider: string | undefined,
  facts: AccountFacts,
): boolean {
  const order = facts.pools.find((pool) => pool.id === chat.poolId)?.accountOrder ?? [];
  return (
    ownProvider !== undefined &&
    facts.providerOf(named) === ownProvider &&
    order.includes(named) &&
    order.includes(chat.account)
  );
}

/** The account saved for a chat pays for its messages, jobs without a model, and (when direct) side questions. */
export function pickedAccountWins(chat: AccountChat, facts: AccountFacts): ChatAccountChange | undefined {
  const { account: named, model = "", rule, namedBy } = chat.webRoute ?? {};
  const router = facts.routerOf(chat.account);
  const provider = facts.pickedProviderOf(chat.account);
  if (!chat.picked || !named || named === chat.account || (router && router === facts.routerOf(named))) {
    return undefined;
  }
  if (!sharesPool(chat, named, provider, facts)) {
    return undefined;
  }
  return {
    chat: chat.name,
    now: chat.account,
    before: named,
    model,
    poolStepsIn: facts.mayRotate(provider),
    onRouter: router !== undefined,
    rule,
    namedBy,
  };
}

export type SideQuestionChange = {
  chat: string;
  now: string;
  before: string;
  model: string;
  /** The account Arc placed on the chat pays now, or paid before; otherwise it is one the routing names. */
  placedNow: boolean;
  placedBefore: boolean;
};

/** Who pays for a side question on a channel: its route now knows the channel, where it was read without one before. */
export function sideQuestionFollowsRule(chat: AccountChat, facts: AccountFacts): SideQuestionChange | undefined {
  const { channelRoute, plainRoute, account: placed } = chat;
  if (chat.picked || !channelRoute) {
    return undefined;
  }
  const provider = facts.providerOf(placed);
  const router = facts.routerOf(placed);
  // Accounts of one router stand in for each other, and the placed one goes first.
  const payer = (named: string | undefined) =>
    !named || (router && router === facts.routerOf(named) && facts.mayRotate(provider)) ? placed : named;
  const now = payer(channelRoute.account);
  // An account named beside another model never answered for this one.
  const before = payer(plainRoute?.model === channelRoute.model ? plainRoute.account : undefined);
  if (now === before || !sharesPool({ account: before, poolId: chat.poolId }, now, facts.providerOf(before), facts)) {
    return undefined;
  }
  const { model } = channelRoute;
  return { chat: chat.name, now, before, model, placedNow: now === placed, placedBefore: before === placed };
}
