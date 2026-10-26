/**
 * Share… (planning/shared-documents, the chat UI): every files share bound to
 * this chat or asked from it, then New share; and, in a chat another
 * installation started with one of this installation's agents, the chat kind's
 * invite link (Q19). The chat itself never crosses: only the files turned on.
 */

import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { setShareChatWakeLimit } from "@/gateway/sharesApi";
import { ShareChatInviteEntry } from "./ShareChatInviteEntry";
import { ShareDraftEntry } from "./ShareDraftEntry";
import { ShareEntry } from "./ShareEntry";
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
}: {
  sessionKey: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostedChat?: boolean;
  /** Tabs to start a new share with (the tab menu's "New share…"). */
  stagedTabIds?: readonly string[];
}) {
  const chat = useChatShares(open ? sessionKey : null);
  const limit = useShareAction(sessionKey);
  const [drafting, setDrafting] = useState(false);
  const [made, setMade] = useState<{ shareId: string; link: string | null } | null>(null);
  const [stagedDismissed, setStagedDismissed] = useState(false);
  const live = chat.shares.filter(isShareLive);
  const staged = stagedTabIds !== undefined && stagedTabIds.length > 0 && !stagedDismissed && made === null;
  const showDraft = drafting || staged;

  const close = (next: boolean) => {
    if (!next) {
      setDrafting(false);
      setMade(null);
      setStagedDismissed(false);
    }
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[100dvh] w-[min(36rem,calc(100vw-1rem))] overflow-y-auto sm:max-h-[85vh]">
        <DialogHeader>
          <DialogTitle>Share</DialogTitle>
          <DialogDescription>This chat stays private. Only the files you turn on are shared.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {live.map((share) => (
            <ShareEntry
              key={share.shareId}
              sessionKey={sessionKey}
              share={share}
              wake={chat.wake}
              madeLink={made?.shareId === share.shareId ? made.link : undefined}
            />
          ))}
          {live.some((share) => share.state === "active") ? (
            <ChatWakeLimit
              wake={chat.wake}
              busy={limit.busy}
              onLimit={(value) => void limit.run((gw) => setShareChatWakeLimit(gw, sessionKey, value))}
            />
          ) : null}
          {limit.failure ? (
            <p role="alert" className="text-[11px] text-destructive">
              {limit.failure.sentence}
            </p>
          ) : null}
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
          ) : (
            <Button type="button" size="sm" variant="outline" onClick={() => setDrafting(true)}>
              <Plus className="h-4 w-4" aria-hidden />
              New share
            </Button>
          )}
          {hostedChat ? <ShareChatInviteEntry sessionKey={sessionKey} /> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
