/**
 * What the chat index can do at all (section 06's table): chats by keyword,
 * and by meaning when switched on, bounded by date; nothing to keep in order,
 * share or copy. Search by meaning bills the embedding account the operator
 * chose, under that account's own switch, so nothing counts here.
 */

import type { MemoryProviderDeclares } from "../types.js";

/** The provider's id, which only this folder spells. */
export const INSTANCE_INDEX_ID = "instance-index" as const;

export const instanceIndexDeclares: MemoryProviderDeclares = {
  serves: ["chats"],
  hitOpens: "chat-message",
  dateFilter: true,
  sleep: "none",
  sharesWith: [],
  copiesOut: false,
  copiesIn: false,
  meters: [],
};
