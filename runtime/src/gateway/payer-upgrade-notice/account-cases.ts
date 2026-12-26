/** Routing settings that change which account pays or can end a message with an error. Pure and read-only. */

import type { AccountPool } from "../../agents/routing/pools-store.js";
import { compilePredicate, matchesPredicate, type RoutingContext } from "../../agents/routing/providers.js";
import type { ModelRoutingConfig, RoutingListRef, RoutingRule } from "../../config/types.model-routing.js";
import {
  enabledRules,
  furtherDown,
  hasLeftOutEntry,
  leftOutAhead,
  parseEntry,
  type SkippedEntries,
  writtenEntries,
} from "./written-entries.js";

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
  /** The route one chat carries of its own. `setBy`: who chose it, where a person did. */
  chatRouteOf?: (sessionKey: string) => { use: RoutingListRef; setBy?: string } | undefined;
  providerOf: (profileId: string) => string | undefined;
  pickedProviderOf: (profileId: string) => string | undefined;
  routerOf: (profileId: string) => string | undefined;
  mayRotate: (provider: string | undefined) => boolean;
  fillsInOrder: (pool: AccountPool) => boolean;
  resolve: (ctx: RoutingContext) => ResolvedSummary | undefined;
};

/** What named the route's account, where it isn't a rule or the default: the pool's own list, or the chat's own route. */
export type NamedBy = "pool" | "chat";

export type RouteEntry = {
  model: string;
  account?: string;
  rule?: RoutingRule;
  namedBy?: NamedBy;
  /** Another entry of the list may have answered before (`leftOutAhead`): no account is given. */
  unsure?: true;
};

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

export type ChannelRoute = { pool: AccountPool; route: ResolvedSummary; unsure: boolean };

/** The route a new chat gets on each channel in use, in each pool. */
export function channelRoutes(facts: AccountFacts): ChannelRoute[] {
  const contexts = routedContexts(facts);
  return facts.channels.flatMap((messageChannel) =>
    facts.pools.flatMap((pool) =>
      contexts.flatMap((context) => {
        const ctx: RoutingContext = {
          ...context,
          surface: "messaging",
          messageChannel,
          poolId: pool.id,
          // The pool itself is the question here, so no project's list may set it aside.
          sessionPoolAssignedBy: "operator",
        };
        const route = facts.resolve(ctx);
        return route ? [{ pool, route, unsure: leftOutAhead(ctx, route, facts) }] : [];
      }),
    ),
  );
}

/** New channel chats start on the named account where another account in the pool could otherwise be chosen. */
export function namedAccountStartsChannelChats(facts: AccountFacts, routes = channelRoutes(facts)): string[] {
  const accounts = routes.flatMap(({ pool, route, unsure }) => {
    // Where they started before isn't known then; the list has a line of its own.
    const account = unsure ? undefined : route.primaryAccount;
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

export type SingleModelRule = {
  rule: RoutingRule;
  model: string;
  behindRule?: RoutingRule;
  behindPool?: boolean;
  /** The list behind has an entry Arc leaves out now, so which of its models came next isn't said. */
  further?: boolean;
  /** The rule also lists models for a coding harness. */
  harnessToo?: boolean;
};

function singleModelIn(rule: RoutingRule, ctx: RoutingContext, facts: AccountFacts): SingleModelRule | undefined {
  const own = facts.resolve(ctx);
  if (own?.matchedRuleId !== rule.id || modelsOf(own).size !== 1) {
    return undefined;
  }
  // What stood behind the rule was read from the chat's key, agent and pool, which say no channel and no project.
  const asked: RoutingContext = {
    ...ctx,
    surface: undefined,
    messageChannel: undefined,
    projectId: undefined,
    poolId: undefined,
    ...(own.poolId ? { resolvedPool: { poolId: own.poolId, source: "project" as const } } : {}),
  };
  const behind = facts.resolve(asked);
  const further = furtherDown(asked, behind, own.primary, facts);
  // Its fallbacks alone followed the rule's model: its own first model never did.
  if (!further && !behind?.fallbacks.some((raw) => parseEntry(raw).model !== own.primary)) {
    return undefined;
  }
  const source = further?.source ?? behind?.source;
  const behindRule =
    further?.rule ??
    (source === "rule" ? enabledRules(facts).find((other) => other.id === behind?.matchedRuleId) : undefined);
  const harnessToo = hasLeftOutEntry(rule.use, facts.table);
  const behindPool = source === "pool_strategy";
  return { rule, model: own.primary, behindRule, behindPool, further: further !== undefined, harnessToo };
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
  poolId?: string;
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
    poolId: chat.poolId,
    poolStepsIn: facts.mayRotate(provider),
    onRouter: router !== undefined,
    rule,
    namedBy,
  };
}

/** What another account pays for in a chat: its messages from the web app, and its side questions. */
export type PlacedUse = "web" | "side";

export type PlacedAccountChange = {
  chat: string;
  now: string;
  before: string;
  model: string;
  poolId?: string;
  uses: PlacedUse[];
  /** `model` is the one the chat runs on its channel. */
  onChannel: boolean;
};

/**
 * The account Arc placed on a chat goes before the one the routing names, as for a message on a channel. Before,
 * messages from the web app and side questions asked the named one. A side question read its route without a channel.
 */
export function placedAccountWins(chat: AccountChat, facts: AccountFacts): PlacedAccountChange[] {
  const { webRoute, channelRoute, plainRoute, account: placed, poolId } = chat;
  if (chat.picked) {
    return [];
  }
  const provider = facts.providerOf(placed);
  const router = facts.routerOf(placed);
  const change = (use: PlacedUse, before: string | undefined, model = ""): PlacedAccountChange[] => {
    // Accounts of one router stood in for each other, and the placed one went first.
    const placedPaid = router && router === facts.routerOf(before ?? "") && facts.mayRotate(provider);
    return !before || before === placed || placedPaid || !sharesPool(chat, before, provider, facts)
      ? []
      : [{ chat: chat.name, now: placed, before, model, poolId, uses: [use], onChannel: false }];
  };
  const web = change("web", webRoute?.account, webRoute?.model);
  const asked = channelRoute ?? webRoute;
  // An account named beside another model never answered for this one.
  const answered = !asked?.unsure && plainRoute?.model === asked?.model;
  const side = change("side", answered ? plainRoute?.account : undefined, asked?.model).map((found) => ({
    ...found,
    onChannel: channelRoute !== undefined,
  }));
  return web[0] && web[0].before === side[0]?.before ? [{ ...web[0], uses: ["web", "side"] }] : [...web, ...side];
}

/** The pools the changed chats and lists, and the accounts the routing names, pay from. */
export function poolsPaying(
  changes: {
    picked: readonly ChatAccountChange[];
    placed: readonly PlacedAccountChange[];
    channelStarts: readonly string[];
    poolStepsIn: readonly string[];
    skipped: readonly SkippedEntries[];
  },
  { pools }: AccountFacts,
): string[] {
  const named = [...changes.channelStarts, ...changes.poolStepsIn];
  const ofChats = [...changes.picked, ...changes.placed].flatMap(({ poolId }) => poolId ?? []);
  const ofLists = changes.skipped.flatMap(({ poolIds }) => poolIds);
  const ofNamed = pools.filter(({ accountOrder }) => named.some((id) => accountOrder.includes(id))).map(({ id }) => id);
  return [...new Set([...ofChats, ...ofLists, ...ofNamed])];
}
