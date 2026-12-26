/**
 * One bell notice for each router whose plain connection was switched off: which saved choices now use an account of
 * the same router, which account, and where to change each. What changed is saved before the rewrite
 * (`agents/auth-profiles/router-switch-off.ts`); this names it and rings once the rewrite is done, from a sync at once
 * and after a restart once the bell is up.
 */

import { isVirtualAccountRoutableForChat } from "../agents/auth-profiles/migrate-saved-choices.js";
import { isSavedChoicesRepairPendingNow } from "../agents/auth-profiles/migrate-virtual-accounts.js";
import { isPlainConnectionOn } from "../agents/auth-profiles/routability.js";
import {
  dropRouterSwitchOffNotice,
  listRouterSwitchOffNotices,
  type RouterSwitchOffNotice,
  setRouterSwitchOffFinishedListener,
  type SwitchOffChange,
  type SwitchOffPlace,
} from "../agents/auth-profiles/router-switch-off.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { plainConnectionServes } from "../agents/routing/plain-connection-serves.js";
import { type AccountPool, listAccountPools, readAgentPoolStrict } from "../agents/routing/pools-store.js";
import { authProfileDisplayName } from "../canon/account-name.js";
import {
  describeProviderAccount,
  type ProviderAccountKindHint,
  providerConsumerLabel,
} from "../canon/provider-account-subject.js";
import { isRoutingKind, ROUTING_KIND_LABELS } from "../canon/routing-kinds.js";
import { findOpenOperatorEntryByDedupeKey, notifyOperator } from "../channels/operator/registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("gateway/router-switch-off");

const EMAIL_IN_TEXT = /[^\s@]+@[^\s@]+\.[^\s@]+/u;

/** A name someone typed, unless it holds an email address, which a notice never shows. */
function shownName(name: string | undefined): string | undefined {
  const trimmed = name?.trim();
  return trimmed && !EMAIL_IN_TEXT.test(trimmed) ? trimmed : undefined;
}

/** `Rule "nights"`, or with no name to show, `A rule`. */
function named(what: string, name: string): string {
  const shown = shownName(name);
  return shown ? `${what} "${shown}"` : `${/^[aeiou]/iu.test(what) ? "An" : "A"} ${what.toLowerCase()}`;
}

const PLACES: Record<SwitchOffPlace, { where: string; label: (change: SwitchOffChange) => string }> = {
  default: { where: "in Admin → Routing", label: () => "Default order" },
  rule: { where: "in Admin → Routing", label: (change) => named("Rule", change.name) },
  list: { where: "in Admin → Routing", label: (change) => named("Profile", change.name) },
  kind: {
    where: "in Admin → Routing",
    label: (change) => (isRoutingKind(change.id) ? ROUTING_KIND_LABELS[change.id] : named("Kind", change.name)),
  },
  ignored: { where: "in Admin → Routing", label: () => "Ignored models" },
  pool: { where: "in Admin → Accounts & Pools", label: (change) => named("Account pool", change.name) },
  agent: { where: "on the agent's own page", label: (change) => named("Agent", change.name) },
  setting: { where: "in the settings file, 1p.json", label: (change) => named("Setting", change.name) },
  // The path itself can hold a phone number or a chat id: only the channel is named.
  channel: { where: "in the settings file, 1p.json", label: (change) => named("Channel", change.name) },
  "chat-route": { where: "in the chat itself", label: () => "Chats with their own routing" },
};

function accountName(store: AuthProfileStore, profileId: string): string {
  const credential = store.profiles[profileId];
  return describeProviderAccount({
    profileId,
    provider: credential?.provider,
    accountName: shownName(authProfileDisplayName(credential)),
    // A sign-in types its extra fields as unknown; an unknown kind reads as no kind.
    ...(credential && "accountKind" in credential
      ? { accountKind: credential.accountKind as ProviderAccountKindHint | undefined }
      : {}),
  }).subject;
}

/** The pool a choice is used in: a pool's own, an agent's, else the Default Pool. */
function poolOf(change: SwitchOffChange, pools: readonly AccountPool[]): AccountPool | undefined {
  const agentId = change.place === "agent" ? /^(?:harness|agents\.list)\.([^.]+)/u.exec(change.id)?.[1] : undefined;
  const bound = agentId ? readAgentPoolStrict(agentId) : undefined;
  const id = change.place === "pool" ? change.id : bound?.status === "present" ? bound.poolId : undefined;
  return pools.find((pool) => (id ? pool.id === id : pool.isDefault));
}

/** The accounts that can serve a choice: in its pool (an install without pools has none to be in), and used by themselves. */
function usableAccounts(change: SwitchOffChange, store: AuthProfileStore): string[] {
  const pools = listAccountPools();
  const pool = poolOf(change, pools);
  return change.accounts.filter(
    (id) =>
      store.profiles[id] !== undefined &&
      (pools.length === 0 || pool?.accountOrder.includes(id)) &&
      isVirtualAccountRoutableForChat(store, id, Date.now()),
  );
}

/** The accounts a choice uses now, in order; accounts that read the same are counted, not repeated. */
function accountNames(changes: readonly SwitchOffChange[], store: AuthProfileStore, router: string): string {
  const ids = new Set(changes.flatMap((change) => usableAccounts(change, store)));
  const providers = new Set(changes.flatMap((change) => change.providers ?? []));
  const counts = new Map<string, number>();
  for (const name of [
    ...[...ids].map((id) => accountName(store, id)),
    ...[...providers].map((provider) => `${providerConsumerLabel(provider)} · via ${router}`),
  ]) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (counts.size === 0) {
    const pools = listAccountPools();
    const where = changes.some((change) => poolOf(change, pools)?.isDefault) ? "in the Default Pool" : "there";
    return `moved, but none of the router's accounts can be used ${where} yet`;
  }
  return [...counts].map(([name, count]) => (count > 1 ? `${name} (${count} accounts)` : name)).join(", then ");
}

/** The notice's words. */
export function routerSwitchOffMessage(
  notice: RouterSwitchOffNotice,
  store: AuthProfileStore,
  connectionProfileId: string,
): string {
  const connection = store.profiles[connectionProfileId];
  const router = describeProviderAccount({
    profileId: connectionProfileId,
    provider: connection?.provider,
    accountName: shownName(authProfileDisplayName(connection)),
  }).subject;
  const byWhere = new Map<string, Map<string, SwitchOffChange[]>>();
  for (const [place, { where, label }] of Object.entries(PLACES)) {
    for (const change of notice.changes.filter((item) => item.place === place)) {
      const lines = byWhere.get(where) ?? new Map<string, SwitchOffChange[]>();
      const line = label(change);
      lines.set(line, [...(lines.get(line) ?? []), change]);
      byWhere.set(where, lines);
    }
  }
  const sections = [...byWhere].map(([where, lines]) =>
    [
      `Change these ${where}:`,
      ...[...lines].map(([line, changes]) => {
        const count = line.startsWith("Chats ") && changes.length > 1 ? ` (${changes.length})` : "";
        return `- ${line}${count}: ${accountNames(changes, store, router)}`;
      }),
    ].join("\n"),
  );
  if (plainConnectionServes(store, connectionProfileId)) {
    return [
      `${router}'s accounts are now separate accounts in Arc. Its shared connection was switched off and is on again. The saved choices below had already moved to an account of the same router, and stay there.`,
      ...sections,
      "Nothing else moves. A chat with its own model picked on that connection keeps it.",
    ].join("\n\n");
  }
  const opening = isPlainConnectionOn(store, connectionProfileId)
    ? `${router}'s accounts are now separate accounts in Arc. The saved choices below used its shared connection and now use an account of the same router, also while that connection is on.`
    : `${router}'s accounts are now separate accounts in Arc, so its shared connection is switched off. The saved choices below used that connection and now use an account of the same router.`;
  return [
    opening,
    ...sections,
    "A chat with its own model picked on that connection changes the same way on its next turn, and says so. A coding harness's chat keeps its pick.",
  ].join("\n\n");
}

export type RouterSwitchOffNoticeDeps = {
  list: () => Map<string, RouterSwitchOffNotice>;
  drop: (connectionProfileId: string) => void;
  readStore: () => AuthProfileStore;
  stillPending: (connectionProfileId: string) => boolean;
  /** Whether this very notice is already in the bell: it rang, and a restart came before it was dropped. */
  alreadyRung: (dedupeKey: string) => boolean;
  notify: (message: string, dedupeKey: string) => Promise<unknown>;
};

const productionDeps: RouterSwitchOffNoticeDeps = {
  list: listRouterSwitchOffNotices,
  drop: dropRouterSwitchOffNotice,
  readStore: () => ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }),
  stillPending: (connectionProfileId) => isSavedChoicesRepairPendingNow(connectionProfileId),
  alreadyRung: (dedupeKey) => findOpenOperatorEntryByDedupeKey(dedupeKey) !== undefined,
  notify: (message, dedupeKey) =>
    notifyOperator({ message, source: { kind: "agent", agentId: "system" }, urgency: "normal", dedupeKey }),
};

async function ringFinished(deps: RouterSwitchOffNoticeDeps): Promise<void> {
  const failed = (err: unknown): void =>
    log.warn(`evt=router_switch_off_announce_failed error=${formatErrorMessage(err)}`);
  let notices: Map<string, RouterSwitchOffNotice>;
  try {
    notices = deps.list();
  } catch (err) {
    failed(err);
    return;
  }
  for (const [connectionProfileId, notice] of notices) {
    try {
      const store = deps.readStore();
      // Not finished yet, or the connection is not there to name (removed, or the store cannot be read now).
      if (!store.profiles[connectionProfileId] || deps.stillPending(connectionProfileId)) {
        continue;
      }
      const dedupeKey = `router-switch-off:${connectionProfileId}:${notice.at}`;
      if (!deps.alreadyRung(dedupeKey)) {
        await deps.notify(routerSwitchOffMessage(notice, store, connectionProfileId), dedupeKey);
      }
      deps.drop(connectionProfileId);
      log.info(`evt=router_switch_off_announced changes=${notice.changes.length}`);
    } catch (err) {
      failed(err);
    }
  }
}

let ringing: Promise<void> = Promise.resolve();

/** Rings the notice of each router whose saved choices are all rewritten. One pass at a time, so none rings twice. */
export function announceRouterSwitchOffs(deps: RouterSwitchOffNoticeDeps = productionDeps): Promise<void> {
  ringing = ringing.then(() => ringFinished(deps));
  return ringing;
}

/** At boot, once the bell is up: rings what an earlier run left, and from then on each router as it finishes. */
export async function startRouterSwitchOffNotices(): Promise<void> {
  setRouterSwitchOffFinishedListener(() => announceRouterSwitchOffs());
  await announceRouterSwitchOffs();
}
