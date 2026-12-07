/**
 * The one step that makes a "connect again" memory live, as every refusal and
 * card names it: connecting it from its account, which proves the space with
 * the key here and gives it an index record. Its links were kept, so it comes
 * back with the places it had.
 */

import type { ConnectAgainMemorySpace } from "./registry.js";

export function connectAgainStep(space: Pick<ConnectAgainMemorySpace, "account" | "spaceId">): string {
  if (space.account) {
    return `Connect it again on the Memories page, or with memory_accounts action=connect account=${JSON.stringify(space.account)} space=${JSON.stringify(space.spaceId)}; it keeps the places it had.`;
  }
  return `Its account is not here: add the account again on the Memory Accounts page, then connect the space ${JSON.stringify(space.spaceId)} from it, and it keeps the places it had.`;
}
