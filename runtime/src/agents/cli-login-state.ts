/**
 * Which account each coding-harness login (`~/.claude`) holds, and the account
 * a usage-limit failover moved it to.
 *
 * - The signed-in account: what the last successful projection wrote, and
 *   since when the login has held it. The harness reads only that file, so a
 *   failover knows a failed turn ran on this account only when the turn began
 *   after `since`; one that began earlier may have run on the account before.
 * - The pin: once a failover moved the login, projection prefers the pinned
 *   account over the provider's last good one while it is usable, so the login
 *   never switches back mid-run when the first account's rest ends. When the
 *   pinned account cannot be used, projection picks by the routing order and
 *   the pin follows the account it picked (operator, 2026-11-13).
 *
 * Process-wide singletons: the gateway and the acpx plugin, which projects
 * before every harness spawn, both import the projection module. Memory only: a
 * restart projects by the routing order again.
 */

import { resolveGlobalMap } from "../shared/global-singleton.js";
import type { CliHarness } from "./claude-cli-provision.js";

export type SignedInCliLogin = { profileId: string; since: number };

const signedIn = resolveGlobalMap<CliHarness, SignedInCliLogin>(Symbol.for("player-one.cliLogin.signedIn"));
const pinned = resolveGlobalMap<CliHarness, string>(Symbol.for("player-one.cliLogin.pinned"));

export function recordProjectedCliLogin(harness: CliHarness, profileId: string, now = Date.now()): void {
  if (signedIn.get(harness)?.profileId !== profileId) {
    signedIn.set(harness, { profileId, since: now });
  }
  const pin = pinned.get(harness);
  if (pin && pin !== profileId) {
    pinned.set(harness, profileId);
  }
}

/** The account the harness login holds, when Player One projected it, and since when. */
export function signedInCliLogin(harness: CliHarness): SignedInCliLogin | undefined {
  return signedIn.get(harness);
}

/** Keep the harness login on this account until it cannot be used; undefined clears the pin. */
export function pinCliLogin(harness: CliHarness, profileId: string | undefined): void {
  if (profileId) {
    pinned.set(harness, profileId);
  } else {
    pinned.delete(harness);
  }
}

export function pinnedCliLogin(harness: CliHarness): string | undefined {
  return pinned.get(harness);
}

export function resetCliLoginStateForTests(): void {
  signedIn.clear();
  pinned.clear();
}
