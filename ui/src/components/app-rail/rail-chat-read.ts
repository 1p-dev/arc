import type { EntryPictureSource } from "@/components/entry-picture/entry-picture";
import { sessionTitle } from "@/components/session-helpers";
import { chatPicture } from "@/components/sidebar/recent-chats/chat-picture";
import { displayTitle, rowToSidebarSession, type SessionIndexListRow } from "@/components/sidebar/recent-chats/session-rows";
import { readSidebarRow } from "@/components/sidebar/recent-chats/sidebar-list-reads";
import type { GatewayClient } from "@/gateway/client";

/** What the rail shows of a chat, taken from its row as the chat list takes it. */
export interface RailChatRow {
  title: string;
  agentId: string | undefined;
  avatarKind: "initials" | "icon" | "image";
  avatarValue: string | null;
  picture: EntryPictureSource;
  unread: number;
}

function railChatRow(row: SessionIndexListRow): RailChatRow {
  const session = rowToSidebarSession(row);
  return {
    title: displayTitle(sessionTitle(session)),
    agentId: session.agentId,
    avatarKind: session.avatarKind ?? "initials",
    avatarValue: session.avatarValue ?? null,
    picture: chatPicture(session),
    unread: session.unreadAgentCount,
  };
}

/**
 * One chat, or null for one that is gone or in the Trash; throws when it could not be read.
 *
 * The list's own read carries the picture, but it has no answer for a hidden chat or one without a message. Whoever put
 * such a chat on the rail still finds it there, from `session_index.get`, which carries `avatarKind` and `avatarValue`
 * through `chatPictureFields`.
 */
export async function readRailChat(gateway: Pick<GatewayClient, "request">, sessionKey: string): Promise<RailChatRow | null> {
  const listed = await readSidebarRow(gateway, sessionKey, { participated: false, orAnyones: () => false });
  if (listed) return railChatRow(listed);
  const response = await gateway.request("session_index.get", { sessionKey });
  if (!response.ok) throw new Error("The chat could not be read.");
  const { session } = (response.payload ?? {}) as { session?: (SessionIndexListRow & { deletedAt?: string | null; trashed?: boolean }) | null };
  return session && !session.deletedAt && !session.trashed ? railChatRow(session) : null;
}
