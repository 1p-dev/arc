import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileStore } from "./types.js";

/** The accounts couldn't be read or saved, so nothing changed. The message is for the operator. */
export class AccountsNotSavedError extends Error {
  constructor(
    message = "Arc couldn't save this account's settings, so they stay as they were. Try again in a moment.",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AccountsNotSavedError";
  }
}

/** The locked store write, for a caller that answers the operator: one that didn't happen is an error, never "done". */
export async function saveAccounts(
  params: Parameters<typeof updateAuthProfileStoreWithLock>[0],
  notSaved?: string,
): Promise<AuthProfileStore> {
  const saved = await updateAuthProfileStoreWithLock(params);
  if (!saved) {
    throw new AccountsNotSavedError(notSaved);
  }
  return saved;
}

/** What a failed write tells the operator: its own sentence when the accounts couldn't be saved. */
export function notSavedOr(err: unknown): string {
  return err instanceof AccountsNotSavedError ? err.message : String(err);
}
