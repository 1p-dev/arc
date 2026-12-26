import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { getAuthProfileStoreFileStamp, getAuthProfileStoreGeneration } from "../agents/auth-profiles/store.js";
import { providersStoreRevision } from "../agents/providers/store.js";
import { routingStoreRevision } from "../agents/routing/store.js";

/**
 * What an opened embedder was judged by: the accounts, the providers and the routing lists as they stand. An embedder
 * kept between searches is reused only while this stays the same, so an account or a provider switched off is not
 * called again. Undefined while the accounts' file has just been written: nothing is reused then.
 */
export function embeddingAccountsStamp(now?: number): string | undefined {
  const file = getAuthProfileStoreFileStamp(resolvePlayerOneCodingAgentDir(), now);
  return file === undefined
    ? undefined
    : [file, getAuthProfileStoreGeneration(), providersStoreRevision(), routingStoreRevision()].join("|");
}
