/**
 * "Pause in the router too" (Use in Arc 03 row 15; Frank, 6 Dec 2026 17:18: "ok, in router too with a confirm").
 *
 * Switches one router account off (or back on) in the router itself, for every app that uses that router, through
 * the router's own management API (`adapter.setPausedInRouter`, CLIProxyAPI's `authFileStatus`) with the management
 * key behind the existing guard (`guardRouterManagementFetch`). D-1201 says accounts are paused in Arc, not in the
 * router, so this is offered only while Arc does not use the account, and only on a person's action: the operator's
 * own `providers.pauseInRouter`, or an agent's `account:router-pause` card. Never from sync, routing or the upgrade.
 *
 * A pause does not stop everything: CLIProxyAPI still refreshes a disabled account's sign-in and still runs a
 * management `api-call` with it (v8.0.52 source, read 6 Dec 2026). Arc's own usage read skip (`usageReadSkipOf`) is
 * what keeps Arc's meter from making those calls.
 */

import { accountUsableInArc } from "../../agents/auth-profiles/account-use.js";
import { loadAuthProfileStoreForRuntime, updateAuthProfileStoreWithLock } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import {
  getVirtualAccountAdapter,
  type AdapterConnectionContext,
  type VirtualAccountRouterPauseResult,
} from "../../agents/providers/virtual-account-adapter.js";
import { type ProviderAuth, resolveVirtualAccountUsageAuthForProfile } from "../../infra/provider-usage.auth.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { guardRouterManagementFetch } from "./management-hold.js";

const log = createSubsystemLogger("router-account-pause");

/** Logged once per pause or resume the router accepted: who asked, which account, which way. Never the key. */
export const ROUTER_ACCOUNT_PAUSED_EVENT = "router-account-paused";

export type RouterPauseError =
  | "unknown_account"
  | "not_router_account"
  | "used_in_arc"
  | "not_supported"
  | "management_key"
  | "router_refused";

/** Who asked: the operator, or an agent through its confirmed card (its reason stays on the card, never in the log). */
export type RouterPauseBy = "operator" | { agent: string; session: string };

export type RouterPauseOutcome =
  | { ok: true; profileId: string; routerPaused: boolean }
  | { ok: false; error: RouterPauseError; message: string };

/**
 * The connection a router account's management call goes through: the parent router's management key, held back by
 * the guard after a refused key. Undefined when the key cannot be read.
 */
export function routerAccountManagementConnection(
  auth: ProviderAuth | null,
  fetchFn: typeof fetch = fetch,
): AdapterConnectionContext | undefined {
  const virtual = auth?.virtualAccount;
  if (!virtual || !auth?.token) {
    return undefined;
  }
  const guarded = guardRouterManagementFetch({
    provider: virtual.connectionProviderId,
    managementKey: auth.token,
    fetchFn,
  });
  return {
    providerId: virtual.connectionProviderId,
    connectionProfileId: virtual.via.connectionProfileId,
    baseUrl: virtual.baseUrl,
    managementToken: auth.token, // secret-scan-ok: parent router management key
    managementRoot: virtual.routerRoot,
    upstreamProvider: virtual.upstreamProvider,
    accountKind: virtual.accountKind,
    ...(virtual.planHint ? { planHint: virtual.planHint } : {}),
    fetchFn,
    managementFetch: guarded.fetchFn,
    managementHeldUntil: guarded.heldUntil,
  };
}

export type RouterPauseDeps = {
  readStore: () => AuthProfileStore;
  resolveAuth: typeof resolveVirtualAccountUsageAuthForProfile;
  recordRouterState: (profileId: string, paused: boolean) => Promise<void>;
  fetchFn?: typeof fetch;
};

/** Stores the router's answer on the account, as the next sync would, so the window reads it at once. */
async function recordRouterStateInStore(profileId: string, paused: boolean): Promise<void> {
  await updateAuthProfileStoreWithLock({
    updater: (store) => {
      const cred = store.profiles[profileId];
      if (!isVirtualAccountCredential(cred)) {
        return false;
      }
      const status = cred.display?.status;
      if (paused === (status === "disabled_upstream")) {
        return false;
      }
      // Back on: active until the next sync reads what it serves; off: the router's own word for it.
      cred.display = { ...cred.display, status: paused ? "disabled_upstream" : "active" };
      return true;
    },
  });
}

const DEFAULT_DEPS: RouterPauseDeps = {
  readStore: () => loadAuthProfileStoreForRuntime(),
  resolveAuth: resolveVirtualAccountUsageAuthForProfile,
  recordRouterState: recordRouterStateInStore,
};

/**
 * Pause (`paused: true`) or resume one router account in the router, as `by` asked. Pausing is refused while Arc uses
 * the account (turn Use in Arc off first); resuming is always allowed.
 */
export async function setRouterAccountPaused(
  params: { profileId: string; paused: boolean; by: RouterPauseBy },
  deps: RouterPauseDeps = DEFAULT_DEPS,
): Promise<RouterPauseOutcome> {
  const { profileId, paused } = params;
  const store = deps.readStore();
  const cred = store.profiles[profileId];
  if (!cred) {
    return { ok: false, error: "unknown_account", message: `No account "${profileId}".` };
  }
  if (!isVirtualAccountCredential(cred)) {
    return {
      ok: false,
      error: "not_router_account",
      message: `${profileId} is not an account behind a router, so there is no router to pause it in.`,
    };
  }
  if (paused && accountUsableInArc(store, profileId)) {
    return {
      ok: false,
      error: "used_in_arc",
      message: `${profileId} is used in Arc. Turn Use in Arc off for it first; pausing in the router is offered only then.`,
    };
  }
  const adapter = getVirtualAccountAdapter(cred.via.adapter);
  if (!adapter?.setPausedInRouter) {
    return {
      ok: false,
      error: "not_supported",
      message: `${cred.via.label || cred.via.adapter} cannot pause an account from Arc. Do it in the router's own panel.`,
    };
  }
  const conn = routerAccountManagementConnection(
    await deps.resolveAuth({ store, profileId }),
    deps.fetchFn ?? fetch,
  );
  if (!conn) {
    return {
      ok: false,
      error: "management_key",
      message: "The router's management key is not linked or cannot be read, so Arc cannot change the account there.",
    };
  }
  let result: VirtualAccountRouterPauseResult;
  try {
    result = await adapter.setPausedInRouter(conn, cred.via, paused);
  } catch (err) {
    result = { ok: false, note: err instanceof Error ? err.message : String(err) };
  }
  if (!result.ok) {
    log.warn(`evt=${ROUTER_ACCOUNT_PAUSED_EVENT} profile=${profileId} paused=${paused} outcome=refused`);
    return { ok: false, error: "router_refused", message: result.note ?? "The router did not make the change." };
  }
  const routerPaused = result.pausedInRouter ?? paused;
  await deps.recordRouterState(profileId, routerPaused);
  const by = params.by === "operator" ? "by=operator" : `by=agent agent=${params.by.agent} session=${params.by.session}`;
  log.info(`evt=${ROUTER_ACCOUNT_PAUSED_EVENT} profile=${profileId} paused=${routerPaused} ${by}`);
  return { ok: true, profileId, routerPaused };
}
