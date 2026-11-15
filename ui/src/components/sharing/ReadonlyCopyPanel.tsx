/**
 * "Share a read-only copy": a page anyone with the link can read, made from
 * this chat as it is now (a snapshot, never live). Before there is one, what
 * the copy shows and how long its link works, and Make link; once there is
 * one, its link with Copy and New link, when it was taken and how often it
 * was read, and its settings, each of which takes a new copy. Update copy and
 * End stand in the dialog's footer (`ReadonlyCopyFooter`).
 *
 * Making, updating and ending a copy are a person's own calls from this page
 * (`shares.create`, `shares.update`, `shares.end`); an agent only suggests one
 * on a card.
 */

import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { createShare, endShare, updateReadonlyCopy, type ReadonlyCopySettings } from "@/gateway/sharesApi";
import { ConfirmAction } from "./ConfirmAction";
import { PeerText } from "./PeerText";
import { ShareExpiryField } from "./ShareExpiryField";
import { ShareLinkBlock } from "./ShareLinkBlock";
import { SHARE_SMALL_BUTTON, ShareFailure, ShareSection, ShareSettingRow } from "./ShareSection";
import { readonlyCopyFacts, type ReadonlyCopyDraft } from "./readonly-copy-words";
import type { ShareView } from "./share-types";
import { useRefreshShares } from "./useChatShares";
import { useShareAction } from "./useShareAction";

/** What the copy shows: the two switches, for a new copy or an existing one. */
function CopySettings({
  settings,
  busy,
  onChange,
  existing,
}: {
  settings: ReadonlyCopySettings;
  busy: boolean;
  onChange: (next: Partial<ReadonlyCopySettings>) => void;
  existing: boolean;
}) {
  return (
    <ShareSection title="What readers see">
      <ShareSettingRow
        title="Include tool details"
        description="Show each tool step's input and output, not only its name."
        control={
          <Switch
            aria-label="Include tool details"
            checked={settings.includeToolDetails}
            disabled={busy}
            onCheckedChange={(on) => onChange({ includeToolDetails: on })}
          />
        }
      />
      <ShareSettingRow
        title="Show me as Operator"
        description="Readers see Operator instead of your name."
        control={
          <Switch
            aria-label="Show me as Operator"
            checked={settings.operatorLabel === "operator"}
            disabled={busy}
            onCheckedChange={(on) => onChange({ operatorLabel: on ? "operator" : "name" })}
          />
        }
      />
      <p data-share-copy-note className="text-xs leading-4 text-muted-foreground">
        Stored secrets are always hidden. Images and attached files are copied as they are.
        {existing ? " Changing a setting takes a new copy." : ""}
      </p>
    </ShareSection>
  );
}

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
        <CopySettings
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

  const settings: ReadonlyCopySettings = {
    includeToolDetails: copy.readonlyCopy?.includeToolDetails ?? false,
    operatorLabel: copy.readonlyCopy?.operatorLabel ?? "name",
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
      <CopySettings
        settings={settings}
        busy={action.busy}
        existing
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
        variant="outline"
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
