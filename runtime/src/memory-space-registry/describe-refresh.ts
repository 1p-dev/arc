/**
 * Keeping the registry's descriptions current: whenever an account's spaces
 * are listed (the Accounts page, `memory_accounts` spaces, add and test, and
 * the MCP server's list of memory spaces), each connected space that listing
 * reaches takes the title and description its provider gives now (Frank,
 * 2026-11-20). A space whose provider gives no description has its own guide
 * read through the provider, in the background so the listing is not held up;
 * with none, a line is built from what is known.
 *
 * Only rows connected from an account at the same provider and address are
 * touched, so a listing from another server can never rewrite a space it does
 * not keep.
 */

import { withTimeout } from "../infra/timeout.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readStoredMemoryAccount } from "../memory-providers/accounts/store.js";
import { memoryProvider } from "../memory-providers/registry.js";
import type { AccountAccess, AccountSpace, MemoryProviderId } from "../memory-providers/types.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import { builtDescription, describeFrom, displayTitle } from "./describe.js";
import {
  isAccountMemorySpaceKind,
  listStoredMemorySpaces,
  setStoredMemorySpaceDescription,
  type StoredMemorySpace,
} from "./store.js";
import { accountMayBeAskedUnbidden } from "./unbidden.js";

const log = createSubsystemLogger("memory-space-registry");

/** The longest one guide read is waited for. */
export const GUIDE_READ_DEADLINE_MS = 8_000;

/** Guides read at once, and at most per listing: a listing is not a crawl. */
const GUIDE_READ_CONCURRENCY = 3;
export const GUIDE_READS_PER_LISTING = 24;

/** How long a guide's opening stands before a listing reads it again. */
export const GUIDE_FRESH_MS = 24 * 60 * 60 * 1000;

export type DescribeRefreshDeps = {
  stored: () => StoredMemorySpace[];
  /** Whether a guide may be read from the account unasked (`unbidden.ts`): never where it could bill by surprise. */
  mayReadGuide: (accountId: string) => boolean;
  accountUrl: (accountId: string) => string | undefined;
  write: typeof setStoredMemorySpaceDescription;
  guide: ((access: AccountAccess, spaceId: string) => Promise<string | null>) | undefined;
  now: () => number;
};

function productionDeps(provider: MemoryProviderId): DescribeRefreshDeps {
  const describe = memoryProvider(provider).describe;
  return {
    stored: listStoredMemorySpaces,
    mayReadGuide: accountMayBeAskedUnbidden,
    accountUrl: (accountId) => readStoredMemoryAccount(accountId)?.url,
    write: setStoredMemorySpaceDescription,
    guide: describe ? (access, spaceId) => describe.guide(access, spaceId) : undefined,
    now: Date.now,
  };
}

export type ListingSeen = { provider: MemoryProviderId; url: string; access: AccountAccess };

/**
 * Records what the listing says about each connected space it reaches, and
 * returns the guide reads still running, so a caller that must wait (a test)
 * can. A page or a tool does not wait for them.
 */
export function refreshDescriptionsFromListing(
  seen: ListingSeen,
  listed: readonly AccountSpace[],
  deps?: DescribeRefreshDeps,
): Promise<void> {
  // Never a reason for the listing itself to fail: the descriptions wait for the next one.
  try {
    return refresh(seen, listed, deps ?? productionDeps(seen.provider));
  } catch (error) {
    log.warn(
      `evt=memory_space_describe_failed provider=${seen.provider} reason=${error instanceof Error ? error.name : "failed"}`,
    );
    return Promise.resolve();
  }
}

function refresh(seen: ListingSeen, listed: readonly AccountSpace[], deps: DescribeRefreshDeps): Promise<void> {
  const byId = new Map(listed.map((space) => [space.id.toLowerCase(), space]));
  const provider = memoryProvider(seen.provider);
  const noun = provider.spaces?.noun.one;
  const now = deps.now();
  const guides: Array<{ row: StoredMemorySpace; space: AccountSpace; title: string }> = [];
  for (const row of deps.stored()) {
    const space = byId.get(row.spaceId.toLowerCase());
    if (!isAccountMemorySpaceKind(row.kind) || row.provider !== seen.provider || !space || !row.account) {
      continue;
    }
    if (deps.accountUrl(row.account) !== seen.url) {
      continue;
    }
    const title = displayTitle({ title: space.title, spaceId: row.spaceId, providerName: provider.name, noun });
    const summary = space.summary?.trim();
    if (summary) {
      deps.write(row.id, { title, ...describeFrom({ providerDescription: summary, built: "" }) }, now);
      continue;
    }
    const fresh = row.described?.from === "guide" && now - row.described.at < GUIDE_FRESH_MS;
    if (fresh || !deps.guide || !deps.mayReadGuide(row.account)) {
      // A guide's opening read before stays until it can be read again; only a space with none gets the built line.
      if (!fresh && row.described?.from !== "guide") {
        deps.write(row.id, { title, ...describeFrom({ built: builtFor(row, title, noun, provider.name) }) }, now);
      }
      continue;
    }
    guides.push({ row, space, title });
  }
  if (guides.length === 0) {
    return Promise.resolve();
  }
  const guide = deps.guide!;
  const tasks = guides.slice(0, GUIDE_READS_PER_LISTING).map(({ row, title }) => async () => {
    const text = await withTimeout(() => guide(seen.access, row.spaceId), {
      timeoutMs: GUIDE_READ_DEADLINE_MS,
      label: "reading a memory space's guide",
    }).catch((error: unknown) => {
      log.info(
        `evt=memory_space_guide_unread space=${row.id} provider=${row.provider} reason=${error instanceof Error ? error.name : "failed"}`,
      );
      return null;
    });
    deps.write(
      row.id,
      { title, ...describeFrom({ guide: text, built: builtFor(row, title, noun, provider.name) }) },
      deps.now(),
    );
  });
  return runTasksWithConcurrency({
    tasks,
    limit: GUIDE_READ_CONCURRENCY,
    onTaskError: (error) => {
      log.warn(
        `evt=memory_space_describe_failed provider=${seen.provider} reason=${error instanceof Error ? error.name : "failed"}`,
      );
    },
  }).then(() => undefined);
}

function builtFor(row: StoredMemorySpace, title: string, noun: string | undefined, providerName: string): string {
  const repository = row.kind === "repository" ? row.repository : undefined;
  return builtDescription({
    title,
    kind: row.kind,
    providerName,
    noun,
    ...(repository
      ? {
          repository: {
            owner: repository.owner,
            repo: repository.repo,
            ...(repository.branch ? { branch: repository.branch } : {}),
          },
        }
      : {}),
  });
}
