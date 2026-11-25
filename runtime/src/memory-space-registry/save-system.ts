/**
 * How a note is saved to a memory space connected from an account: a
 * repository space by its repository's save system (`repository-save.ts`),
 * any other by its provider's (`MemoryProvider.save`), or not from here at
 * all. `save_memory`'s route (`memory-providers/accounts/save-rule.ts`) and
 * the MCP server's list of memory spaces (`listing.ts`) both read this one
 * answer, so an agent is told one way to save to a space wherever it asks.
 */

import { memoryProvider } from "../memory-providers/registry.js";
import type { RepositoryFacts } from "../memory-providers/repository-facts.js";
import type { MemoryProviderId } from "../memory-providers/types.js";
import type { SaveSystem } from "../memory-save/types.js";
import { repositorySaveSystem } from "./repository-save.js";

export function connectedSpaceSaveSystem(space: {
  kind: string;
  provider: MemoryProviderId;
  repository?: RepositoryFacts;
}): SaveSystem | undefined {
  return repositorySaveSystem(space) ?? memoryProvider(space.provider).save;
}
