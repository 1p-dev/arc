/** Reads the routing, the accounts and the chats for the entry's part on accounts and models. Reads only. */

import { resolveAgentName } from "../../agents/agent-name.js";
import { listAgentIds } from "../../agents/agent-scope.js";
import { accountUsableInArc } from "../../agents/auth-profiles/account-use-refusal.js";
import { resolvePlacementStrategy, sessionAccountSource } from "../../agents/auth-profiles/place-session-account.js";
import { chatRoutabilityOfProfile, storedProfileCanBill } from "../../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { chatRoutingContext } from "../../agents/routing/chat-context.js";
import { listAccountPools } from "../../agents/routing/pools-store.js";
import type { RoutingContext } from "../../agents/routing/providers.js";
import { resolveRoute } from "../../agents/routing/router.js";
import { getSessionRouteEntry, openRoutingStoreHandle, readRoutingTable } from "../../agents/routing/store.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import { listPotentialConfiguredChannelIds } from "../../channels/config-presence.js";
import { isChannelConfigured } from "../../config/channel-configured.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { RoutingListRef } from "../../config/types.model-routing.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { isAcpSessionKey, resolveThreadParentSessionKey } from "../../sessions/session-key-utils.js";
import * as cases from "./account-cases.js";
import { type AccountChanges, accountUpgradeText } from "./account-wording.js";
import { type ChatRef, walkChats } from "./chat-walk.js";
import { accountNameIn, accountsBillingIn } from "./what-stays.js";
import type { EntryText } from "./wording.js";
import { hasLeftOutEntry, leftOutAhead, skippedInChat, skippedInLists } from "./written-entries.js";

/** The routes stored on chats that can name an account or a coding harness: by a written entry, or through a list. */
function readChatUses(): RoutingListRef[] {
  const sql =
    "SELECT use_json FROM routing_sessions WHERE use_json LIKE '%@%' OR use_json LIKE '%harness=%' OR use_json LIKE '%\"list\"%'";
  const rows = (openRoutingStoreHandle()?.stmt(sql).all() ?? []) as Array<{ use_json: string }>;
  return rows.flatMap(({ use_json }) => {
    try {
      return [JSON.parse(use_json) as RoutingListRef];
    } catch {
      return [];
    }
  });
}

function readFacts(cfg: PlayerOneConfig, store: AuthProfileStore): cases.AccountFacts {
  const providerIf = (id: string, usable: boolean) => {
    const provider = store.profiles[id]?.provider;
    const paused = isOperatorDisableActive(store.operatorDisabled?.[id], Date.now());
    return provider && usable && !paused ? normalizeProviderIdForAuth(provider) : undefined;
  };
  const resolve = (context: RoutingContext): cases.ResolvedSummary | undefined => {
    const route = resolveRoute({ cfg, context });
    if (route.source === "none") {
      return undefined;
    }
    return {
      primary: `${route.primary.provider}/${route.primary.model}`,
      fallbacks: route.fallbacks,
      primaryAccount: route.primaryProfileId,
      source: route.source,
      matchedRuleId: route.matchedRuleId,
      poolId: route.poolId,
    };
  };
  return {
    table: readRoutingTable(),
    pools: listAccountPools(),
    channels: listPotentialConfiguredChannelIds(cfg).filter((id) => isChannelConfigured(cfg, id)),
    agentIds: listAgentIds(cfg),
    projectIds: (getPlayerOneDb().prepare("SELECT id FROM projects").all() as Array<{ id: string }>).map((p) => p.id),
    chatUses: readChatUses(),
    chatRouteOf: getSessionRouteEntry,
    providerOf: (id) => providerIf(id, chatRoutabilityOfProfile({ store, profileId: id })?.routable === true),
    pickedProviderOf: (id) => providerIf(id, accountUsableInArc(store, id)),
    routerOf: (id) => {
      const cred = store.profiles[id];
      return isVirtualAccountCredential(cred) ? cred.via.connectionProfileId : undefined;
    },
    mayRotate: (provider) => Boolean(provider) && curatedProviderAccount(provider ?? "")?.noAccountRotation !== true,
    fillsInOrder: (pool) => resolvePlacementStrategy(cfg, { poolId: pool.id }) === "fill",
    resolve,
  };
}

/** A chat's name as plain words: people outside can name a channel's chat, and the Inbox draws markdown and links. */
function plainName(entry: SessionEntry, sessionKey: string): string {
  const name = entry.title?.trim() || entry.displayName?.trim() || entry.label?.trim() || sessionKey;
  const plain = name
    .replace(/[\\`*_~[\]()<>|#\s]+/gu, " ")
    // A written-out character (`&colon;`) is read as the character itself.
    .replace(/&(?=\w+;)/gu, " ")
    .replace(/:\/\//gu, ": ")
    .replace(/www\./giu, "www ")
    .replace(/@/gu, " at ")
    .trim()
    .slice(0, 80);
  return plain || "without a name";
}

/** A chat on Arc whose model comes from the routing. */
const followsRouting = (entry: SessionEntry, sessionKey: string): boolean =>
  !entry.modelOverride?.trim() && !entry.acp && !isAcpSessionKey(sessionKey) && entry.sessionTarget?.kind !== "harness";

function readChat(entry: SessionEntry, ctx: RoutingContext, facts: cases.AccountFacts): cases.AccountChat | undefined {
  const sessionKey = ctx.sessionId ?? "";
  const account = entry.authProfileOverride?.trim();
  const channel = entry.channel ?? entry.lastChannel;
  if (!account || !followsRouting(entry, sessionKey)) {
    return undefined;
  }
  const read = (context: RoutingContext): { route?: cases.ResolvedSummary; entry?: cases.RouteEntry } => {
    const route = facts.resolve(context);
    if (!route) {
      return {};
    }
    if (leftOutAhead(context, route, facts)) {
      return { route, entry: { model: route.primary, unsure: true } };
    }
    const rule =
      route.source === "rule"
        ? facts.table.rules?.find((candidate) => candidate.id === route.matchedRuleId)
        : undefined;
    const namedBy = route.source === "pool_strategy" ? "pool" : route.source === "session" ? "chat" : undefined;
    return { route, entry: { model: route.primary, account: route.primaryAccount, rule, namedBy } };
  };
  const web = read(ctx);
  const onChannel =
    channel && facts.channels.includes(channel)
      ? read({ ...ctx, surface: "messaging", messageChannel: channel })
      : undefined;
  // What a side question read before: the chat's key, agent, project and settled pool, and nothing about its channel.
  const settled = onChannel?.route?.poolId ?? web.route?.poolId;
  const plain = read({
    sessionId: ctx.sessionId,
    agentId: ctx.agentId,
    projectId: ctx.projectId,
    ...(settled ? { resolvedPool: { poolId: settled, source: "project" as const } } : {}),
  });
  return {
    name: plainName(entry, sessionKey),
    account,
    picked: sessionAccountSource(entry) === "user",
    poolId: web.route?.poolId ?? onChannel?.route?.poolId,
    webRoute: web.entry,
    channelRoute: onChannel?.entry,
    plainRoute: plain.entry,
  };
}

export async function readAccountPart(deps: {
  cfg: PlayerOneConfig;
  updatedOn: string;
  isStopped?: () => boolean;
}): Promise<EntryText | undefined> {
  const { cfg } = deps;
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  if (!openRoutingStoreHandle() || getAuthStoreLoadError()) {
    throw new Error("routing or accounts can't be read");
  }
  const facts = readFacts(cfg, store);
  const routes = cases.channelRoutes(facts);
  const unread = new Set<string>();
  const changes: AccountChanges = {
    since: deps.updatedOn,
    picked: [],
    placed: [],
    channelStarts: cases.namedAccountStartsChannelChats(facts, routes),
    poolStepsIn: cases.poolStepsInForNamedAccount(facts),
    listOrders: cases.listOrdersAccounts(facts, routes),
    singleModelRules: cases.singleModelChannelRules(facts),
    skipped: skippedInLists(facts),
  };
  const { chatUses = [], table } = facts;
  if (cases.namedAccounts(facts).length > 0 || chatUses.some((use) => hasLeftOutEntry(use, table))) {
    const wanted = ({ sessionKey }: ChatRef) => resolveThreadParentSessionKey(sessionKey) === null;
    const onUnreadable = (id: string) =>
      unread.add(`Agent **${resolveAgentName(cfg, id)}**: chat store couldn't be read.`);
    await walkChats(
      { ...deps, before: new Date().toISOString(), wanted, onUnreadable },
      ({ sessionKey, projectId }, agentId, entry) => {
        const ctx = chatRoutingContext({ sessionKey, agentId, entry, projectId });
        const chat = readChat(entry, ctx, facts);
        if (followsRouting(entry, sessionKey)) {
          changes.skipped.push(...skippedInChat(plainName(entry, sessionKey), ctx, facts));
        }
        changes.picked.push(...[chat && cases.pickedAccountWins(chat, facts)].flatMap((c) => c ?? []));
        changes.placed.push(...(chat ? cases.placedAccountWins(chat, facts) : []));
      },
    );
  }
  const accountName = (id: string) => (store.profiles[id] ? accountNameIn(store, id) : "an account Arc doesn't have");
  // Every account of those pools: a next model can be another provider's.
  const inPools = cases.poolsPaying(changes, facts).flatMap((id) => accountsBillingIn(id, [], facts.pools, store));
  // An account picked for a chat, or named in a list, pays also where Arc wouldn't use it by itself.
  const onPurpose = [
    ...changes.picked,
    ...changes.skipped.flatMap(({ named: on }) => (on?.account ? [{ now: on.account, model: on.model }] : [])),
  ];
  const named = onPurpose.filter(({ now, model }) => {
    const slash = model.indexOf("/");
    return storedProfileCanBill(store, now, model.slice(slash + 1), model.slice(0, slash));
  });
  const billing = [...new Set([...named.map(({ now }) => now), ...inPools])];
  return accountUpgradeText(changes, accountName, billing, [...unread]);
}
