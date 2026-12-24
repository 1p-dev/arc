/** Reads the routing, the accounts and the chats for the entry's part on accounts and models. Reads only. */

import { resolveAgentName } from "../../agents/agent-name.js";
import { listAgentIds } from "../../agents/agent-scope.js";
import { accountUsableInArc } from "../../agents/auth-profiles/account-use-refusal.js";
import { resolvePlacementStrategy, sessionAccountSource } from "../../agents/auth-profiles/place-session-account.js";
import { chatRoutabilityOfProfile } from "../../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { chatRoutingContext } from "../../agents/routing/chat-context.js";
import { listAccountPools } from "../../agents/routing/pools-store.js";
import type { RoutingContext } from "../../agents/routing/providers.js";
import { resolveRoute } from "../../agents/routing/router.js";
import { openRoutingStoreHandle, readRoutingTable } from "../../agents/routing/store.js";
import { accountDisplayName, authProfileDisplayName } from "../../canon/account-name.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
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
import type { EntryText } from "./wording.js";

/** The routes stored on chats that can name an account: by a written entry, or through a list. */
function readChatUses(): RoutingListRef[] {
  const sql = "SELECT use_json FROM routing_sessions WHERE use_json LIKE '%@%' OR use_json LIKE '%\"list\"%'";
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

function readChat(entry: SessionEntry, ctx: RoutingContext, facts: cases.AccountFacts): cases.AccountChat | undefined {
  const sessionKey = ctx.sessionId ?? "";
  const account = entry.authProfileOverride?.trim();
  const channel = entry.channel ?? entry.lastChannel;
  if (
    !account ||
    entry.modelOverride?.trim() ||
    isAcpSessionKey(sessionKey) ||
    entry.sessionTarget?.kind === "harness"
  ) {
    return undefined;
  }
  const toEntry = (r: cases.ResolvedSummary | undefined): cases.RouteEntry | undefined =>
    r && {
      model: r.primary,
      account: r.primaryAccount,
      rule: r.source === "rule" ? facts.table.rules?.find((c) => c.id === r.matchedRuleId) : undefined,
      namedBy: r.source === "pool_strategy" ? "pool" : r.source === "session" ? "chat" : undefined,
    };
  const web = facts.resolve(ctx);
  const ch =
    channel && facts.channels.includes(channel)
      ? facts.resolve({ ...ctx, surface: "messaging", messageChannel: channel })
      : undefined;
  // What a side question read before: the chat's key, agent, project and settled pool, and nothing about its channel.
  const plain =
    ch &&
    facts.resolve({
      sessionId: ctx.sessionId,
      agentId: ctx.agentId,
      projectId: ctx.projectId,
      ...(ch.poolId ? { resolvedPool: { poolId: ch.poolId, source: "project" as const } } : {}),
    });
  return {
    name: plainName(entry, sessionKey),
    account,
    picked: sessionAccountSource(entry) === "user",
    poolId: web?.poolId ?? ch?.poolId,
    webRoute: toEntry(web),
    channelRoute: toEntry(ch),
    plainRoute: toEntry(plain),
  };
}

export async function readAccountPart(deps: {
  cfg: PlayerOneConfig;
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
    picked: [],
    sideQuestions: [],
    channelStarts: cases.namedAccountStartsChannelChats(facts, routes),
    poolStepsIn: cases.poolStepsInForNamedAccount(facts),
    listOrders: cases.listOrdersAccounts(facts, routes),
    restingPools: cases.poolsPassingOverRests(facts),
    singleModelRules: cases.singleModelChannelRules(facts),
  };
  if (cases.namedAccounts(facts).length > 0) {
    // Only a rule tells a channel's route from the one read without it.
    const forSideQuestions = facts.table.rules?.some((rule) => rule.enabled !== false) === true;
    const wanted = ({ sessionKey }: ChatRef) => resolveThreadParentSessionKey(sessionKey) === null;
    const onUnreadable = (id: string) =>
      unread.add(`Agent **${resolveAgentName(cfg, id)}**: chat store couldn't be read.`);
    await walkChats(
      { ...deps, before: new Date().toISOString(), wanted, onUnreadable },
      ({ sessionKey, projectId }, agentId, entry) => {
        if (sessionAccountSource(entry) !== "user" && !forSideQuestions) {
          return;
        }
        const chat = readChat(entry, chatRoutingContext({ sessionKey, agentId, entry, projectId }), facts);
        changes.picked.push(...[chat && cases.pickedAccountWins(chat, facts)].flatMap((c) => c ?? []));
        changes.sideQuestions.push(...[chat && cases.sideQuestionFollowsRule(chat, facts)].flatMap((c) => c ?? []));
      },
    );
  }
  const accountName = (id: string) => {
    const credential = store.profiles[id];
    const email = credential && "email" in credential ? credential.email : undefined;
    return accountDisplayName({
      accountName: authProfileDisplayName(credential),
      email,
      providerName: providerConsumerLabel(credential?.provider),
    });
  };
  return accountUpgradeText(changes, accountName, [...unread]);
}
