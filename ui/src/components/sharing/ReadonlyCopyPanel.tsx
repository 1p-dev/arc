/**
 * "Share a read-only copy": a page people can read, made from this chat: a
 * Copy (a snapshot until Update copy) or Live (taken again after each turn).
 * Anyone with the link can read it. Before there is one, its settings (Copy
 * or Live, what readers see) and how long its link works, and Make link; once
 * there is one, its link with Copy and New link (the link itself copies on a
 * click), when it was taken and how often it was read, its settings, and the
 * chat's shared files it offers, each with Share or Don't share (applied at
 * once, Copy or Live): a change to what readers see applies at once to a Live
 * copy; on a Copy, what shows readers less applies at once and what shows
 * them more waits for Update copy (the runtime's `retake-rule.ts`). Update
 * copy stands in the dialog's footer (`ReadonlyCopyFooter`), and Stop sharing
 * on the choice above (`ShareStopSharing`).
 *
 * Making, updating and ending a copy are a person's own calls from this page
 * (`shares.create`, `shares.update`, `shares.end`); an agent only suggests one
 * on a card.
 */

import { useEffect, useRef, type RefObject } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { createShare, updateReadonlyCopy, type ReadonlyCopySettings } from "@/gateway/sharesApi";
import { PeerText } from "./PeerText";
import { ShareExpiryField } from "./ShareExpiryField";
import { ReadonlyCopyFiles, ReadonlyCopySettingsSections } from "./ReadonlyCopySettings";
import { ShareLinkBlock } from "./ShareLinkBlock";
import { SHARE_SMALL_BUTTON, ShareFailure, ShareSection } from "./ShareSection";
import { readonlyCopyFacts, type ReadonlyCopyDraft } from "./readonly-copy-words";
import type { ShareView } from "./share-types";
import { useRefreshShares } from "./useChatShares";
import { useShareAction } from "./useShareAction";

/**
 * A copy just made: its link and Copy button scroll into view, smoothly unless
 * the person asked for less motion, and the keyboard lands on Copy (Frank,
 * 2026-11-16: "the window should scroll up to the copy link"). Once per copy:
 * the dialog says when (`land`), and is told it happened (`onLanded`).
 */
function useMadeLinkInView(panel: RefObject<HTMLDivElement | null>, link: string | null, land: boolean, onLanded?: () => void) {
  useEffect(() => {
    if (!link || !land) return;
    const block = panel.current?.querySelector<HTMLElement>("[data-share-link-block]");
    if (!block) return;
    const still = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    block.scrollIntoView?.({ block: "nearest", behavior: still ? "auto" : "smooth" });
    block.querySelector<HTMLButtonElement>("[data-share-link-copy]")?.focus({ preventScroll: true });
    onLanded?.();
    // Once the link is there and the dialog asks: a new `onLanded` each render is not a reason to land again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel, link, land]);
}

export function ReadonlyCopyPanel({
  sessionKey,
  copy,
  madeLink,
  draft,
  onDraft,
  landOnLink = false,
  onLanded,
}: {
  sessionKey: string;
  copy: ShareView | null;
  /** The link `shares.create` answered, shown at once for a copy just made. */
  madeLink?: string | null;
  /** Bring that link into view and put the keyboard on Copy link: once, for a copy just made. */
  landOnLink?: boolean;
  onLanded?: () => void;
  draft: ReadonlyCopyDraft;
  onDraft: (draft: ReadonlyCopyDraft) => void;
}) {
  const action = useShareAction(sessionKey);
  const refresh = useRefreshShares(sessionKey);
  const panel = useRef<HTMLDivElement | null>(null);
  useMadeLinkInView(panel, copy ? (madeLink ?? null) : null, landOnLink, onLanded);

  if (!copy) {
    return (
      <div data-share-copy-panel="new" className="min-w-0 divide-y divide-border">
        <ReadonlyCopySettingsSections
          settings={draft.settings}
          busy={false}
          existing={false}
          onChange={(next) => onDraft({ ...draft, settings: { ...draft.settings, ...next } })}
        />
        <ShareSection title="Link">
          <ShareExpiryField value={draft.expiresInDays} onChange={(days) => onDraft({ ...draft, expiresInDays: days })} />
        </ShareSection>
      </div>
    );
  }

  const slot = copy.readonlyCopy;
  const settings: ReadonlyCopySettings = {
    operatorLabel: slot?.operatorLabel ?? "name",
    live: slot?.live ?? false,
  };
  return (
    <div ref={panel} data-share-copy-panel="live" data-share-copy={copy.shareId} className="min-w-0 divide-y divide-border">
      <ShareSection title="Link">
        <p className="min-w-0 truncate text-sm font-medium text-foreground">
          <PeerText value={copy.name || "Read-only copy"} />
        </p>
        <ShareLinkBlock
          share={copy}
          kind="readonly"
          madeLink={madeLink}
          onChanged={refresh}
          expiry={
            <p data-share-copy-facts className="min-w-0 text-xs text-muted-foreground">
              {readonlyCopyFacts(copy, Date.now())}
            </p>
          }
        />
      </ShareSection>
      <ReadonlyCopySettingsSections
        settings={settings}
        busy={action.busy}
        existing
        waiting={slot?.waitingFor ?? []}
        onChange={(next) => void action.run((gw) => updateReadonlyCopy(gw, copy.shareId, next))}
      />
      <ReadonlyCopyFiles
        files={slot?.files ?? []}
        live={settings.live}
        busy={action.busy}
        onExclude={(excluded) => void action.run((gw) => updateReadonlyCopy(gw, copy.shareId, { excluded }))}
      />
      <ShareFailure sentence={action.failure?.sentence} />
    </div>
  );
}

/**
 * The footer's primary action for the copy, at the right: Make link, or
 * Update copy once there is one. Stop sharing stands on the choice itself
 * (`ShareStopSharing`, Frank, 2026-11-16).
 */
export function ReadonlyCopyFooter({
  sessionKey,
  copy,
  draft,
  onMade,
}: {
  sessionKey: string;
  copy: ShareView | null;
  /** How a new copy is taken. */
  draft: ReadonlyCopyDraft;
  onMade: (made: { shareId: string; link: string | null }) => void;
}) {
  const action = useShareAction(sessionKey);
  if (!copy) {
    return (
      <>
        <ShareFailure sentence={action.failure?.sentence} />
        <Button
          type="button"
          size="sm"
          className={`${SHARE_SMALL_BUTTON} ml-auto`}
          disabled={action.busy}
          onClick={async () => {
            const { settings, expiresInDays } = draft;
            const made = await action.run((gw) =>
              createShare(gw, { sessionKey, kind: "readonly", expiresInDays, ...settings }),
            );
            if (made?.share) onMade({ shareId: made.share.shareId, link: made.link });
          }}
        >
          Make link
        </Button>
      </>
    );
  }
  return (
    <>
      <ShareFailure sentence={action.failure?.sentence} />
      <Button
        type="button"
        size="sm"
        variant={copy.readonlyCopy?.waitingFor.length ? "default" : "outline"}
        className={`${SHARE_SMALL_BUTTON} ml-auto gap-1.5`}
        disabled={action.busy}
        onClick={() => void action.run((gw) => updateReadonlyCopy(gw, copy.shareId))}
      >
        <RefreshCw aria-hidden />
        Update copy
      </Button>
    </>
  );
}
