/**
 * Before the MCP server lists the memory spaces, each account whose connected
 * spaces were not described lately is listed again, which refreshes their
 * titles and descriptions (`describe-refresh.ts`). Bounded: once an hour per
 * account at most, a short deadline, and never a reason for the list to fail;
 * a space keeps the description it has until the next listing answers.
 */

import { withTimeout } from "../infra/timeout.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { listAccountServerSpaces } from "../memory-providers/accounts/open.js";
import { readStoredMemoryAccount } from "../memory-providers/accounts/store.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import { isAccountMemorySpaceKind, listStoredMemorySpaces, type StoredMemorySpace } from "./store.js";
import { accountMayBeAskedUnbidden } from "./unbidden.js";

const log = createSubsystemLogger("memory-space-registry");

/** How long a description stands before the list asks the account again. */
export const DESCRIPTION_STALE_MS = 60 * 60 * 1000;

/** The longest the list waits for the accounts' answers. */
export const STALE_REFRESH_DEADLINE_MS = 8_000;

export type StaleRefreshDeps = {
  stored: () => StoredMemorySpace[];
  /** Whether the account may be asked when nobody asked (`unbidden.ts`). */
  mayAsk: (accountId: string) => boolean;
  list: (accountId: string) => Promise<unknown>;
  now: () => number;
};

const productionDeps: StaleRefreshDeps = {
  stored: listStoredMemorySpaces,
  mayAsk: accountMayBeAskedUnbidden,
  list: async (accountId) => {
    const account = readStoredMemoryAccount(accountId);
    return account ? listAccountServerSpaces(account.id, account) : undefined;
  },
  now: Date.now,
};

/** The accounts with a connected space whose description is missing or older than the window. */
export function staleAccounts(stored: readonly StoredMemorySpace[], now: number): string[] {
  const accounts = new Set<string>();
  for (const row of stored) {
    if (!isAccountMemorySpaceKind(row.kind) || !row.account || !row.indexSource) {
      continue;
    }
    if (!row.described || now - row.described.at > DESCRIPTION_STALE_MS) {
      accounts.add(row.account);
    }
  }
  return [...accounts];
}

/** When each account was last asked, so a space its listing no longer names does not have it asked on every call. */
const lastAsked = new Map<string, number>();

export async function refreshStaleDescriptions(deps: StaleRefreshDeps = productionDeps): Promise<void> {
  const now = deps.now();
  let accounts: string[];
  try {
    accounts = staleAccounts(deps.stored(), now).filter(
      (accountId) =>
        now - (lastAsked.get(accountId) ?? Number.NEGATIVE_INFINITY) > DESCRIPTION_STALE_MS && deps.mayAsk(accountId),
    );
  } catch {
    return;
  }
  if (accounts.length === 0) {
    return;
  }
  for (const accountId of accounts) {
    lastAsked.set(accountId, now);
  }
  await runTasksWithConcurrency({
    tasks: accounts.map(
      (accountId) => () =>
        withTimeout(() => deps.list(accountId), {
          timeoutMs: STALE_REFRESH_DEADLINE_MS,
          label: "refreshing memory space descriptions",
        }),
    ),
    limit: 3,
    onTaskError: (error) => {
      log.info(
        `evt=memory_space_descriptions_stale reason=${error instanceof Error ? error.name : "failed"} accounts=${accounts.length}`,
      );
    },
  });
}

/** For tests: forget when each account was asked. */
export function resetStaleDescriptionsForTests(): void {
  lastAsked.clear();
}
