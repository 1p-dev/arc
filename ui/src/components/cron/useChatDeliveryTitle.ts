import { chatTitleOrDefault } from "@/components/session-helpers";
import { useSessionIndexEntry } from "@/gateway/sessionIndexReadCache";

/**
 * The title of the chat a job posts its answers into (delivery "chat"), read
 * from the chat catalogue and kept current as the chat is renamed. A chat that
 * is gone reads as the catalogue's new-chat fallback.
 */
export function useChatDeliveryTitle(sessionKey: string | undefined): string {
  const entry = useSessionIndexEntry(sessionKey ?? null);
  return chatTitleOrDefault(entry?.title, entry?.pinLabel);
}
