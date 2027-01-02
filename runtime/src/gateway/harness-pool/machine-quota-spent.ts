/**
 * Whether a computer's sign-in has used up its quota, by a read on that computer, as a slot the gateway fills at start:
 * `machine-quota.ts` binds it with its live node registry, so the account's writer asks it here without importing the
 * Sidekick graph behind it. Unbound (a test or minimal gateway), every answer is `unread`. Imports nothing.
 */

export type MachineQuotaSpentTarget = { provider: string; nodeId: string; home?: string };

/**
 * `spent`: read just now and used up, until `resetAt` when the read names it. `left`: read just now, and not used up.
 * `unread`: no read could say.
 */
export type MachineQuotaSpent = { state: "spent"; resetAt?: number } | { state: "left" } | { state: "unread" };

export type MachineQuotaSpentRead = (target: MachineQuotaSpentTarget) => Promise<MachineQuotaSpent>;

let bound: MachineQuotaSpentRead | undefined;

/** Binds the read, and answers its unbinding. */
export function bindMachineQuotaSpentRead(read: MachineQuotaSpentRead): () => void {
  bound = read;
  return () => {
    if (bound === read) {
      bound = undefined;
    }
  };
}

/** Asks the bound read; `unread` when none is bound. Never throws. */
export async function readMachineQuotaSpent(target: MachineQuotaSpentTarget): Promise<MachineQuotaSpent> {
  try {
    return bound ? await bound(target) : { state: "unread" };
  } catch {
    return { state: "unread" };
  }
}
