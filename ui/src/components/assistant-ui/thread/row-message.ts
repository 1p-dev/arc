/**
 * The message a reply's row draws, read from the same store as the list of rows (ThreadMessageList.tsx).
 *
 * assistant-ui's `useMessage` listens to the runtime itself, which speaks a task before that store does. Words that go
 * from one row to another, as a stopped reply's do once they are written down, then leave the first row before the
 * second is there. Whatever reads the layout in between has the browser cut the scroll position to the shorter thread,
 * and somebody reading in those words loses their place. Read here, both rows change in one commit.
 *
 * Field by field, because the store's message also changes when the pointer comes over the row.
 */
import { useMemo } from "react";
import type { MessageState } from "@assistant-ui/react";
import { useAuiState } from "@assistant-ui/store";

export type RowMessage = Pick<MessageState, "id" | "content" | "createdAt" | "metadata" | "status" | "isLast">;

export function useRowMessage(): RowMessage {
  const id = useAuiState((s) => s.message.id);
  const content = useAuiState((s) => s.message.content);
  const createdAt = useAuiState((s) => s.message.createdAt);
  const metadata = useAuiState((s) => s.message.metadata);
  const status = useAuiState((s) => s.message.status);
  const isLast = useAuiState((s) => s.message.isLast);
  return useMemo(() => ({ id, content, createdAt, metadata, status, isLast }), [id, content, createdAt, metadata, status, isLast]);
}
