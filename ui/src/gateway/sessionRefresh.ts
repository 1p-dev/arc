import { createEasyAuthApi, EasyAuthHttpError } from "./easyAuthApi";
import { getEasyAuthUrl, isConfigured, loadConfig, resolveGatewayUrl, saveConfig } from "./settings";
import type { EasyAuthLoginResponse, GatewayConfig } from "./types";

/**
 * Refreshing the Easy auth session once for all of this browser's tabs.
 *
 * Every tab shares one session token in localStorage (`oc:gateway`), and a
 * refresh spends the token it presents (`refreshToken` in
 * runtime/src/gateway/easy-auth-service.ts). Two tabs loading at the same
 * moment therefore presented the same token, one won, and the loser's 401
 * cleared the shared config, which signed every tab out (#892). Three rules
 * close that:
 *
 * 1. One tab refreshes at a time, under a Web Lock. A tab that waited for the
 *    lock re-reads storage and takes up whatever its sibling left there, rather
 *    than presenting a token that has just been spent.
 * 2. A 401 is believed only once storage has been re-read. Without a lock (a
 *    browser with no Web Locks, or an insecure origin) a sibling may have spent
 *    the token and not yet saved its answer, so the tab waits briefly for it.
 * 3. Only that believed 401 signs out. A network failure, a 5xx or a lock that
 *    never came keeps the stored session: the device token still carries the
 *    connection, and the next page load tries the refresh again.
 */

export type SessionRefreshOutcome =
  /** This tab refreshed the session. */
  | { kind: "refreshed"; config: GatewayConfig }
  /** A sibling tab refreshed it, or signed in afresh, while this one waited. */
  | { kind: "adopted"; config: GatewayConfig }
  /** The refresh failed in passing; the stored session is unchanged. */
  | { kind: "kept"; config: GatewayConfig }
  /** The server says the session is over, and storage now says so too. */
  | { kind: "signed-out" };

export const SESSION_REFRESH_LOCK = "easy:auth-session-refresh";
/** How long a tab waits for a sibling's refresh before carrying on without it. */
const LOCK_WAIT_MS = 15_000;
/** How long a lockless tab looks for a sibling's token after a 401. */
const SIBLING_WAIT_MS = 3_000;
const SIBLING_POLL_MS = 100;

/** Refresh the session whose token this tab read from storage at load. */
export function refreshSession(presented: string): Promise<SessionRefreshOutcome> {
  return withRefreshLock(
    (held) => refreshOnce(presented, held),
    () => settle(presented, loadConfig()),
  );
}

async function refreshOnce(presented: string, held: boolean): Promise<SessionRefreshOutcome> {
  const stored = loadConfig();
  if (stored.sidecarToken !== presented) return followSibling(stored);

  let response: EasyAuthLoginResponse;
  try {
    response = await createEasyAuthApi(getEasyAuthUrl(), () => presented).refresh();
  } catch (err) {
    if (!sessionIsGone(err)) return settle(presented, loadConfig());
    const latest = held ? loadConfig() : await waitForSibling(presented);
    if (latest.sidecarToken !== presented) return followSibling(latest);
    // The session really is over. Clear the runtime credentials too, so the
    // login form shows rather than a connect to a URL nobody vouches for.
    saveConfig({ ...latest, url: "", token: "", sidecarToken: "" });
    return { kind: "signed-out" };
  }

  const config: GatewayConfig = {
    ...loadConfig(),
    // Shared master runtime token is no longer handed to the browser.
    token: "",
    bootstrapToken: response.bootstrapToken ?? "", // secret-scan-ok: runtime-issued, not a literal
    // resolveGatewayUrl handles an empty or missing gatewayUrl with the /ws fallback.
    url: resolveGatewayUrl(response.gatewayUrl),
    sidecarToken: response.token, // secret-scan-ok: runtime-issued, not a literal
  };
  saveConfig(config);
  return { kind: "refreshed", config };
}

/**
 * `/api/auth/refresh` answers 401, with no body, for a token it does not hold,
 * whether unknown, expired or revoked (runtime/src/gateway/easy-auth-http.ts).
 * That is the only answer that means the session is over.
 */
function sessionIsGone(err: unknown): boolean {
  return err instanceof EasyAuthHttpError && err.status === 401;
}

/** What storage says now, measured against the token this tab presented. */
function settle(presented: string, stored: GatewayConfig): SessionRefreshOutcome {
  return stored.sidecarToken === presented ? { kind: "kept", config: stored } : followSibling(stored);
}

/**
 * Storage changed under this tab: a sibling refreshed, signed in again or
 * signed out. Do what a page loading now would do with it, and write nothing.
 */
function followSibling(stored: GatewayConfig): SessionRefreshOutcome {
  return isConfigured(stored) ? { kind: "adopted", config: stored } : { kind: "signed-out" };
}

async function waitForSibling(presented: string): Promise<GatewayConfig> {
  const deadline = Date.now() + SIBLING_WAIT_MS;
  let latest = loadConfig();
  while (latest.sidecarToken === presented && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, SIBLING_POLL_MS));
    latest = loadConfig();
  }
  return latest;
}

async function withRefreshLock(
  run: (held: boolean) => Promise<SessionRefreshOutcome>,
  gaveUp: () => SessionRefreshOutcome,
): Promise<SessionRefreshOutcome> {
  // Web Locks are missing in older browsers and on insecure origins, where
  // rule 2 alone keeps a lost race from signing anybody out.
  const locks: LockManager | undefined = globalThis.navigator?.locks;
  if (!locks) return run(false);

  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(), LOCK_WAIT_MS);
  let entered = false;
  try {
    return await locks.request(SESSION_REFRESH_LOCK, { signal: wait.signal }, () => {
      entered = true;
      clearTimeout(timer);
      return run(true);
    });
  } catch (err) {
    if (entered) throw err;
    // Its holder is stuck, so carry on with what storage holds; or this
    // context cannot take a lock at all, so refresh without one.
    return wait.signal.aborted ? gaveUp() : run(false);
  } finally {
    clearTimeout(timer);
  }
}
