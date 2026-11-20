/**
 * A memory account's key carried to every memory connected from it: each
 * memory's own index record moves onto the key the account's row holds now
 * (`rekeyIndexRecord`), one memory at a time and each on its own, so a memory
 * the key does not open stops none of the others. A memory left behind keeps
 * the key it had and its own grant on it, so it searches as before, and comes
 * back with the step that moves it. Every add of the account tries again each
 * memory whose record holds another key than the account's, so adding it
 * again with the same key finishes the job once the key reaches the space
 * (review, 2026-11-20: the first refusal stopped the loop, and adding again
 * skipped the rekey because the account's key was already the new one).
 *
 * Each record is rewritten in the queue a connect of its space waits in
 * (`oneConnectAtATime`), so a key change and a connect again never write one
 * record at once: each takes back only a grant it made, which is safe only
 * while no other write of that record runs between its grant and its take-back.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { listConnectedMemorySpaces } from "../../memory-space-registry/registry.js";
import { readStoredMemorySpace } from "../../memory-space-registry/store.js";
import { oneConnectAtATime } from "./connect-space.js";
import { emitMemoryConnectionUpdated } from "./connections-updated.js";
import { rekeyIndexRecord } from "./index-record-write.js";
import type { StoredMemoryAccount } from "./store.js";
import { hostOf, requireAddableProvider, requireStoredMemoryAccount } from "./views.js";

const log = createTaggedLogger(createSubsystemLogger("memory-accounts"), "memory-accounts");

/** A memory still on the key it had: what refused the account's key, and the step that moves it. */
export type MemoryLeftOnOldKey = {
  /** The memory's registry id. */
  id: string;
  title: string;
  /** Its index record, which still holds the key it had. */
  sourceId: string;
  /** The refusal's code. */
  code: string;
  /** Why it stays on the key it had, and the step to take. */
  message: string;
};

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code ? code : "memory_rekey_failed";
}

function leftMessage(account: StoredMemoryAccount, title: string, spaceId: string, code: string): string {
  const connectAgain = `memory_accounts action=connect account=${account.id} space=${spaceId}`;
  if (code === "memory_index_record_not_here") {
    return `${title} has no index record of its own at ${hostOf(account.url)}, so it stays on the key it had and nothing was made. Connect it again from the account: ${connectAgain}.`;
  }
  const provider = requireAddableProvider(account.provider).name;
  return `${provider} at ${hostOf(account.url)} did not open ${title} with the account's key (${code}), so it still searches with the key it had. Once the key reaches it, add the account again with the same key, or connect it again: ${connectAgain}. Or give the account a key that reaches it.`;
}

/** One memory's record onto the account's key, read again in the queue, since a connect again may have moved it. */
async function rekeyMemory(accountId: string, memoryId: string): Promise<boolean> {
  const row = readStoredMemorySpace(memoryId);
  // Disconnected, or taken by another account's connect, meanwhile: nothing of this account's to move.
  if (!row || row.account !== accountId || !row.indexSource) {
    return false;
  }
  return (await rekeyIndexRecord({ accountId, space: row.spaceId, sourceId: row.indexSource })) === "moved";
}

/**
 * Moves every memory connected from the account onto its key as the account's
 * row holds it now, never a key a caller names, and returns the memories left
 * on the key they had.
 */
export async function rekeyAccountMemories(accountId: string): Promise<MemoryLeftOnOldKey[]> {
  const account = requireStoredMemoryAccount(accountId);
  const left: MemoryLeftOnOldKey[] = [];
  for (const memory of listConnectedMemorySpaces().filter((entry) => entry.account === account.id)) {
    try {
      const moved = await oneConnectAtATime(account.provider, memory.spaceId, () => rekeyMemory(account.id, memory.id));
      if (moved) {
        emitMemoryConnectionUpdated("rekey", memory.id);
      }
    } catch (error) {
      const code = codeOf(error);
      log.warn({
        evt: "memory-rekey-left-on-old-key",
        account: account.id,
        memory: memory.id,
        source: memory.indexSource,
        code,
      });
      left.push({
        id: memory.id,
        title: memory.title,
        sourceId: memory.indexSource,
        code,
        message: leftMessage(account, memory.title, memory.spaceId, code),
      });
    }
  }
  return left;
}
