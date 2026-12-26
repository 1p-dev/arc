/**
 * Canon fact: an account's key that nothing had checked when it was connected.
 *
 * `providers.connect` proves a key first where its provider has a check (`agents/providers/connect-checks.ts`) and
 * links any other key as it is. Which of the two it was is written on the credential then, so the last step of adding
 * an account says "is connected" only of a key that was checked. A key connected again is written afresh, mark
 * included; an account with no mark (a sign-in, one connected another way) is simply not known to be unchecked.
 */

const KEY_CHECK_METADATA_KEY = "keyCheck";

/** The metadata entry a connect writes for a key it linked without a check. */
export function uncheckedKeyMetadata(): Record<string, string> {
  return { [KEY_CHECK_METADATA_KEY]: "none" };
}

/** True when this account's key was linked without a check. It says nothing about whether the key has worked since. */
export function authProfileKeyUnchecked(
  credential: { metadata?: Readonly<Record<string, unknown>> } | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): boolean {
  return credential?.metadata?.[KEY_CHECK_METADATA_KEY] === "none";
}
