import { useId } from "react";
import { Link } from "react-router-dom";
import { FileText, Inbox, LogOut, MessageSquare } from "lucide-react";

import { SectionCount } from "@/components/SectionHeader";
import {
  ConnectionsEmpty,
  ConnectionsList,
  ConnectionsSection,
  SharingKindIcon,
  SharingStateBadge,
} from "@/components/connections/ConnectionsSection";
import { refocusSection } from "@/components/connections/refocus-section";
import { RowAction } from "@/components/connections/RowAction";
import { useConfirmDialog } from "@/components/connections/useConfirmDialog";
import { PeerText } from "@/components/sharing/PeerText";
import type { ShareView } from "@/components/sharing/share-types";
import { useGateway } from "@/gateway/hooks";
import { leaveShare, shareErrorCode } from "@/gateway/sharesApi";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { shareRefusalSentence } from "@/lib/sharing-vocabulary";
import { toast } from "sonner";

import { shareStateTone, shareStateWords } from "./share-row-words";
import { SHARING_ROW_ACTIONS_CLASS, SHARING_ROW_CLASS } from "./sharing-page-classes";

/**
 * Shared with you: the shares this installation has joined or asked to join
 * (private-repo/1p/plans/shared-documents/ PLAN.md part one).
 *
 * The files another installation shares with this one: its agent works on
 * them with this installation's agent in the chat the share is filed in here.
 * Each says who shared it, "Shared by <installation>", and where it stands in
 * words. A share still being asked about names only the host it waits on and
 * no share name, because the owner has not answered and the ask's answer
 * carries none (Q3). Open goes to the share's chat here; Leave asks first.
 * Joining a chat from an invite records nothing new here (F10).
 */
export function SharesWithYouSection({
  shares,
  onChanged,
}: {
  shares: ShareView[];
  onChanged: () => Promise<void>;
}) {
  const gateway = useGateway();
  const headingId = useId();
  const { confirm, dialog } = useConfirmDialog();
  const joined = shares.filter((share) => share.role === "member" && share.kind === "files");

  const leave = async (share: ShareView) => {
    // An ask not yet answered has no share name to say (Q3): only the host.
    const go = await confirm(
      share.state === "asked"
        ? {
            title: `Stop asking ${share.ownerHost}?`,
            description: "Your ask is withdrawn. You can ask again with the same link while it works.",
            action: "Stop asking",
          }
        : {
            // The share name is the owner's choice: inside PeerText's `<bdi>`, an
            // override in it cannot turn the question round (sharing review item 19).
            title: (
              <>
                Leave <PeerText value={share.name} clip={false} />?
              </>
            ),
            description: "Its owner and the others in it are told, and nothing more crosses to or from this installation.",
            action: "Leave",
          },
    );
    if (!go) return;
    try {
      await leaveShare(gateway, share.shareId);
      toast.success(
        share.state === "asked" ? (
          "Your ask is withdrawn."
        ) : (
          <>
            Left <PeerText value={share.name} clip={false} />.
          </>
        ),
      );
      await onChanged();
      refocusSection(headingId);
    } catch (error) {
      toast.error(shareRefusalSentence(shareErrorCode(error)));
    }
  };

  return (
    <ConnectionsSection
      headingId={headingId}
      title="Shares you joined"
      count={joined.length > 0 ? <SectionCount value={joined.length} label={joined.length === 1 ? "share" : "shares"} /> : undefined}
      description="Files another installation shares with you. Their agent and yours work on them together in the chat the share is filed in here."
    >
      {joined.length === 0 ? (
        <ConnectionsEmpty icon={Inbox} title="Nothing is shared with you yet">
          When somebody sends you a share link, paste it below to ask them to let you in.
        </ConnectionsEmpty>
      ) : (
        <ConnectionsList label="Shares you joined">
          {joined.map((share) => {
            const asked = share.state === "asked";
            const by = share.ownerInstallation || share.ownerDisplayName || share.ownerHost;
            const live = share.state === "active" || asked;
            const chat = share.sessionKey ?? share.askedFromSessionKey;
            return (
              <li
                key={share.shareId}
                className={SHARING_ROW_CLASS}
                data-share-row={share.shareId}
                data-share-state={share.state}
              >
                <div className="flex min-w-0 items-start gap-3">
                  <SharingKindIcon icon={FileText} />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      {asked ? null : (
                        <p className="min-w-0 break-words text-sm font-semibold text-foreground">
                          <PeerText value={share.name} />
                        </p>
                      )}
                      <SharingStateBadge tone={shareStateTone(share)}>{shareStateWords(share)}</SharingStateBadge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {asked ? "Your ask has not been answered yet." : <>Shared by <PeerText value={by} /></>}
                    </p>
                  </div>
                </div>
                <div className={SHARING_ROW_ACTIONS_CLASS}>
                  {chat && !asked ? (
                    <RowAction asChild>
                      <Link to={chatPathForSessionKey(chat)}>
                        <MessageSquare aria-hidden="true" />
                        Open
                      </Link>
                    </RowAction>
                  ) : null}
                  {live ? (
                    <RowAction destructive icon={LogOut} onClick={() => void leave(share)}>
                      Leave
                    </RowAction>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ConnectionsList>
      )}
      {dialog}
    </ConnectionsSection>
  );
}
