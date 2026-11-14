/**
 * What the UI calls one account, the one rule. The runtime owner is
 * runtime/src/canon/account-name.ts (`accountDisplayName`); the UI cannot
 * import it, so this copy is pinned to it by
 * runtime/src/canon/account-name.ui-parity.test.ts (which loads this file
 * directly, so it must import nothing).
 *
 * The order is fixed (Frank, 2026-11-14): the connection's name when the
 * operator gave it one, else the account's email, else the provider's name
 * ("OpenAI", "xAI", "ElevenLabs"). A key has no email, so a nameless key reads
 * as its provider. The provider's name is the caller's: each surface already
 * has its own table of provider names, and which of them it uses is not this
 * rule's business.
 */

export type AccountDisplayNameInput = {
  /** The operator's own name for the connection, if it has one. */
  accountName?: string | null;
  /** The account's email, if the sign-in gave one. */
  email?: string | null;
  /** The provider's name, the last resort. */
  providerName: string;
};

function present(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function accountDisplayName(input: AccountDisplayNameInput): string {
  return present(input.accountName) ?? present(input.email) ?? input.providerName;
}
