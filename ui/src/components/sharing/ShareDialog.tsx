/**
 * Share… : two separate things, chosen at the top, each saying in one plain
 * line what it does and where it stands now (Frank, 2026-11-15: "the share
 * modal has two features it covers", and sharing must be explained, not
 * assumed).
 *
 * 1. Share a read-only copy, for people: a snapshot of this chat anyone with
 *    the link can read (`ReadonlyCopyPanel`).
 * 2. Work with other agents: agents from other installations join this chat to
 *    work with yours on the files chosen (`ShareAgentsPanel`, the files shares
 *    and, in a chat another installation started, the chat invite). The chat
 *    itself is never sent.
 *
 * The title stays pinned; the choices and the chosen panel scroll under it
 * (on a phone the choices then leave the panel the screen), and nothing in
 * the body is wider than the dialog. Focus opens on the chosen choice. While a
 * choice shares, its tile carries Stop sharing at its bottom right, a small red
 * button (Frank, 2026-11-16). The footer holds the chosen panel's primary
 * action at the right, and a member's Leave at the left. On a phone the two
 * choices stack.
 */

import { useRef, useState, type RefObject } from "react";
import { Plus } from "lucide-react";
import { QuietScroller } from "@/components/QuietScroller";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ReadonlyCopyFooter, ReadonlyCopyPanel } from "./ReadonlyCopyPanel";
import { ShareAgentsPanel } from "./ShareAgentsPanel";
import { ShareChoicePicker } from "./ShareChoicePicker";
import { ShareEndAction } from "./ShareEntry";
import { ShareStopSharing } from "./ShareStopSharing";
import { SHARE_SMALL_BUTTON } from "./ShareSection";
import { EMPTY_READONLY_DRAFT, type ReadonlyCopyDraft } from "./readonly-copy-words";
import { agentsStatus, initialShareChoice, readonlyCopyStatus, type ShareChoice } from "./share-choice-status";
import { isShareLive } from "./share-types";
import { useChatShares } from "./useChatShares";

type Made = { shareId: string; link: string | null };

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
  /** Tabs to start a new share with (the tab menu's "New share…"); opens on Work with other agents. */
  stagedTabIds?: readonly string[];
  /** Where focus goes when the dialog closes, when what opened it has gone (a menu item); otherwise what had focus. */
  returnFocusTo?: RefObject<HTMLElement | null>;
}) {
  const chat = useChatShares(open ? sessionKey : null);
  const [picked, setPicked] = useState<ShareChoice | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [made, setMade] = useState<Made | null>(null);
  const [madeCopy, setMadeCopy] = useState<Made | null>(null);
  // The copy whose new link the dialog has moved to: once, not again when its choice is picked anew.
  const [landedCopy, setLandedCopy] = useState<string | null>(null);
  const [copyDraft, setCopyDraft] = useState<ReadonlyCopyDraft>(EMPTY_READONLY_DRAFT);
  const [stagedDismissed, setStagedDismissed] = useState(false);
  const selectedChoiceRef = useRef<HTMLButtonElement | null>(null);

  const live = chat.shares.filter(isShareLive);
  const staged = stagedTabIds !== undefined && stagedTabIds.length > 0 && !stagedDismissed && made === null;
  // With nothing shared yet the form is the whole of the choice, so it is simply there.
  const nothingYet = live.length === 0 && !hostedChat;
  const showDraft = drafting || staged || nothingYet;
  const choice = picked ?? initialShareChoice({ staged, hostedChat, shares: chat.shares, copy: chat.readonlyCopy });
  // The one share this chat owns and runs: Stop sharing on its choice ends it.
  const owned = live.length === 1 && live[0]?.role === "owner" && live[0].state === "active" ? live[0] : null;
  // One share on screen that this chat joined or asked to: its Leave stands at the footer's left edge.
  const footerShare = live.length === 1 && !showDraft && !owned ? live[0] : null;

  const close = (next: boolean) => {
    if (!next) {
      setPicked(null);
      setDrafting(false);
      setMade(null);
      setMadeCopy(null);
      setLandedCopy(null);
      setCopyDraft(EMPTY_READONLY_DRAFT);
      setStagedDismissed(false);
    }
    onOpenChange(next);
  };

  const agentsFooter = !showDraft ? (
    <>
      {footerShare ? <ShareEndAction sessionKey={sessionKey} share={footerShare} /> : <span />}
      <Button type="button" size="sm" className={`${SHARE_SMALL_BUTTON} gap-1.5`} onClick={() => setDrafting(true)}>
        <Plus aria-hidden />
        New share
      </Button>
    </>
  ) : null;

  const footer =
    choice === "copy" ? (
      <ReadonlyCopyFooter sessionKey={sessionKey} copy={chat.readonlyCopy} draft={copyDraft} onMade={setMadeCopy} />
    ) : (
      agentsFooter
    );

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        data-share-dialog
        className="flex max-h-[100dvh] w-[calc(100vw-1rem)] max-w-2xl flex-col gap-0 overflow-hidden p-0 sm:max-h-[85vh] sm:rounded-2xl"
        onOpenAutoFocus={(event) => {
          // Focus starts on the chosen choice, the dialog's first question, not on whatever control comes first.
          const tile = selectedChoiceRef.current;
          if (!tile) return;
          event.preventDefault();
          tile.focus();
        }}
        onCloseAutoFocus={(event) => {
          const target = returnFocusTo?.current;
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
      >
        <DialogHeader className="shrink-0 space-y-1 px-4 pb-3 pt-5 pr-12 text-left sm:px-5 sm:pr-12">
          <DialogTitle className="text-base font-semibold leading-6">Share</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            Two different things. Choose one; each says what it shares.
          </DialogDescription>
        </DialogHeader>

        <QuietScroller
          data-share-dialog-body=""
          data-share-dialog-choice={choice}
          frameClassName="min-w-0 flex-auto"
          className="min-w-0 overflow-y-auto overflow-x-hidden overscroll-contain px-4 pb-4 sm:px-5"
        >
          {/* In the body, so on a phone the two choices scroll away and leave the panel the screen. */}
          <ShareChoicePicker
            value={choice}
            onChange={setPicked}
            copyStatus={readonlyCopyStatus(chat.readonlyCopy)}
            agentsStatus={agentsStatus(chat.shares)}
            copyStop={
              chat.readonlyCopy?.state === "active" ? (
                <ShareStopSharing sessionKey={sessionKey} share={chat.readonlyCopy} what="copy" />
              ) : null
            }
            agentsStop={owned ? <ShareStopSharing sessionKey={sessionKey} share={owned} what="agents" /> : null}
            selectedRef={selectedChoiceRef}
          />
          <div className="mt-4 border-t border-border pt-4">
            {choice === "copy" ? (
              <ReadonlyCopyPanel
                sessionKey={sessionKey}
                copy={chat.readonlyCopy}
                madeLink={madeCopy && madeCopy.shareId === chat.readonlyCopy?.shareId ? madeCopy.link : undefined}
                landOnLink={madeCopy !== null && landedCopy !== madeCopy.shareId}
                onLanded={() => setLandedCopy(madeCopy?.shareId ?? null)}
                draft={copyDraft}
                onDraft={setCopyDraft}
              />
            ) : (
              <ShareAgentsPanel
                sessionKey={sessionKey}
                chat={chat}
                live={live}
                hostedChat={hostedChat}
                showDraft={showDraft}
                stagedTabIds={stagedTabIds}
                made={made}
                footerShareId={(owned ?? footerShare)?.shareId ?? null}
                onMade={(next) => {
                  setMade(next);
                  setDrafting(false);
                }}
                onCancelDraft={
                  nothingYet
                    ? undefined
                    : () => {
                        setDrafting(false);
                        setStagedDismissed(true);
                      }
                }
              />
            )}
          </div>
        </QuietScroller>

        {footer ? (
          <div
            data-share-dialog-footer
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 sm:px-5"
          >
            {footer}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
