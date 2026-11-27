/**
 * Canon fact: an account held on a computer (plan A-1126-42, Frank, 26 Nov 2026: "Build it").
 *
 * A harness on the person's own sign-in (`own-sign-in-on-machine`, Antigravity CLI) keeps that sign-in on one paired
 * computer, where its CLI keeps it. Arc never sees it, so the account Arc stores for it holds no secret: it records
 * which computer holds a sign-in, what the last read there said about it, and what the person told about it. One
 * account per computer, since the CLI keeps one sign-in per OS user and every agent on that computer shares it.
 *
 * - The provider id is `google-antigravity`, kept apart from the harness id `antigravity`: the harness's own model
 *   names are `antigravity/<value>`, and an account whose provider were `antigravity` would make those names read as
 *   a chat endpoint's.
 * - The account id is `google-antigravity:<nodeId>`, the Sidekick node that holds the sign-in.
 * - Its status is what the last read on that computer said: `signed-in`, `needs-verifying` (Google refused the
 *   account as not eligible until it is verified) or `expired` (the read failed on the sign-in).
 *
 * The stored record is `MachineSignInCredential` (`agents/auth-profiles/types.ts`, credential type `machine`). It never
 * routes, never bills and is never resolved to a credential. This module imports nothing.
 */

/** The provider of Google Antigravity's own sign-in, held on a computer. */
export const GOOGLE_ANTIGRAVITY_PROVIDER = "google-antigravity";

/** Every provider whose accounts are sign-ins held on a computer. */
export const MACHINE_SIGN_IN_PROVIDERS = [GOOGLE_ANTIGRAVITY_PROVIDER] as const;
export type MachineSignInProvider = (typeof MACHINE_SIGN_IN_PROVIDERS)[number];

export function isMachineSignInProvider(value: string | undefined): value is MachineSignInProvider {
  return (MACHINE_SIGN_IN_PROVIDERS as readonly string[]).includes(value ?? "");
}

/** What the last read on the computer said about its sign-in. */
export const MACHINE_SIGN_IN_STATUSES = ["signed-in", "needs-verifying", "expired"] as const;
export type MachineSignInStatus = (typeof MACHINE_SIGN_IN_STATUSES)[number];

export function isMachineSignInStatus(value: unknown): value is MachineSignInStatus {
  return typeof value === "string" && (MACHINE_SIGN_IN_STATUSES as readonly string[]).includes(value);
}

/**
 * The account id of `provider`'s sign-in on the computer `nodeId` (`google-antigravity:<nodeId>`). The provider is the
 * harness definition's `login.provider`, passed by every caller.
 */
export function machineSignInProfileId(nodeId: string, provider: MachineSignInProvider): string {
  return `${provider}:${nodeId}`;
}

/** The computer an account id of a sign-in held on a computer names, or undefined for any other id. */
export function nodeIdOfMachineSignInProfile(profileId: string): string | undefined {
  for (const provider of MACHINE_SIGN_IN_PROVIDERS) {
    const prefix = `${provider}:`;
    if (profileId.startsWith(prefix)) {
      const nodeId = profileId.slice(prefix.length);
      return nodeId.trim() ? nodeId : undefined;
    }
  }
  return undefined;
}

/**
 * Keys of the account's `metadata`: the plan worked out from the limits the last read showed, and the computer's name
 * at that read. The email the person told is the credential's own `email`, marked by `emailTold` as never checked.
 */
export const MACHINE_SIGN_IN_METADATA = {
  plan: "plan",
  computerName: "computerName",
  /** "1" when `email` is what the person told, which nothing checked. */
  emailTold: "emailTold",
} as const;
