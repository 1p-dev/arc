/**
 * "Share a read-only copy": a page people can read, made from this chat: a
 * Copy (a snapshot until Update copy) or Live (taken again after each turn).
 * Before there is one, its settings (Copy or Live, who can open it, what
 * readers see, its files) and how long its link works, and Make link; once
 * there is one, its link with Copy and New link, when it was taken and how
 * often it was read, and its settings: who can open it applies at once, and a
 * change to what readers see applies at once to a Live copy; on a Copy, what
 * shows readers less applies at once and what shows them more waits for Update
 * copy (the runtime's `retake-rule.ts`). Update copy and End stand in the
 * dialog's footer (`ReadonlyCopyFooter`).
 *
 * Making, updating and ending a copy are a person's own calls from this page
 * (`shares.create`, `shares.update`, `shares.end`); an agent only suggests one
 * on a card.
 */

import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { createShare, endShare, updateReadonlyCopy, type ReadonlyCopySettings } from "@/gateway/sharesApi";
import { ConfirmAction } from "./ConfirmAction";
import { PeerText } from "./PeerText";
import { ShareExpiryField } from "./ShareExpiryField";
import { ReadonlyCopySettingsSections } from "./ReadonlyCopySettings";
import { ShareLinkBlock } from "./ShareLinkBlock";
import { SHARE_SMALL_BUTTON, ShareFailure, ShareSection } from "./ShareSection";
import { readonlyCopyFacts, type ReadonlyCopyDraft } from "./readonly-copy-words";
import type { ShareView } from "./share-types";
import { useRefreshShares } from "./useChatShares";
import { useShareAction } from "./useShareAction";

export function ReadonlyCopyPanel({
  sessionKey,
  copy,
  madeLink,
  draft,
  onDraft,
}: {
  sessionKey: string;
  copy: ShareView | null;
  /** The link `shares.create` answered, shown at once for a copy just made. */
  madeLink?: string | null;
  draft: ReadonlyCopyDraft;
  onDraft: (draft: ReadonlyCopyDraft) => void;
}) {
  const action = useShareAction(sessionKey);
  const refresh = useRefreshShares(sessionKey);

  if (!copy) {
    return (
      <div data-share-copy-panel="new" className="min-w-0 divide-y divide-border">
        <ReadonlyCopySettingsSections
          sessionKey={sessionKey}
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
    includeToolDetails: slot?.includeToolDetails ?? false,
    operatorLabel: slot?.operatorLabel ?? "name",
    live: slot?.live ?? false,
    access: slot?.access ?? "anyone",
    includeFiles: slot?.includeFiles ?? false,
    files: slot?.files ?? null,
  };
  return (
    <div data-share-copy-panel="live" data-share-copy={copy.shareId} className="min-w-0 divide-y divide-border">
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
        sessionKey={sessionKey}
        settings={settings}
        busy={action.busy}
        existing
        waiting={slot?.waitingFor ?? []}
        onChange={(next) => void action.run((gw) => updateReadonlyCopy(gw, copy.shareId, next))}
      />
      <ShareFailure sentence={action.failure?.sentence} />
    </div>
  );
}

/**
 * The footer's two edges for the copy: End at the left once there is a copy,
 * and the one primary action at the right (Make link, or Update copy).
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
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <ConfirmAction
          label="End"
          title="End the read-only copy?"
          description="The link stops working and the copy is deleted. This cannot be undone."
          confirmLabel="End copy"
          tone="danger"
          disabled={action.busy}
          onConfirm={() => void action.run((gw) => endShare(gw, copy.shareId))}
        />
        <ShareFailure sentence={action.failure?.sentence} />
      </div>
      <Button
        type="button"
        size="sm"
        variant={copy.readonlyCopy?.waitingFor.length ? "default" : "outline"}
        className={`${SHARE_SMALL_BUTTON} gap-1.5`}
        disabled={action.busy}
        onClick={() => void action.run((gw) => updateReadonlyCopy(gw, copy.shareId))}
      >
        <RefreshCw aria-hidden />
        Update copy
      </Button>
    </>
  );
}
