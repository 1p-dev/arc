import { parseChatRoute } from "@/lib/chat-routes";
import { NEW_CHAT_PROJECT_ROUTE } from "@/lib/project-routes";

/** The pages that have the chat list beside the app rail: a chat, a new chat, and the page that asks for its project. */
export function pageHasChatList(pathname: string): boolean {
  return pathname === NEW_CHAT_PROJECT_ROUTE || parseChatRoute(pathname).kind !== "outside";
}
