import { NoticeText } from "@/components/ui/notice";
import { NEW_CHAT_TITLE } from "@/components/session-helpers";
import type { RouterReplaceChats } from "@/lib/routerReplaceConfirm";

/** Whether there is anything to say about the chats set to a router's accounts. */
export function hasRouterReplaceChats(chats: RouterReplaceChats | undefined): chats is RouterReplaceChats {
  return Boolean(chats && (chats.total > 0 || chats.incomplete));
}

/** How many chats are set to the router's accounts, and which: said before the router's address is replaced. */
export function RouterReplaceChatsText({ chats }: { chats: RouterReplaceChats | undefined }) {
  if (!hasRouterReplaceChats(chats)) return null;
  const more = Math.max(0, chats.total - chats.helpers - chats.named.length);
  const parts = [
    ...chats.named.map((chat) => `“${chat.title ?? NEW_CHAT_TITLE}”`),
    ...(more > 0 ? [`${more} more`] : []),
    ...(chats.helpers > 0 ? [`${chats.helpers} started by another chat`] : []),
  ];
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts.join("");
  return (
    <div className="[overflow-wrap:anywhere]" data-router-replace-chats>
      <NoticeText>
        {chats.total > 0
          ? `${chats.total === 1 ? "1 chat is" : `${chats.total} chats are`} set to this router's accounts now: ${list}.`
          : null}
        {chats.incomplete ? " Not all chats could be read, so there may be more." : null}
      </NoticeText>
    </div>
  );
}
