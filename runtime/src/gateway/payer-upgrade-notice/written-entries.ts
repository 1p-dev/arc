/**
 * The entries of a routing list, and the ones a turn on Arc leaves out: those written for a coding harness, where the
 * list has one for Arc too. Pure and read-only.
 */

import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { listRefOnArc } from "../../agents/routing/entries-on-arc.js";
import { type AccountPool, DEFAULT_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import { compilePredicate, matchesPredicate, type RoutingContext } from "../../agents/routing/providers.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { ModelRoutingConfig, RoutingListRef, RoutingRule } from "../../config/types.model-routing.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { AccountFacts, ResolvedSummary, RouteEntry } from "./account-cases.js";

export function parseEntry(raw: string): RouteEntry {
  const { model, profile } = splitTrailingAuthProfile(splitTrailingThinkingLevel(raw).ref);
  return { model, account: profile };
}

/** `leftOut`: not read by a turn on Arc. `readable`: the router can read it at all. */
type WrittenEntry = { model: string; account?: string; harness?: string; leftOut: boolean; readable: boolean };

const isAuto = (use: RoutingListRef): boolean => "auto" in use;

/** Every entry of a list in its order, an Auto pick's included. */
function entriesAsWritten(use: RoutingListRef | undefined, table: ModelRoutingConfig): WrittenEntry[] {
  const models = (use && ("list" in use ? table.lists?.[use.list]?.models : "models" in use ? use.models : [])) ?? [];
  const onArc = listRefOnArc({ models });
  const read = new Set("models" in onArc ? onArc.models : []);
  return models.map((raw) => {
    const { harness, invalidThinking } = splitTrailingThinkingLevel(raw);
    return { ...parseEntry(raw), harness, leftOut: !read.has(raw), readable: invalidThinking === undefined };
  });
}

/** The entries a turn on Arc reads, in their order. None for an Auto pick, which has no order. */
export function writtenEntries(use: RoutingListRef | undefined, table: ModelRoutingConfig): RouteEntry[] {
  return use && isAuto(use)
    ? []
    : entriesAsWritten(use, table)
        .filter(({ leftOut }) => !leftOut)
        .map(({ model, account }) => ({ model, account }));
}

export const hasLeftOutEntry = (use: RoutingListRef, table: ModelRoutingConfig): boolean =>
  entriesAsWritten(use, table).some(({ leftOut }) => leftOut);

export const enabledRules = ({ table }: AccountFacts): RoutingRule[] =>
  (table.rules ?? []).filter((rule) => rule.enabled !== false);

const same = (one: RouteEntry, other: RouteEntry): boolean =>
  one.model === other.model && one.account === other.account;

type AskedList = { use: RoutingListRef; source: string; rule?: RoutingRule };

const answersWith = (list: AskedList, route: ResolvedSummary | undefined): boolean =>
  list.source === route?.source && list.rule?.id === route.matchedRuleId;

/** The lists the router asks for a context, in its order, up to the one that answers. */
function listsAsked(ctx: RoutingContext, route: ResolvedSummary | undefined, facts: AccountFacts): AskedList[] {
  const poolId = route?.poolId ?? ctx.resolvedPool?.poolId ?? ctx.poolId;
  const strategy = facts.pools.find(({ id }) => id === poolId)?.strategy;
  const own = ctx.sessionId ? facts.chatRouteOf?.(ctx.sessionId)?.use : undefined;
  const lists: AskedList[] = [
    ...(own ? [{ use: own, source: "session" }] : []),
    ...enabledRules(facts)
      .filter(({ when }) => when.every((pred) => matchesPredicate(compilePredicate(pred).compiled, ctx)))
      .map((rule) => ({ use: rule.use, source: "rule", rule })),
    ...(strategy?.kind === "profile" ? [{ use: { list: strategy.profileId }, source: "pool_strategy" }] : []),
    // A pool's own Auto pick is read whole, so it leaves nothing out.
    ...(strategy?.kind === "auto" ? [{ use: { auto: true as const }, source: "pool_strategy" }] : []),
    ...(facts.table.default ? [{ use: facts.table.default, source: "default" }] : []),
  ];
  const last = lists.findIndex((list) => answersWith(list, route));
  return last < 0 ? lists : lists.slice(0, last + 1);
}

/**
 * Whether a list with an entry Arc leaves out now had a say in this route ahead of the entry that answers. What
 * answered before is then not known from the settings, and nothing is said of it.
 */
export function leftOutAhead(ctx: RoutingContext, route: ResolvedSummary, facts: AccountFacts): boolean {
  const answers = { model: route.primary, account: route.primaryAccount };
  return listsAsked({ ...ctx, poolId: ctx.poolId ?? route.poolId }, route, facts).some((list) => {
    const entries = entriesAsWritten(list.use, facts.table);
    const ordered = answersWith(list, route) && !isAuto(list.use);
    const at = ordered ? entries.findIndex((entry) => same(entry, answers)) : -1;
    return entries.slice(0, at < 0 ? entries.length : at).some(({ leftOut }) => leftOut);
  });
}

/**
 * The list asked for a context that has an entry Arc leaves out now, and another model than `model` after its first
 * entry as written. A short name is passed over, since it may stand for the same model.
 */
export function furtherDown(
  ctx: RoutingContext,
  route: ResolvedSummary | undefined,
  model: string,
  facts: AccountFacts,
): AskedList | undefined {
  return listsAsked(ctx, route, facts).find(({ use }) => {
    const entries = entriesAsWritten(use, facts.table);
    const others = entries.slice(1).filter((entry) => entry.readable && entry.model.includes("/"));
    return entries.some(({ leftOut }) => leftOut) && others.some((entry) => entry.model !== model);
  });
}

/** A list and its entries for coding harnesses that a turn on Arc leaves out now. */
export type SkippedEntries = {
  /** `unpickable`: its account is gone, off or paused, so no chat can be put on it. */
  entries: { harness: string; model: string; account?: string; unpickable?: true }[];
  /** `first`: ahead of what answers on Arc, or in an Auto pick. `fails`: only asked when a model ahead can't answer. */
  when: "first" | "fails";
  auto?: true;
  /** Where the list is: a rule, a pool's own routing or one chat's (by name). None: the default. */
  rule?: RoutingRule;
  poolRouting?: string;
  chat?: string;
  /** The pools its chats can pay from. */
  poolIds: string[];
  /** The account that the first entry Arc reads names, which it may use though it is only used when picked. */
  named?: RouteEntry;
};

type Place = Pick<SkippedEntries, "rule" | "poolRouting" | "chat">;

/** Whether an account of the pool can answer for an entry now. `onPurpose`: also one Arc uses only when picked. */
function canPay({ model, account }: RouteEntry, pool: AccountPool, facts: AccountFacts, onPurpose: boolean): boolean {
  if (account) {
    const provider = onPurpose ? facts.pickedProviderOf(account) : facts.providerOf(account);
    return provider !== undefined && pool.accountOrder.includes(account);
  }
  const provider = normalizeProviderIdForAuth(model.split("/", 1)[0] ?? "");
  return pool.accountOrder.some((id) => facts.providerOf(id) === provider);
}

function skippedIn(
  use: RoutingListRef | undefined,
  place: Place,
  pools: readonly AccountPool[],
  facts: AccountFacts,
  /** A person chose the chat's route: its first entry also runs on an account Arc uses only when picked. */
  chosen = false,
): SkippedEntries[] {
  const entries = entriesAsWritten(use, facts.table);
  const own = entries.filter(({ leftOut, readable }) => !leftOut && readable);
  const [firstOwn] = own;
  if (!use || !firstOwn || own.length === entries.length) {
    return [];
  }
  const onPurpose = chosen && !isAuto(use);
  const pays = (entry: WrittenEntry, pool: AccountPool) =>
    canPay(entry, pool, facts, onPurpose && entry === entries[0]);
  // A chat's own route is asked in its order, also where it is an Auto pick.
  const auto = isAuto(use) && place.chat === undefined;
  const start = entries.findIndex((entry) => same(entry, firstOwn));
  // Arc still asks an entry for a harness that its own list repeats.
  const kept = new Set(entries.filter((entry) => own.some((other) => same(other, entry))));
  const first: WrittenEntry[] = [];
  const fails: WrittenEntry[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!entry.leftOut) {
      continue;
    }
    const before = entries.slice(0, index).filter((other) => kept.has(other));
    const next = entries.slice(index).find((other) => own.includes(other));
    if (auto) {
      first.push(...(kept.has(entry) ? [] : [entry]));
    } else if (index < start) {
      first.push(entry);
    } else if (index > start && ![...before, ...(next ? [next] : [])].some((other) => same(other, entry))) {
      // Where no account can pay for the ones ahead of it, it was the first that could answer.
      const leads = pools.some((pool) => pays(entry, pool) && !before.some((other) => pays(other, pool)));
      (leads ? first : fails).push(entry);
    }
  }
  const named =
    firstOwn.account && pools.some((pool) => canPay(firstOwn, pool, facts, onPurpose)) ? firstOwn : undefined;
  const told = (when: SkippedEntries["when"], found: WrittenEntry[]): SkippedEntries[] =>
    found.length === 0
      ? []
      : [
          {
            ...place,
            entries: found.map(({ harness = "", model, account }) => ({
              harness,
              model,
              account,
              ...(account && !facts.pickedProviderOf(account) ? { unpickable: true as const } : {}),
            })),
            when,
            ...(auto ? { auto } : {}),
            // Until a pool is stored, chats pay from the Default Pool.
            poolIds: pools.length > 0 ? pools.map(({ id }) => id) : [DEFAULT_ACCOUNT_POOL_ID],
            ...(named ? { named: { model: named.model, account: named.account } } : {}),
          },
        ];
  return [...told("first", first), ...told("fails", fails)];
}

const forHarnesses = (scope: string): boolean => scope.trim().toLowerCase().startsWith("harness:");

/** Whether a rule is only for work on a coding harness. */
const onlyForHarnesses = ({ when }: RoutingRule): boolean =>
  when.some(
    ({ provider, op, value }) => provider === "scope" && op !== "matches" && [value].flat().every(forHarnesses),
  );

/** Whether a rule covers channel messages alone, whose next model was never read from it. */
const onlyForChannels = ({ when }: RoutingRule): boolean =>
  when.some(
    (pred) =>
      (pred.provider === "channel" &&
        !matchesPredicate(compilePredicate(pred).compiled, { messageChannel: INTERNAL_MESSAGE_CHANNEL })) ||
      (pred.provider === "surface" && pred.op !== "matches" && [pred.value].flat().every((v) => v === "messaging")),
  );

/** The default, the rules and the pools' own routing with an entry Arc leaves out now. */
export function skippedInLists(facts: AccountFacts): SkippedEntries[] {
  const ofRules = enabledRules(facts).flatMap((rule) => {
    const byPool = rule.when
      .filter(({ provider }) => provider === "pool")
      .map((pred) => compilePredicate(pred).compiled);
    const pools = facts.pools.filter(({ id }) => byPool.every((pred) => matchesPredicate(pred, { poolId: id })));
    if (onlyForHarnesses(rule) || (byPool.length > 0 && pools.length === 0)) {
      return [];
    }
    return skippedIn(rule.use, { rule }, pools, facts).filter(({ when }) => when === "first" || !onlyForChannels(rule));
  });
  const ofPools = facts.pools.flatMap((pool) =>
    pool.strategy.kind === "profile"
      ? skippedIn({ list: pool.strategy.profileId }, { poolRouting: pool.name }, [pool], facts)
      : [],
  );
  return [...skippedIn(facts.table.default, {}, facts.pools, facts), ...ofRules, ...ofPools];
}

/** The same for the routing a chat carries of its own. */
export function skippedInChat(name: string, ctx: RoutingContext, facts: AccountFacts): SkippedEntries[] {
  const own = ctx.sessionId ? facts.chatRouteOf?.(ctx.sessionId) : undefined;
  if (!own || !hasLeftOutEntry(own.use, facts.table)) {
    return [];
  }
  const poolId = facts.resolve(ctx)?.poolId ?? ctx.poolId;
  const pools = facts.pools.filter(({ id }) => id === poolId);
  return skippedIn(own.use, { chat: name }, pools.length > 0 ? pools : facts.pools, facts, own.setBy !== undefined);
}
