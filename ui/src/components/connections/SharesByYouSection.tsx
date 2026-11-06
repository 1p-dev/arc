import { useMemo, useRef } from "react";
import { Share } from "lucide-react";

import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import type { ShareView } from "@/components/sharing/share-types";
import { useGateway } from "@/gateway/hooks";
import { updateShare } from "@/gateway/sharesApi";
import { ownPublicationAgent, publicationName, type A2aPublicationRow } from "@/lib/a2a-connections";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { useAgentList } from "@/monitors/hooks";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";

import { OpenLinkCard } from "./OpenLinkCard";
import { OwnedShareRow } from "./OwnedShareRow";
import { PublicLinkMaker } from "./PublicLinkMaker";
import { ShareLink } from "./ShareLink";
import { useShareLinkActions } from "./useShareLinkActions";

/**
 * Shared by you: every share this installation owns, newest first (the order
 * `shares.list` answers), whatever its kind (private-repo/1p/plans/shared-documents/ D29).
 *
 * A public link (kind `agent`) is drawn by `OpenLinkCard` with its limits and
 * counters, changed through `shares.update { agent }`; a files share or a chat
 * invite by `OwnedShareRow`. Every kind has Copy link, Rotate and End through
 * the one hook, and the link a create or a rotate hands back is shown once in
 * the notice below the list as well. A public link left half opened is no
 * link at all, so it is not listed and its agent is offered again by
 * `PublicLinkMaker`, which finishes it.
 */
export function SharesByYouSection({
  shares,
  publications,
  onChanged,
}: {
  shares: ShareView[];
  publications: A2aPublicationRow[];
  onChanged: () => Promise<void>;
}) {
  const gateway = useGateway();
  const roster = useAgentList();
  const heading = useRef<HTMLHeadingElement>(null);
  const actions = useShareLinkActions(onChanged);
  const now = Date.now();

  const owned = useMemo(
    () => shares.filter((share) => share.role === "owner" && (share.kind !== "agent" || share.agent)),
    [shares],
  );
  const linked = useMemo(
    () => new Set(owned.flatMap((share) => (share.agent ? [share.agent.publicationId] : []))),
    [owned],
  );

  const publicationOf = (publicationId: string) => publications.find((row) => row.publicationId === publicationId);
  const nameOf = (share: ShareView) =>
    share.agent ? publicationName(publicationOf(share.agent.publicationId), roster) : share.name;

  /** The agent's own face, the one every other surface draws for it. */
  const faceOf = (publicationId: string) => {
    const row = publicationOf(publicationId);
    const agent = ownPublicationAgent(row, roster) ?? { id: row?.hostAgentId ?? publicationId };
    return (
      <img
        src={getAgentAvatarUrl(agent)}
        onError={handleAvatarError(agent)}
        alt=""
        aria-hidden="true"
        className="h-8 w-8 shrink-0 rounded-full object-cover"
      />
    );
  };

  const end = async (share: ShareView) => {
    if (await actions.end(share, nameOf(share))) {
      // The row is gone, and the control that had focus went with it.
      heading.current?.focus();
    }
  };

  return (
    <ConnectionsSection title="Shared by you" headingHidden headingRef={heading}>
      <PublicLinkMaker
        publications={publications}
        linkedPublicationIds={linked}
        faceOf={faceOf}
        onOpened={({ shareId, link, name }) =>
          actions.setFresh({ shareId, link, title: `The address for ${name}.` })
        }
        onChanged={onChanged}
      />

      {/* Here before it has anything to say, so a link is announced when it
          arrives rather than mounting silently with its region. */}
      <div role="status">
        {actions.fresh ? (
          <Notice tone="info" accent>
            <NoticeTitle>{actions.fresh.title}</NoticeTitle>
            <ShareLink url={actions.fresh.link} label="Link" className="mt-1.5" />
            <NoticeText className="mt-1.5">
              Copy link on its row shows it again whenever you need it. A public link's address is itself the agent
              card URL: give it to an A2A client as the card URL, not as a base to add a well-known path to.
            </NoticeText>
          </Notice>
        ) : null}
      </div>

      {owned.length === 0 ? (
        <ConnectionsEmpty icon={Share} title="You are not sharing anything yet">
          Share files from a chat with its Share button, invite another installation into a chat you host, or open a sandboxed
          agent to anyone above.
        </ConnectionsEmpty>
      ) : (
        <ul className="space-y-2" aria-label="Your shares">
          {owned.map((share) =>
            share.agent ? (
              <OpenLinkCard
                key={share.shareId}
                row={share.agent}
                name={nameOf(share)}
                face={faceOf(share.agent.publicationId)}
                busy={actions.busyId === share.shareId}
                onSuspend={() =>
                  void actions.run(share.shareId, async () => {
                    await updateShare(gateway, share.shareId, { agent: { suspended: true } });
                    return "Suspended. The conversations it was carrying are kept.";
                  })
                }
                onResume={() =>
                  void actions.run(share.shareId, async () => {
                    await updateShare(gateway, share.shareId, { agent: { suspended: false } });
                    return "Open again.";
                  })
                }
                onRotate={() => void actions.rotate(share, nameOf(share))}
                onClose={() => void end(share)}
                onCopyLink={() => void actions.copyLink(share, nameOf(share))}
                onUpdateLimits={async (next) => {
                  await actions.run(share.shareId, async () => {
                    await updateShare(gateway, share.shareId, { agent: { ...next } });
                    return "Limits saved.";
                  });
                }}
              />
            ) : (
              <OwnedShareRow
                key={share.shareId}
                share={share}
                now={now}
                busy={actions.busyId === share.shareId}
                onCopyLink={() => void actions.copyLink(share, nameOf(share))}
                onRotate={() => void actions.rotate(share, nameOf(share))}
                onEnd={() => void end(share)}
              />
            ),
          )}
        </ul>
      )}
      {actions.dialog}
    </ConnectionsSection>
  );
}
