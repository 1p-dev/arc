/**
 * "Work with other agents": the chat's files shares (each with its files, its
 * link, the requests waiting, its members and its settings), the form for a
 * new one, and, in a chat another installation started, the chat invite. It
 * behaves as the Share dialog always did; only its name and its place under
 * the second choice are new.
 *
 * A share may start with no files (Frank, 2026-11-15): the agents join and
 * work in the chat, and files are added later.
 */

import type { ReactNode } from "react";
import { setShareChatWakeLimit } from "@/gateway/sharesApi";
import { ShareChatInviteEntry } from "./ShareChatInviteEntry";
import { ShareDraftEntry } from "./ShareDraftEntry";
import { ShareEntry } from "./ShareEntry";
import { ShareFailure } from "./ShareSection";
import { ChatWakeLimit } from "./ShareWakeSettings";
import type { ShareView } from "./share-types";
import type { ChatShares } from "./useChatShares";
import { useShareAction } from "./useShareAction";

export function ShareAgentsPanel({
  sessionKey,
  chat,
  live,
  hostedChat,
  showDraft,
  stagedTabIds,
  made,
  footerShareId,
  onMade,
  onCancelDraft,
}: {
  sessionKey: string;
  chat: ChatShares;
  /** The chat's shares that are asked or active. */
  live: readonly ShareView[];
  hostedChat: boolean;
  showDraft: boolean;
  stagedTabIds?: readonly string[];
  made: { shareId: string; link: string | null } | null;
  /** The one share whose end stands outside its entry: Stop sharing on the choice, or Leave in the footer. */
  footerShareId: string | null;
  onMade: (made: { shareId: string; link: string | null }) => void;
  /** Absent when the form is all there is to show. */
  onCancelDraft?: () => void;
}) {
  const limit = useShareAction(sessionKey);
  const active = live.filter((share) => share.state === "active");

  // The chat's daily limit (Q16): under the one active share's Settings, or after the shares when there are several.
  const wakeLimit: ReactNode =
    active.length > 0 ? (
      <>
        <ChatWakeLimit
          wake={chat.wake}
          busy={limit.busy}
          onLimit={(value) => void limit.run((gw) => setShareChatWakeLimit(gw, sessionKey, value))}
        />
        <ShareFailure sentence={limit.failure?.sentence} />
      </>
    ) : null;
  const limitInEntry = active.length === 1 ? active[0].shareId : null;

  return (
    <div data-share-agents-panel className="min-w-0 divide-y divide-border">
      <p className="pb-3 text-xs leading-4 text-muted-foreground">
        They also see your name, your agent's name and, if you allow it, when your agent is working.
      </p>
      {live.map((share) => (
        <ShareEntry
          key={share.shareId}
          sessionKey={sessionKey}
          share={share}
          wake={chat.wake}
          madeLink={made?.shareId === share.shareId ? made.link : undefined}
          chatSettings={limitInEntry === share.shareId ? wakeLimit : undefined}
          endInFooter={footerShareId === share.shareId}
        />
      ))}
      {limitInEntry === null && wakeLimit ? <div className="min-w-0 py-4">{wakeLimit}</div> : null}
      {showDraft ? (
        <ShareDraftEntry
          sessionKey={sessionKey}
          stagedTabIds={stagedTabIds}
          heading={live.length > 0 ? "New share" : null}
          onMade={onMade}
          onCancel={onCancelDraft}
        />
      ) : null}
      {hostedChat ? (
        <div className="min-w-0 py-4">
          <ShareChatInviteEntry sessionKey={sessionKey} />
        </div>
      ) : null}
    </div>
  );
}
