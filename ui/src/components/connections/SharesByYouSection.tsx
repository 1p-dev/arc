import { useId, useMemo } from "react";
import { Share } from "lucide-react";

import { SectionCount } from "@/components/SectionHeader";
import {
  ConnectionsEmpty,
  ConnectionsList,
  ConnectionsSection,
} from "@/components/connections/ConnectionsSection";
import { refocusSection } from "@/components/connections/refocus-section";
import type { ShareView } from "@/components/sharing/share-types";
import { useGateway } from "@/gateway/hooks";
import { updateReadonlyCopy, updateShare } from "@/gateway/sharesApi";
import { ownPublicationAgent, publicationName, type A2aPublicationRow } from "@/lib/a2a-connections";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { useAgentList } from "@/monitors/hooks";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";

import { OpenLinkCard } from "./OpenLinkCard";
import { OwnedShareRow } from "./OwnedShareRow";
import { ReadonlyCopyRow } from "./ReadonlyCopyRow";
import { PublicLinkCandidates } from "./PublicLinkMaker";
import { usePublicLinkCandidates } from "./share-lists";
import { ShareLink } from "./ShareLink";
import { SHARING_ROW_FACE_CLASS } from "./sharing-page-classes";
import { useShareLinkActions } from "./useShareLinkActions";

/**
 * Shared by you: every share this installation owns (private-repo/1p/plans/shared-documents/
 * D29), in four sections by kind, each newest first (the order `shares.list`
 * answers), so a row looks like the rows beside it:
 *
 * - Files: the files other agents work on with yours in one of your chats
 *   (the chat itself is not shared: its agents talk there), by `OwnedShareRow`.
 * - Read-only copies (kind `readonly`): a snapshot of one of your chats anyone
 *   with the link can read, by `ReadonlyCopyRow`, with Update copy.
 * - Chat invites: a link that lets an installation already paired with your
 *   agent join a chat you host, by `OwnedShareRow`.
 * - Public links (kind `agent`): anyone may talk to a sandboxed agent, by
 *   `OpenLinkCard` with its limits and counters, changed through
 *   `shares.update { agent }`; and under them each sandboxed agent that can
 *   still be opened (`PublicLinkCandidates`).
 *
 * Every kind has Copy link, a new link and End through the one hook, and the
 * link a create or a rotate hands back is shown once at the top as well. A
 * public link left half opened is no link at all, so it is not listed and its
 * agent is offered again, which finishes it.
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
  const filesHeading = useId();
  const copiesHeading = useId();
  const invitesHeading = useId();
  const linksHeading = useId();
  const actions = useShareLinkActions(onChanged);
  const now = Date.now();

  const owned = useMemo(
    () => shares.filter((share) => share.role === "owner" && (share.kind !== "agent" || share.agent)),
    [shares],
  );
  const files = owned.filter((share) => share.kind === "files");
  const copies = owned.filter((share) => share.kind === "readonly");
  const invites = owned.filter((share) => share.kind === "chat");
  const links = owned.filter((share) => share.kind === "agent");
  const linked = useMemo(
    () => new Set(owned.flatMap((share) => (share.agent ? [share.agent.publicationId] : []))),
    [owned],
  );
  const candidates = usePublicLinkCandidates(publications, linked);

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
        className={SHARING_ROW_FACE_CLASS}
      />
    );
  };

  const headingFor = (share: ShareView) =>
    share.kind === "agent"
      ? linksHeading
      : share.kind === "chat"
        ? invitesHeading
        : share.kind === "readonly"
          ? copiesHeading
          : filesHeading;

  const end = async (share: ShareView) => {
    // The row is gone, and the control that had focus went with it.
    if (await actions.end(share, nameOf(share))) refocusSection(headingFor(share));
  };

  const ownedRow = (share: ShareView) => (
    <OwnedShareRow
      key={share.shareId}
      share={share}
      now={now}
      busy={actions.busyId === share.shareId}
      onCopyLink={() => void actions.copyLink(share, nameOf(share))}
      onRotate={() => void actions.rotate(share, nameOf(share))}
      onEnd={() => void end(share)}
    />
  );

  const count = (rows: ShareView[], one: string, many: string) => (
    <SectionCount value={rows.length} label={rows.length === 1 ? one : many} />
  );

  return (
    <>
      {/* The link a create or a rotate just handed back, at the top where it
          is seen; it is announced by the status line at the foot of the tab. */}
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

      {owned.length === 0 && candidates.length === 0 ? (
        <ConnectionsEmpty icon={Share} size="lg" title="You are not sharing anything yet">
          To share a read-only copy of a chat, or to have other agents work with yours in it, use Share in that chat. A
          sandboxed agent you publish on Pairing can also be opened to anyone here.
        </ConnectionsEmpty>
      ) : null}

      {files.length > 0 ? (
        <ConnectionsSection
          headingId={filesHeading}
          title="Files"
          count={count(files, "share", "shares")}
          description="Files from one of your chats that other agents work on with yours, in that chat. The chat stays yours: you approve each installation that asks to join, on Requests."
        >
          <ConnectionsList label="Files you share">{files.map(ownedRow)}</ConnectionsList>
        </ConnectionsSection>
      ) : null}

      {copies.length > 0 ? (
        <ConnectionsSection
          headingId={copiesHeading}
          title="Read-only copies"
          count={count(copies, "copy", "copies")}
          description="A copy of one of your chats that people can read: a snapshot, or Live as the chat goes on. They can't reply and see nothing else of yours. Stored secrets are always hidden."
        >
          <ConnectionsList label="Your read-only copies">
            {copies.map((share) => (
              <ReadonlyCopyRow
                key={share.shareId}
                share={share}
                now={now}
                busy={actions.busyId === share.shareId}
                onCopyLink={() => void actions.copyLink(share, nameOf(share))}
                onRotate={() => void actions.rotate(share, nameOf(share))}
                onUpdate={() =>
                  void actions.run(share.shareId, async () => {
                    await updateReadonlyCopy(gateway, share.shareId);
                    return "Copy updated: it shows the chat as it is now.";
                  })
                }
                onFollow={(live) =>
                  void actions.run(share.shareId, async () => {
                    await updateReadonlyCopy(gateway, share.shareId, { live });
                    return live ? "Live: it follows the chat from now on." : "Frozen as a copy, as the chat is now.";
                  })
                }
                onEnd={() => void end(share)}
              />
            ))}
          </ConnectionsList>
        </ConnectionsSection>
      ) : null}

      {invites.length > 0 ? (
        <ConnectionsSection
          headingId={invitesHeading}
          title="Chat invites"
          count={count(invites, "invite", "invites")}
          description="A link that lets an installation already paired with your agent join a chat you host, so its agent can talk with yours there. It gives nobody access by itself."
        >
          <ConnectionsList label="Your chat invites">{invites.map(ownedRow)}</ConnectionsList>
        </ConnectionsSection>
      ) : null}

      {links.length > 0 || candidates.length > 0 ? (
        <ConnectionsSection
          headingId={linksHeading}
          title="Public links"
          count={links.length > 0 ? count(links, "link", "links") : undefined}
          description="Anyone with the address can talk to a sandboxed agent, with no pairing and no approval of each visitor: a website chat or a support bot. Only sandboxed agents you publish on Pairing are offered."
          data-a2a-open-maker={candidates.length > 0 ? "true" : undefined}
        >
          <ConnectionsList label="Your public links">
            {links.map((share) =>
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
              ) : null,
            )}
            <PublicLinkCandidates
              candidates={candidates}
              faceOf={faceOf}
              onOpened={({ shareId, link, name }) =>
                actions.setFresh({ shareId, link, title: `The address for ${name}.` })
              }
              onChanged={onChanged}
            />
          </ConnectionsList>
        </ConnectionsSection>
      ) : null}
      {/* Here before it has anything to say, so a new link is announced when
          it arrives rather than mounting silently with its region. */}
      <div role="status" className="sr-only">
        {actions.fresh ? actions.fresh.title : ""}
      </div>
      {actions.dialog}
    </>
  );
}
