/**
 * The instance's chat index: chats by keyword always, and by meaning when that
 * is switched on, with every per-chat rule applied exactly (section 02). It is
 * the instance's own account, listed without being added, and takes no saves:
 * chats are not saved by an agent. Its search is `context_search`'s
 * `instance-index` source kind (`search/sources/kinds/instance-index.ts`).
 */

import type { MemoryProvider } from "../types.js";
import { INSTANCE_INDEX_ID, instanceIndexDeclares } from "./declares.js";

export const instanceIndexProvider: MemoryProvider = {
  id: INSTANCE_INDEX_ID,
  name: "Chat index",
  description: "This instance's own index of its chats: by keyword always, by meaning when switched on.",
  declares: instanceIndexDeclares,
  // Keyword search costs nothing; search by meaning bills the embedding
  // account the operator chose, under that account's own switch.
  own: {
    runs: "instance",
    bills: "included",
    takesSaves: false,
    id: "instance:chat-index",
    name: "This instance's chat index",
    present: () => true,
  },
};
