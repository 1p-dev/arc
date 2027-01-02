/**
 * Why a router's last account sync could not read its management API (T-1209, Acme Family, 9 Dec 2026).
 *
 * A router connected with a client key alone, or whose management API sits behind a sign-in page, synced no accounts
 * and the card said only "0 synced accounts". The sync records the reason here and `routers.panel.status` reports it,
 * so the card can say why. In memory only: a restart forgets it until the next sync, which records it again.
 *
 * Kept per router and per linked management key item, so linking another key never shows the old key's reason.
 */

import { resolveGlobalMap } from "../../shared/global-singleton.js";

export const ROUTER_SYNC_FAILURES = [
  "no_key",
  "key_refused",
  "redirect_to_signin",
  "unreachable",
  "client_key_refused",
  "client_key_missing",
  "models_unreadable",
] as const;
/**
 * - `no_key`: no management key is linked, so accounts are not listed (chat through the client key still works).
 * - `key_refused`: the router answered 401/403 (wrong key, management off, or a ban); the hold in
 *   `gateway/router-panel/management-hold.ts` then stops sending that key.
 * - `redirect_to_signin`: a redirect or an HTML page where JSON was expected (a sign-in proxy in front of the API).
 * - `unreachable`: a network error, a timeout or any other answer.
 * - `client_key_refused`: the router refused `/v1/models` (401/403) on the stored client key, so models could not be
 *   listed even when the management key still reads accounts.
 * - `client_key_missing`: `/v1/models` answered 401/403 to a request that carried no client key, so models could not
 *   be listed.
 * - `models_unreadable`: account list loaded, but one or more enabled accounts returned a malformed model response
 *   or every enabled account returned an empty model list; prior model lists are kept for still-enabled accounts.
 */
export type RouterSyncFailure = (typeof ROUTER_SYNC_FAILURES)[number];

type Recorded = { reason: RouterSyncFailure; managementKeyItemId?: string; at: number };

const KEY = Symbol.for("player-one.router-sync-failures");

function store(): Map<string, Recorded> {
  return resolveGlobalMap<string, Recorded>(KEY);
}

function providerKey(provider: string): string {
  return provider.trim().toLowerCase();
}

/** The reason carried by a thrown management read, when it carries one of ours. */
export function routerSyncFailureOf(error: unknown): RouterSyncFailure | undefined {
  const failure = (error as { failure?: unknown } | null | undefined)?.failure;
  return typeof failure === "string" && (ROUTER_SYNC_FAILURES as readonly string[]).includes(failure)
    ? (failure as RouterSyncFailure)
    : undefined;
}

export function recordRouterSyncFailure(params: {
  provider: string;
  reason: RouterSyncFailure;
  managementKeyItemId?: string;
  now?: number;
}): void {
  store().set(providerKey(params.provider), {
    reason: params.reason,
    ...(params.managementKeyItemId ? { managementKeyItemId: params.managementKeyItemId } : {}),
    at: params.now ?? Date.now(),
  });
}

export function clearRouterSyncFailure(provider: string): void {
  store().delete(providerKey(provider));
}

/** The last recorded reason, only while the same management key item is linked as when it was recorded. */
export function readRouterSyncFailure(
  provider: string,
  managementKeyItemId: string | undefined,
): RouterSyncFailure | undefined {
  const recorded = store().get(providerKey(provider));
  if (!recorded || recorded.managementKeyItemId !== managementKeyItemId) {
    return undefined;
  }
  return recorded.reason;
}

/** Test isolation only. */
export function resetRouterSyncFailuresForTests(): void {
  store().clear();
}
