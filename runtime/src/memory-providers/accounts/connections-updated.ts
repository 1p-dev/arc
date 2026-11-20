/**
 * Tells every open page that a connected memory changed: a connect, a connect
 * again, a change of where it is used, a disconnect or a new key from its
 * account. The Memories page reads its accounts again on any
 * `context_connections.updated` (`useMemoryAccounts` in the UI), and a
 * Knowledge page on one that names no project (`knowledgeEventConcernsProject`),
 * so a change an agent made through `memory_accounts`, or another tab made,
 * shows without a reload. The Fold Sources service used to send one while it
 * made the memory's index record; the memory provider writes that record
 * itself now (`index-record-write.ts`), so it sends its own.
 */

import { emitContextConnectionsUpdated } from "../../infra/domain-events/publishers.js";

export type MemoryConnectionChange = "connect" | "update" | "rekey" | "disconnect";

export function emitMemoryConnectionUpdated(action: MemoryConnectionChange, memoryId: string): void {
  // Names no project: a memory can be used in every project, and a change can take it out of some.
  emitContextConnectionsUpdated([], { action, entityType: "memory", entityId: memoryId });
}
