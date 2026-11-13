/**
 * Which account each coding-harness login (`~/.claude`) holds, and the account
 * a usage-limit failover moved it to.
 *
 * - `projected`: the account the last successful projection wrote. The harness
 *   reads only that file, so this is the account its turns run on; a failover
 *   reads it to know which account hit the limit.
 * - `pinned`: the account a failover switched to. Projection prefers it over the
 *   provider's last good account while it is usable, so the login never switches
 *   back mid-run when the first account's rest ends; once the pinned account
 *   rests too, the routing order applies again (operator, 2026-11-13).
 *
 * Process-wide singletons: the gateway and the acpx plugin, which projects
 * before every harness spawn, both import the projection module. Memory only: a
 * restart projects by the routing order again.
 */

import { resolveGlobalMap } from "../shared/global-singleton.js";
import type { CliHarness } from "./claude-cli-provision.js";

const projected = resolveGlobalMap<CliHarness, string>(Symbol.for("player-one.cliLogin.projected"));
const pinned = resolveGlobalMap<CliHarness, string>(Symbol.for("player-one.cliLogin.pinned"));

export function recordProjectedCliLogin(harness: CliHarness, profileId: string): void {
  projected.set(harness, profileId);
}

/** The account the harness login holds now, when Player One projected it. */
export function signedInCliProfile(harness: CliHarness): string | undefined {
  return projected.get(harness);
}

/** Keep the harness login on this account until it rests; undefined clears the pin. */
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
  projected.clear();
  pinned.clear();
}
