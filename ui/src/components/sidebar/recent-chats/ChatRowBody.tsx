import type { ReactNode } from "react";
import { MessageSquare } from "lucide-react";
import { EntryPicture } from "@/components/entry-picture/EntryPicture";
import type { EntryPictureSource } from "@/components/entry-picture/entry-picture";
import { chatLettersName } from "./chat-picture";
import { chatRowTime } from "./chat-row-time";
import { AgentCount, ChatRowPin, NeedsYouMark, UnreadCountPill, UnreadCountText } from "./row-parts";

export interface ChatRowBodyProps {
  sessionKey: string;
  title: string;
  /** The picture chosen for the chat; its letters when there is none. */
  picture?: EntryPictureSource;
  /** The chat's own agent; none when it is not known or no longer exists. */
  agentName?: string;
  /** The start of that agent's last reply, in plain words. */
  lastReply?: string | null;
  /** The time the list orders the chat by. */
  at?: number | null;
  /** Unread replies; 0 on a chat that is read or open. */
  unreadCount?: number;
  /** Something in the person's Inbox came from this chat. */
  needsYou?: boolean;
  /** How many agents work in it; shown from two up. */
  agentCount?: number | null;
  pinned?: boolean;
  /** Line one's other marks, between the title and the pin: the harness, a team room, a live call, folded helpers. */
  marks?: ReactNode;
  /** The row of Sidekick's panel: the title alone, led by its unread count. */
  oneLine?: boolean;
}

const LETTERS: EntryPictureSource = { kind: "letters" };

/**
 * What stands inside a chat's row: its picture, then its title with the pin and the time, then its agent's name with the
 * start of the last reply. One body for every place a chat's row is drawn (Recent, a folder, Pinned, the search), so
 * they can't drift apart; the row round it, with its menu, its drag and its selection, is each place's own.
 *
 * At the right of line two stands one thing: the mark of a chat that waits for the person, or else its unread count, or
 * else the number of its agents. The mark's and the count's words follow the title, so the row is read title first.
 */
export function ChatRowBody({ sessionKey, title, picture = LETTERS, agentName, lastReply, at, unreadCount = 0, needsYou, agentCount, pinned, marks, oneLine }: ChatRowBodyProps) {
  if (oneLine) {
    return (
      <>
        <UnreadCountPill count={unreadCount} />
        <span data-sidebar-chat-title className="min-w-0 flex-1 truncate">{title}</span>
        {marks}
        <UnreadCountText count={unreadCount} />
        {pinned ? <ChatRowPin oneLine /> : null}
      </>
    );
  }
  const time = chatRowTime(at);
  // The spaces between the parts are for the row's spoken name; a flex row drops them from the layout.
  return (
    <>
      <EntryPicture
        source={picture}
        name={chatLettersName(title, agentName)}
        seed={sessionKey.toLowerCase()}
        fallbackIcon={MessageSquare}
        size={40}
        shape="round"
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span data-sidebar-chat-title className="min-w-0 flex-1 truncate leading-5">{title}</span>
          {needsYou ? <span className="sr-only">, needs you</span> : null}
          <UnreadCountText count={unreadCount} />
          {marks}
          {pinned ? <ChatRowPin /> : null}{" "}
          {time ? <span data-sidebar-chat-time className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">{time}</span> : null}
        </span>{" "}
        <span data-sidebar-chat-line-two className="flex h-5 items-center gap-1.5 text-[13px] font-normal leading-5 [@media(pointer:coarse)]:group-has-[[data-sidebar-chat-action]]:pr-3.5">
          <span className="flex min-w-0 flex-1">
            {/* The name gives way first, at about a third of the line, so that some of the reply always shows. Its colon is
                cut with it: after the box it would stand apart from the "…", which rarely fills the box to its end. */}
            {agentName ? <span data-sidebar-chat-agent className={`truncate ${lastReply ? "max-w-[35%] shrink-0" : ""}`}>{agentName}{lastReply ? ":" : null}</span> : null}
            {agentName && lastReply ? <span className="shrink-0 whitespace-pre"> </span> : null}
            {lastReply ? <span data-sidebar-chat-last-reply className="min-w-0 flex-1 truncate text-muted-foreground">{lastReply}</span> : null}
          </span>
          {needsYou ? <NeedsYouMark /> : unreadCount > 0 ? <UnreadCountPill count={unreadCount} /> : <AgentCount count={agentCount} />}
        </span>
      </span>
    </>
  );
}
