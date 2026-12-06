/**
 * Words and the appeal link for an account its vendor suspended (Google's `TOS_VIOLATION`, for example).
 *
 * A suspension is not a sign-in fault: the account's sign-in works and the vendor refuses the service. So these
 * surfaces never offer a reconnect or a cooldown clear; they say who suspended it and where its owner appeals.
 */

export type VendorSuspension = { appealUrl?: string };

/**
 * The appeal link to render, or undefined. The runtime already keeps only plain https URLs; this repeats the check
 * at the point of rendering, so a value that reached the page some other way never becomes a `javascript:` or
 * credentialed link.
 */
export function vendorAppealHref(suspension: VendorSuspension | null | undefined): string | undefined {
  const raw = suspension?.appealUrl?.trim();
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname && !url.username && !url.password ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What to do instead when the owner will not appeal: remove the account, so it stops sitting in the list looking as
 * if it needs reconnecting. A router-managed account is removed in its router (where the existing Remove action
 * points); any other with the window's own Remove. No new control: this names the one already there.
 */
export function vendorSuspensionRemoveSentence(managedInLabel?: string): string {
  const router = managedInLabel?.trim();
  return router
    ? `Not appealing? Remove it in ${router} so it stops showing here.`
    : "Not appealing? Remove the account with Remove above so it stops showing here.";
}

/** One sentence naming the vendor and what the owner can do. */
export function vendorSuspensionSentence(providerName: string): string {
  return `${providerName} suspended this account, so reconnecting will not help. The account owner can appeal with ${providerName}; until then Arc uses your other accounts.`;
}
