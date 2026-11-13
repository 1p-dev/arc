/**
 * Share… (private-repo/1p/plans/shared-documents/, the chat UI): every files share bound to
 * this chat or asked from it, then New share; and, in a chat another
 * installation started with one of this installation's agents, the chat kind's
 * invite link (Q19). The chat itself never crosses: only the files turned on.
 *
 * The header stays pinned while the body scrolls, and nothing in the body is
 * wider than the dialog: every row shrinks (`min-w-0`) and long names, paths
 * and links are cut with an ellipsis. The footer holds the house's two edges:
 * End (or Leave) at the left when the dialog shows one share, New share at the
 * right.
 */

import { useState, type RefObject } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { setShareChatWakeLimit } from "@/gateway/sharesApi";
import { cn } from "@/lib/utils";
import { ShareChatInviteEntry } from "./ShareChatInviteEntry";
import { ShareDraftEntry } from "./ShareDraftEntry";
import { ShareEndAction, ShareEntry } from "./ShareEntry";
import { SHARE_SMALL_BUTTON, ShareFailure } from "./ShareSection";
import { ChatWakeLimit } from "./ShareWakeSettings";
import { isShareLive } from "./share-types";
import { useChatShares } from "./useChatShares";
import { useShareAction } from "./useShareAction";

export function ShareDialog({
  sessionKey,
  open,
  onOpenChange,
  hostedChat = false,
  stagedTabIds,
  returnFocusTo,
}: {
  sessionKey: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostedChat?: boolean;
  /** Tabs to start a new share with (the tab menu's "New share…"). */
  stagedTabIds?: readonly string[];
  /** Where focus goes when the dialog closes, when what opened it has gone (a menu item); otherwise what had focus. */
  returnFocusTo?: RefObject<HTMLElement | null>;
}) {
  const chat = useChatShares(open ? sessionKey : null);
  const limit = useShareAction(sessionKey);
  const [drafting, setDrafting] = useState(false);
  const [made, setMade] = useState<{ shareId: string; link: string | null } | null>(null);
  const [stagedDismissed, setStagedDismissed] = useState(false);
  const live = chat.shares.filter(isShareLive);
  const staged = stagedTabIds !== undefined && stagedTabIds.length > 0 && !stagedDismissed && made === null;
  const showDraft = drafting || staged;
  const active = live.filter((share) => share.state === "active");
  // One share on screen: its End or Leave stands at the footer's left edge.
  const footerShare = live.length === 1 && !showDraft ? live[0] : null;

  const close = (next: boolean) => {
    if (!next) {
      setDrafting(false);
      setMade(null);
      setStagedDismissed(false);
    }
    onOpenChange(next);
  };

  // The chat's daily limit (Q16): under the one active share's Settings, or
  // after the shares when there are several.
  const wakeLimit =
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
  const bodyEmpty = live.length === 0 && !showDraft && !hostedChat;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="flex max-h-[100dvh] w-[calc(100vw-1rem)] max-w-xl flex-col gap-0 overflow-hidden p-0 sm:max-h-[85vh] sm:rounded-2xl"
        onCloseAutoFocus={(event) => {
          const target = returnFocusTo?.current;
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
      >
        <DialogHeader className={cn("shrink-0 space-y-1 px-5 pb-3 pt-5 pr-12 text-left", !bodyEmpty && "border-b border-border")}>
          <DialogTitle className="text-base font-semibold leading-6">Share</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            This chat stays private. Only the files you turn on are shared.
          </DialogDescription>
        </DialogHeader>

        <div
          data-share-dialog-body
          hidden={bodyEmpty}
          className="min-h-0 min-w-0 flex-1 divide-y divide-border overflow-y-auto overflow-x-hidden overscroll-contain px-5"
        >
          {live.map((share) => (
            <ShareEntry
              key={share.shareId}
              sessionKey={sessionKey}
              share={share}
              wake={chat.wake}
              madeLink={made?.shareId === share.shareId ? made.link : undefined}
              chatSettings={limitInEntry === share.shareId ? wakeLimit : undefined}
              endInFooter={footerShare?.shareId === share.shareId}
            />
          ))}
          {limitInEntry === null && wakeLimit ? <div className="min-w-0 py-4">{wakeLimit}</div> : null}
          {showDraft ? (
            <ShareDraftEntry
              sessionKey={sessionKey}
              stagedTabIds={stagedTabIds}
              onMade={(next) => {
                setMade(next);
                setDrafting(false);
              }}
              onCancel={() => {
                setDrafting(false);
                setStagedDismissed(true);
              }}
            />
          ) : null}
          {hostedChat ? (
            <div className="min-w-0 py-4">
              <ShareChatInviteEntry sessionKey={sessionKey} />
            </div>
          ) : null}
        </div>

        {showDraft ? null : (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3">
            {footerShare ? <ShareEndAction sessionKey={sessionKey} share={footerShare} /> : <span />}
            {showDraft ? null : (
              <Button type="button" size="sm" className={SHARE_SMALL_BUTTON} onClick={() => setDrafting(true)}>
                <Plus aria-hidden />
                New share
              </Button>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
