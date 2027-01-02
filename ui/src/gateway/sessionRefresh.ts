import { clearAllDeviceTokens, storedDeviceId } from "./device-identity";
import { createPlayerOneAuthApi, PlayerOneAuthHttpError } from "./playerOneAuthApi";
import { getPlayerOneAuthUrl, isConfigured, loadConfig, resolveGatewayUrl, saveConfig, sessionFrom } from "./settings";
import type { PlayerOneAuthLoginResponse, GatewayConfig } from "./types";

/**
 * Refreshing the Player One auth session once for all of this browser's tabs.
 *
 * Every tab shares one session token in localStorage (`oc:gateway`), and a
 * refresh spends the token it presents (`refreshToken` in
 * runtime/src/gateway/player-one-auth-service.ts). Two tabs loading at the same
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
 *    connection, and the next attempt tries again.
 *
 * A page load refreshes the session, and so does an open tab that is in use
 * (startSessionRenewal below), both through refreshSession.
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

export const SESSION_REFRESH_LOCK = "player-one:auth-session-refresh";
/** How long a tab waits for a sibling's refresh before carrying on without it. */
const LOCK_WAIT_MS = 15_000;
/** How long a lockless tab looks for a sibling's token after a 401. */
const SIBLING_WAIT_MS = 3_000;
const SIBLING_POLL_MS = 100;

/**
 * Undo a refresh/renewal write that settled after this device was revoked.
 * Clears stored session and gateway credentials again so the login gate stays
 * closed, and best-effort logs out the freshly minted session token on the
 * auth service so the server ends it too.
 */
export function discardSessionAfterRevoke(outcome: SessionRefreshOutcome): void {
  try {
    const latest = loadConfig();
    saveConfig({
      ...latest,
      url: "",
      token: "",
      bootstrapToken: "",
      sidecarToken: "",
      // As the revoke left it (client.ts), unless someone has signed in since, as a new device.
      ...(storedDeviceId() === null ? { sidecarUrl: "" } : {}),
      sidecarIssuedAtMs: undefined,
      sidecarExpiresAtMs: undefined,
    });
  } catch {
    /* ignore storage errors */
  }
  if (outcome.kind !== "signed-out" && outcome.config.sidecarToken) {
    const token = outcome.config.sidecarToken; // secret-scan-ok: runtime session token reference
    void createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => token)
      .logout()
      .catch(() => {});
  }
}

/** Refresh the session whose token this tab read from storage. */
export function refreshSession(presented: string): Promise<SessionRefreshOutcome> {
  return withRefreshLock(
    (held) => refreshOnce(presented, held),
    () => settle(presented, loadConfig()),
  );
}

async function refreshOnce(presented: string, held: boolean): Promise<SessionRefreshOutcome> {
  const stored = loadConfig();
  if (stored.sidecarToken !== presented) return followSibling(stored);

  let response: PlayerOneAuthLoginResponse;
  try {
    response = await createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => presented).refresh();
  } catch (err) {
    if (!sessionIsGone(err)) return settle(presented, loadConfig());
    const latest = held ? loadConfig() : await waitForSibling(presented);
    if (latest.sidecarToken !== presented) return followSibling(latest);
    // The session really is over. Clear the runtime credentials and stored
    // device token too (keeping the device identity keypair so re-login reuses
    // the pairing), so the login form shows and re-sign-in connects with its
    // fresh bootstrap token rather than a server-rotated device token.
    clearAllDeviceTokens();
    saveConfig({
      ...latest,
      url: "",
      token: "",
      bootstrapToken: "",
      sidecarToken: "",
      sidecarIssuedAtMs: undefined,
      sidecarExpiresAtMs: undefined,
    });
    return { kind: "signed-out" };
  }

  const config: GatewayConfig = {
    ...loadConfig(),
    // Shared master runtime token is no longer handed to the browser.
    token: "",
    bootstrapToken: response.bootstrapToken ?? "", // secret-scan-ok: runtime-issued, not a literal
    // resolveGatewayUrl handles an empty or missing gatewayUrl with the /ws fallback.
    url: resolveGatewayUrl(response.gatewayUrl),
    ...sessionFrom(response),
  };
  saveConfig(config);
  return { kind: "refreshed", config };
}

/**
 * `/api/auth/refresh` answers 401, with no body, for a token it does not hold,
 * whether unknown, expired or revoked (runtime/src/gateway/player-one-auth-http.ts).
 * That is the only answer that means the session is over.
 */
function sessionIsGone(err: unknown): boolean {
  return err instanceof PlayerOneAuthHttpError && err.status === 401;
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

/** Renew once this share of the session's lifetime has passed. */
const RENEW_AT_SHARE = 0.8;
const RENEW_CHECK_MS = 60_000;
/** The first retry after a renewal fails in passing; each further one doubles, up to the cap. */
const RENEW_RETRY_MS = 60_000;
const RENEW_RETRY_MAX_MS = 15 * 60_000;

/**
 * Keep the session alive while this tab is in use: a sliding session.
 *
 * A page load was the only thing that renewed it, so a tab open for more than
 * a day went on working on its device token while the session behind it
 * lapsed, and the next tab opened was refused. Now a tab renews the session
 * once 80% of its lifetime has passed, checking every minute and whenever the
 * tab comes back into view, since a sleeping laptop runs no timers. It goes
 * through refreshSession, so of several open tabs one renews and the rest take
 * its token up, and a failure follows the same rules: only a 401 signs out,
 * and anything else is retried with backoff.
 *
 * A renewal has to be earned by use. A tab renews only if somebody has used it
 * (a click, a key, bringing it back into view) since the session was last
 * issued, so a session nobody touches lapses as it always did, never more than
 * one renewal after the last use.
 *
 * Returns a function that stops the renewal.
 */
export function startSessionRenewal(
  onSignedOut: () => void,
  getRevokeEpoch?: () => number,
): () => void {
  let lastUsedAt = 0;
  let failures = 0;
  let retryAt = 0;
  let renewing = false;

  async function check(): Promise<void> {
    const config = loadConfig();
    const issued = config.sidecarIssuedAtMs;
    const expires = config.sidecarExpiresAtMs;
    if (renewing || !config.sidecarToken || typeof issued !== "number" || typeof expires !== "number") return;
    const now = Date.now();
    if (now < issued + (expires - issued) * RENEW_AT_SHARE || now < retryAt) return;
    if (lastUsedAt <= issued) return;

    const revokeEpochBefore = getRevokeEpoch?.() ?? 0;
    renewing = true;
    try {
      const outcome = await refreshSession(config.sidecarToken);
      if (getRevokeEpoch && getRevokeEpoch() !== revokeEpochBefore) {
        discardSessionAfterRevoke(outcome);
        return;
      }
      if (outcome.kind === "kept") {
        failures += 1;
        retryAt = Date.now() + Math.min(RENEW_RETRY_MS * 2 ** (failures - 1), RENEW_RETRY_MAX_MS);
        return;
      }
      failures = 0;
      retryAt = 0;
      if (outcome.kind === "signed-out") onSignedOut();
    } finally {
      renewing = false;
    }
  }

  const used = () => {
    lastUsedAt = Date.now();
  };
  const cameBack = () => {
    if (document.visibilityState !== "visible") return;
    used();
    void check();
  };
  const activity = { capture: true, passive: true } as const;
  window.addEventListener("pointerdown", used, activity);
  window.addEventListener("keydown", used, activity);
  window.addEventListener("focus", cameBack);
  document.addEventListener("visibilitychange", cameBack);
  const timer = setInterval(() => void check(), RENEW_CHECK_MS);

  return () => {
    clearInterval(timer);
    window.removeEventListener("pointerdown", used, activity);
    window.removeEventListener("keydown", used, activity);
    window.removeEventListener("focus", cameBack);
    document.removeEventListener("visibilitychange", cameBack);
  };
}
