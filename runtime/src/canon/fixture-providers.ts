/**
 * Canon fact: the two fixture providers, and that Player One never uses either by itself.
 *
 * The development fake (`player-one-dev-fake`, a loopback model server for the fake agents) and the test harness
 * (`player-one-test-harness`, a stand-in for every model API) answer without an account: no credential is stored for
 * them, so the rule that keeps an account out of automatic use has nothing to read, and they read as automatic
 * everywhere. On mai (roll 47a) Agent Models counted the 8 fake and the 61 harness models as "used automatically", so
 * Auto, a fallback or the default could have picked a fake model.
 *
 * A fixture provider is therefore kept out of automatic use for every kind at the account level, as a key placed out
 * is (`providerRoutability` asks {@link isFixtureProvider}). It still serves what is chosen on purpose: a pin, a chat's
 * own route, the first model of a rule written for a fake agent (the fixture's own rules), and any model the operator
 * allows one by one, which is how an operator turns one on.
 *
 * Neither bills anything, so a row of either reads as Free (`billing-phrase.ts`), never the Pay per use that an
 * account of no known kind is read as (`collectChatRowDecisions` asks {@link isFixtureProvider}).
 */

export const DEV_FAKE_PROVIDER_ID = "player-one-dev-fake";
export const TEST_HARNESS_PROVIDER_ID = "player-one-test-harness";

export const FIXTURE_PROVIDER_IDS: readonly string[] = [DEV_FAKE_PROVIDER_ID, TEST_HARNESS_PROVIDER_ID];

export function isFixtureProvider(provider: string): boolean {
  return FIXTURE_PROVIDER_IDS.includes(provider.trim().toLowerCase());
}
