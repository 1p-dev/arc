/**
 * The one switch for what two instances on one machine need, and nothing else.
 *
 * A deployed instance has a public address and watches a hosted turn for ten
 * minutes. A two-instance test has neither luxury: both instances are on
 * loopback, and no case can outlive a ten minute watch. Everything the product
 * relaxes for that situation asks THIS function, so there is one place to read
 * what a test may change and one condition under which it changes.
 *
 * TRUE ONLY WHEN BOTH HOLD: the test harness provider is active, AND the one
 * test-only variable below is set. The harness provider alone is not enough,
 * deliberately: a development host may run with it enabled, and nothing about
 * that host should open a private address or shorten a watch. The variable is
 * set by the two-instance harness (`test/a2a/`) and by no deployment.
 *
 * WHAT ASKS IT TODAY: the host's reply watch deadline
 * (`conversation/reply-source.ts`, which reads the variable's VALUE), and the
 * private-network opening for the two fetches made to a grant's return origin:
 * the late-reply poke (`transport/late-reply-watch.ts`) and the speaking
 * agent's picture (`profile/peer-picture.ts`), and for the pairing calls the
 * agent tool makes to a link a model supplied (`agents/tools/a2a-connections.ts`).
 * And sharing (private-repo/1p/plans/shared-documents/): every share call's
 * `personApprovedOrigin` (`sharing/client.ts`, the ask and the member verbs,
 * `shares.join` included), the `http:` link, address and roster address the
 * share wire otherwise refuses (`sharing/link.ts` `shareAllowsPlainHttp`, read
 * by `sharing/wire.ts` and `sharing/roster.ts`), the share files consumer's
 * transfer calls (files-and-wake's `sharing/files/`), and the refusal of an
 * address naming this instance (`sharing/own-host.ts`), which compares whole
 * origins there because every instance listens on 127.0.0.1.
 */

import { isTestHarnessProviderEnabled } from "../agents/test-harness/catalog.js";

/** Its value is the host's reply watch deadline in milliseconds. */
export const A2A_TWO_INSTANCE_TEST_ENV = "PLAYER_ONE_A2A_TEST_REPLY_WATCH_DEADLINE_MS";

export function isA2aTwoInstanceTestMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTestHarnessProviderEnabled(env) && Boolean(env[A2A_TWO_INSTANCE_TEST_ENV]?.trim());
}
