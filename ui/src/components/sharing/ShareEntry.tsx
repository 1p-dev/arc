/**
 * One share in the Share dialog, by role and state, as sections under small
 * headings with a hairline between them and no box around any of them.
 *
 * Owner: Files, Link (the link, its expiry and Rotate), the waiting requests,
 * Members, Settings (waking, presence, and the chat's daily limit when the
 * dialog hands it in), then End. Member: who shared it, Members with Always,
 * Settings, then Leave. Asked (this instance asked and the owner has not
 * answered): "Waiting for <owner host>" and Leave to withdraw (Q3: the ask's
 * answer carries no share name, so nothing else is drawn). End and Leave go to
 * the dialog's footer when the dialog holds this share alone (`endInFooter`).
 */

import type { ReactNode } from "react";
import { endShare, leaveShare, removeShareMember, setShareAlways, updateShare } from "@/gateway/sharesApi";
import { Switch } from "@/components/ui/switch";
import { ConfirmAction } from "./ConfirmAction";
import { PeerText } from "./PeerText";
import { ShareDocumentsList } from "./ShareDocumentsList";
import { ShareExpiryField } from "./ShareExpiryField";
import { expiryChoiceFor } from "./share-expiry";
import { ShareLinkBlock } from "./ShareLinkBlock";
import { ShareRequestsList } from "./ShareRequestsList";
import { ShareRosterList } from "./ShareRosterList";
import { ShareFailure, ShareSection, ShareSettingRow } from "./ShareSection";
import { ShareAnyoneWakes } from "./ShareWakeSettings";
import type { ShareChatWakeState } from "./share-sends-types";
import type { ShareView } from "./share-types";
import { useRefreshShares } from "./useChatShares";
import { useShareAction } from "./useShareAction";

/** End (the owner), Leave (a member) or Leave to withdraw (an ask), each asking first. */
export function ShareEndAction({ sessionKey, share }: { sessionKey: string; share: ShareView }) {
  const action = useShareAction(sessionKey);
  const { busy, run } = action;
  const leave = () => void run((gw) => leaveShare(gw, share.shareId));
  let button: ReactNode;
  if (share.state === "asked") {
    button = (
      <ConfirmAction
        label="Leave"
        title="Withdraw the request?"
        description="The owner is told you no longer want to join."
        confirmLabel="Withdraw"
        tone="danger"
        disabled={busy}
        onConfirm={leave}
      />
    );
  } else if (share.role === "owner") {
    button = (
      <ConfirmAction
        label="End share"
        title={<>End <PeerText value={share.name || "this share"} />?</>}
        description="Every member is told the share has ended. Their copies stay theirs; nothing more is sent either way."
        confirmLabel="End share"
        tone="danger"
        disabled={busy}
        onConfirm={() => void run((gw) => endShare(gw, share.shareId))}
      />
    );
  } else {
    button = (
      <ConfirmAction
        label="Leave"
        title={<>Leave <PeerText value={share.name || "this share"} />?</>}
        description="The owner and the members are told you left. Your copies stay here."
        confirmLabel="Leave"
        tone="danger"
        disabled={busy}
        onConfirm={leave}
      />
    );
  }
  return (
    <div data-share-end={share.shareId} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {button}
      <ShareFailure sentence={action.failure?.sentence} />
    </div>
  );
}

export function ShareEntry({
  sessionKey,
  share,
  wake,
  madeLink,
  chatSettings,
  endInFooter = false,
}: {
  sessionKey: string;
  share: ShareView;
  wake: ShareChatWakeState;
  /** The link `shares.create` answered, shown at once for a share just made. */
  madeLink?: string | null;
  /** The chat's own settings (the daily limit), drawn last under Settings. */
  chatSettings?: ReactNode;
  /** The dialog's footer draws End or Leave for this share. */
  endInFooter?: boolean;
}) {
  const action = useShareAction(sessionKey);
  const refresh = useRefreshShares(sessionKey);
  const { busy, run } = action;
  const owner = share.role === "owner";

  if (share.state === "asked") {
    return (
      <article data-share-entry={share.shareId} data-share-role="asked" className="min-w-0 space-y-3 py-4">
        <p className="min-w-0 text-sm text-foreground">
          Waiting for <PeerText value={share.ownerHost} className="font-medium" />
        </p>
        {endInFooter ? null : <ShareEndAction sessionKey={sessionKey} share={share} />}
      </article>
    );
  }

  return (
    <article data-share-entry={share.shareId} data-share-role={share.role} className="min-w-0 py-4">
      <header className="min-w-0 pb-3">
        <h3 className="min-w-0 text-sm font-semibold text-foreground">
          <PeerText value={share.name || "Untitled share"} />
        </h3>
        {owner ? null : (
          <p className="min-w-0 truncate text-xs text-muted-foreground">
            Shared by <PeerText value={share.ownerInstallation ?? share.ownerHost} clip={false} />
          </p>
        )}
      </header>

      <div className="min-w-0 divide-y divide-border">
        {owner ? (
          <>
            <ShareSection title="Files">
              <ShareDocumentsList
                sessionKey={sessionKey}
                share={share}
                staged={[]}
                busy={busy}
                onAddTab={(tabId) => void run((gw) => updateShare(gw, share.shareId, { addTabs: [{ tabId }] }))}
                onToggleDocument={(filename, state) =>
                  void run((gw) => updateShare(gw, share.shareId, { documents: [{ filename, state }] }))
                }
              />
            </ShareSection>
            <ShareSection title="Link">
              <ShareLinkBlock
                share={share}
                madeLink={madeLink}
                onChanged={refresh}
                expiry={
                  <ShareExpiryField
                    value={expiryChoiceFor(share.expiresAt, Date.now())}
                    disabled={busy}
                    onChange={(days) => void run((gw) => updateShare(gw, share.shareId, { expiresInDays: days }))}
                  />
                }
              />
            </ShareSection>
            <ShareRequestsList share={share} onAnswered={refresh} />
          </>
        ) : null}

        <ShareRosterList
          share={share}
          wake={wake}
          busy={busy}
          onAlways={(member, on) =>
            void run((gw) => setShareAlways(gw, { sessionKey, shareId: share.shareId, senderKey: member.senderKey, on }))
          }
          onRemove={(member) => void run((gw) => removeShareMember(gw, share.shareId, member.participantId))}
        />

        <ShareSection title="Settings">
          <ShareAnyoneWakes
            shareId={share.shareId}
            wake={wake}
            busy={busy}
            onAnyone={(on) => void run((gw) => setShareAlways(gw, { sessionKey, shareId: share.shareId, senderKey: "*", on }))}
          />
          <ShareSettingRow
            title="Show when I am working"
            description="Members see when your agent is running a turn on this share."
            control={
              <Switch
                aria-label="Show when I am working"
                checked={share.showPresence}
                disabled={busy}
                onCheckedChange={(on) => void run((gw) => updateShare(gw, share.shareId, { showPresence: on }))}
              />
            }
          />
          {chatSettings}
        </ShareSection>
      </div>

      <ShareFailure sentence={action.failure?.sentence} />

      {endInFooter ? null : (
        <div className="pt-3">
          <ShareEndAction sessionKey={sessionKey} share={share} />
        </div>
      )}
    </article>
  );
}
