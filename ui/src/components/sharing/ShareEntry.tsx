/**
 * One share in the Share dialog, by role and state.
 *
 * Owner: the documents, the expiry, the link, the waiting requests, the
 * members, waking, presence and End. Member: who shared it, the members with
 * Always, presence and Leave. Asked (this instance asked and the owner has not
 * answered): "Waiting for <owner host>" and Leave to withdraw (Q3: the ask's
 * answer carries no share name, so nothing else is drawn).
 */

import {
  endShare,
  leaveShare,
  removeShareMember,
  setShareAlways,
  updateShare,
} from "@/gateway/sharesApi";
import { Switch } from "@/components/ui/switch";
import { ConfirmAction } from "./ConfirmAction";
import { PeerText } from "./PeerText";
import { ShareDocumentsList } from "./ShareDocumentsList";
import { ShareExpiryField } from "./ShareExpiryField";
import { expiryChoiceFor } from "./share-expiry";
import { ShareLinkBlock } from "./ShareLinkBlock";
import { ShareRequestsList } from "./ShareRequestsList";
import { ShareRosterList } from "./ShareRosterList";
import { ShareAnyoneWakes } from "./ShareWakeSettings";
import type { ShareChatWakeState } from "./share-sends-types";
import type { ShareView } from "./share-types";
import { useRefreshShares } from "./useChatShares";
import { useShareAction } from "./useShareAction";

function Failure({ sentence }: { sentence: string | undefined }) {
  return sentence ? (
    <p role="alert" className="text-[11px] text-destructive">
      {sentence}
    </p>
  ) : null;
}

export function ShareEntry({
  sessionKey,
  share,
  wake,
  madeLink,
}: {
  sessionKey: string;
  share: ShareView;
  wake: ShareChatWakeState;
  /** The link `shares.create` answered, shown at once for a share just made. */
  madeLink?: string | null;
}) {
  const action = useShareAction(sessionKey);
  const refresh = useRefreshShares(sessionKey);
  const { busy, run } = action;
  const owner = share.role === "owner";

  if (share.state === "asked") {
    return (
      <article data-share-entry={share.shareId} data-share-role="asked" className="space-y-2 rounded-xl border border-border p-3">
        <p className="text-sm text-foreground">
          Waiting for <PeerText value={share.ownerHost} className="font-medium" />
        </p>
        <ConfirmAction
          label="Leave"
          title="Withdraw the request?"
          description="The owner is told you no longer want to join."
          confirmLabel="Withdraw"
          disabled={busy}
          onConfirm={() => void run((gw) => leaveShare(gw, share.shareId))}
        />
        <Failure sentence={action.failure?.sentence} />
      </article>
    );
  }

  return (
    <article data-share-entry={share.shareId} data-share-role={share.role} className="space-y-3 rounded-xl border border-border p-3">
      <header className="min-w-0">
        <h3 className="min-w-0 text-sm font-medium text-foreground">
          <PeerText value={share.name || "Untitled share"} />
        </h3>
        {owner ? null : (
          <p className="text-[11px] text-muted-foreground">
            Shared by <PeerText value={share.ownerInstallation ?? share.ownerHost} />
          </p>
        )}
      </header>

      {owner ? (
        <>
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
          <ShareExpiryField
            value={expiryChoiceFor(share.expiresAt, Date.now())}
            disabled={busy}
            onChange={(days) => void run((gw) => updateShare(gw, share.shareId, { expiresInDays: days }))}
          />
          <ShareLinkBlock share={share} madeLink={madeLink} onChanged={refresh} />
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

      <ShareAnyoneWakes
        shareId={share.shareId}
        wake={wake}
        busy={busy}
        onAnyone={(on) => void run((gw) => setShareAlways(gw, { sessionKey, shareId: share.shareId, senderKey: "*", on }))}
      />

      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-foreground">Show when I am working</p>
          <p className="text-[11px] text-muted-foreground">Members see when your agent is running a turn on this share.</p>
        </div>
        <Switch
          aria-label="Show when I am working"
          checked={share.showPresence}
          disabled={busy}
          onCheckedChange={(on) => void run((gw) => updateShare(gw, share.shareId, { showPresence: on }))}
        />
      </div>

      <Failure sentence={action.failure?.sentence} />

      <footer className="flex justify-end">
        {owner ? (
          <ConfirmAction
            label="End share"
            title={<>End <PeerText value={share.name || "this share"} />?</>}
            description="Every member is told the share has ended. Their copies stay theirs; nothing more is sent either way."
            confirmLabel="End share"
            disabled={busy}
            onConfirm={() => void run((gw) => endShare(gw, share.shareId))}
          />
        ) : (
          <ConfirmAction
            label="Leave"
            title={<>Leave <PeerText value={share.name || "this share"} />?</>}
            description="The owner and the members are told you left. Your copies stay here."
            confirmLabel="Leave"
            disabled={busy}
            onConfirm={() => void run((gw) => leaveShare(gw, share.shareId))}
          />
        )}
      </footer>
    </article>
  );
}
