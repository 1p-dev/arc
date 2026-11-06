import { useRef } from "react";
import { Link } from "react-router-dom";
import { Inbox, LogOut, MessageSquare } from "lucide-react";

import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { RowAction } from "@/components/connections/RowAction";
import { useConfirmDialog } from "@/components/connections/useConfirmDialog";
import { PeerText } from "@/components/sharing/PeerText";
import type { ShareView } from "@/components/sharing/share-types";
import { useGateway } from "@/gateway/hooks";
import { leaveShare, shareErrorCode } from "@/gateway/sharesApi";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { shareRefusalSentence } from "@/lib/sharing-vocabulary";
import { toast } from "sonner";

import { shareStateWords } from "./share-row-words";

/**
 * Shared with you: the shares this installation has joined or asked to join
 * (private-repo/1p/plans/shared-documents/ PLAN.md part one).
 *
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
  const heading = useRef<HTMLHeadingElement>(null);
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
      heading.current?.focus();
    } catch (error) {
      toast.error(shareRefusalSentence(shareErrorCode(error)));
    }
  };

  return (
    <ConnectionsSection title="Shares you joined" headingRef={heading}>
      {joined.length === 0 ? (
        <ConnectionsEmpty icon={Inbox} title="Nothing is shared with you yet">
          When somebody sends you a share link, paste it below to ask them to let you in.
        </ConnectionsEmpty>
      ) : (
        <ul className="space-y-2" aria-label="Shares you joined">
          {joined.map((share) => {
            const asked = share.state === "asked";
            const by = share.ownerInstallation || share.ownerDisplayName || share.ownerHost;
            const live = share.state === "active" || asked;
            const chat = share.sessionKey ?? share.askedFromSessionKey;
            return (
              <li
                key={share.shareId}
                className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border bg-card p-3"
                data-share-row={share.shareId}
                data-share-state={share.state}
              >
                <div className="min-w-0">
                  {asked ? null : (
                    <p className="truncate text-sm font-medium text-foreground">
                      <PeerText value={share.name} />
                    </p>
                  )}
                  <p className="text-[11px] text-muted-foreground">
                    {asked ? shareStateWords(share) : `Shared by ${by} · ${shareStateWords(share)}`}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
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
        </ul>
      )}
      {dialog}
    </ConnectionsSection>
  );
}
