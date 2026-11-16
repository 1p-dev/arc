import { useId, useMemo } from "react";

import { SectionCount, SectionHeader } from "@/components/SectionHeader";
import { ConnectionsList, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { refocusSection } from "@/components/connections/refocus-section";
import type { ShareView } from "@/components/sharing/share-types";
import { useGateway } from "@/gateway/hooks";
import { updateReadonlyCopy, updateShare } from "@/gateway/sharesApi";
import { ownPublicationAgent, publicationName, type A2aPublicationRow } from "@/lib/a2a-connections";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { useAgentList } from "@/monitors/hooks";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";

import { OpenLinkCard } from "./OpenLinkCard";
import { PublicLinkCandidates } from "./PublicLinkMaker";
import { usePublicLinkCandidates } from "./share-lists";
import { ShareLink } from "./ShareLink";
import { ShareRow } from "./ShareRow";
import { isOwnedShareLive } from "./share-row-words";
import { SHARING_ROW_FACE_CLASS, SHARING_SECTION_CLASS } from "./sharing-page-classes";
import { useShareLinkActions } from "./useShareLinkActions";

/**
 * Shared by you opens with what is shared right now: one list, one row per live
 * share of this installation whatever its kind (a read-only copy, files other
 * agents work on, a chat invite, a public link), newest first, each drawn by
 * `ShareRow` with Open, Copy link, a more menu and Stop sharing. With nothing
 * shared it says so in one line (Frank, 2026-11-16: "start with a list of things
 * currently shared, that's what they need to see").
 *
 * Below the list, in this order: shares that have ended or run out (so a row does
 * not vanish unexplained), the public links' settings (counters, Suspend, limits
 * and opening another agent: `OpenLinkCard`, `PublicLinkCandidates`), and a short
 * note on what each kind is. Settings and explanations come after the list, never
 * before it.
 *
 * Every kind has Copy link, a new link and Stop sharing through the one hook, and
 * the link a create or a rotate hands back is shown once at the top as well. A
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
  const nowHeading = useId();
  const earlierHeading = useId();
  const linksHeading = useId();
  const actions = useShareLinkActions(onChanged);
  const now = Date.now();

  const owned = useMemo(
    () => shares.filter((share) => share.role === "owner" && (share.kind !== "agent" || share.agent)),
    [shares],
  );
  // Newest first across every kind: the runtime answers files and copies as two runs.
  const sharedNow = useMemo(
    () =>
      owned.filter(isOwnedShareLive).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)),
    [owned],
  );
  const earlier = useMemo(() => owned.filter((share) => !isOwnedShareLive(share)), [owned]);
  const links = owned.filter((share) => share.kind === "agent" && isOwnedShareLive(share));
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

  const stop = async (share: ShareView) => {
    // The row is gone, and the control that had focus went with it.
    if (await actions.end(share, nameOf(share))) refocusSection(nowHeading);
  };

  const row = (share: ShareView) => (
    <ShareRow
      key={share.shareId}
      share={{ ...share, name: nameOf(share) }}
      now={now}
      busy={actions.busyId === share.shareId}
      face={share.agent ? faceOf(share.agent.publicationId) : undefined}
      handlers={{
        onOpenCopy: share.kind === "readonly" ? () => void actions.openCopy(share, nameOf(share)) : undefined,
        onCopyLink: () => void actions.copyLink(share, nameOf(share)),
        onRotate: () => void actions.rotate(share, nameOf(share)),
        onUpdate:
          share.kind === "readonly"
            ? () =>
                void actions.run(share.shareId, async () => {
                  await updateReadonlyCopy(gateway, share.shareId);
                  return "Copy updated: it shows the chat as it is now.";
                })
            : undefined,
        onFollow:
          share.kind === "readonly"
            ? (live) =>
                void actions.run(share.shareId, async () => {
                  await updateReadonlyCopy(gateway, share.shareId, { live });
                  return live ? "Live: it follows the chat from now on." : "Frozen as a copy, as the chat is now.";
                })
            : undefined,
        onStop: () => void stop(share),
      }}
    />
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

      <ConnectionsSection
        headingId={nowHeading}
        title="Shared now"
        count={<SectionCount value={sharedNow.length} label={sharedNow.length === 1 ? "share" : "shares"} />}
        data-sharing-block="shared-now"
      >
        {sharedNow.length > 0 ? (
          <ConnectionsList label="Shared now">{sharedNow.map(row)}</ConnectionsList>
        ) : (
          <p className="text-sm text-muted-foreground" data-shared-now-empty>
            Nothing is shared right now.
          </p>
        )}
      </ConnectionsSection>

      {earlier.length > 0 ? (
        <ConnectionsSection
          headingId={earlierHeading}
          title="No longer shared"
          count={<SectionCount value={earlier.length} label={earlier.length === 1 ? "share" : "shares"} />}
          description="Ended or run out. Their links no longer work."
        >
          <ConnectionsList label="Shares that have ended">{earlier.map(row)}</ConnectionsList>
        </ConnectionsSection>
      ) : null}

      {links.length > 0 || candidates.length > 0 ? (
        <ConnectionsSection
          headingId={linksHeading}
          title="Public links"
          count={links.length > 0 ? <SectionCount value={links.length} label={links.length === 1 ? "link" : "links"} /> : undefined}
          description="Anyone with the address can talk to a sandboxed agent, with no pairing and no approval of each visitor: a website chat or a support bot. Only sandboxed agents you publish on Pairing are offered. Copy link and Stop sharing are on the list above."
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

      <section aria-label="What each kind of share is" className={SHARING_SECTION_CLASS} data-sharing-block="about">
        <SectionHeader title="What each kind is" testId="sharing-about-header" />
        <dl className="space-y-3 text-sm text-muted-foreground">
          <div>
            <dt className="font-medium text-foreground">Read-only copy</dt>
            <dd>
              A copy of one of your chats that people can read: a snapshot, or Live as the chat goes on. They can't reply
              and see nothing else of yours. Stored secrets are always hidden. Made with Share in the chat.
            </dd>
          </div>
          <div>
            <dt className="font-medium text-foreground">Files</dt>
            <dd>
              Files from one of your chats that other agents work on with yours, in that chat. The chat stays yours: you
              approve each installation that asks to join, on Requests.
            </dd>
          </div>
          <div>
            <dt className="font-medium text-foreground">Chat invite</dt>
            <dd>
              A link that lets an installation already paired with your agent join a chat you host, so its agent can talk
              with yours there. It gives nobody access by itself.
            </dd>
          </div>
          <div>
            <dt className="font-medium text-foreground">Public link</dt>
            <dd>Anyone with the address can talk to one of your sandboxed agents. Open one from Public links above.</dd>
          </div>
        </dl>
      </section>
      {/* Here before it has anything to say, so a new link is announced when
          it arrives rather than mounting silently with its region. */}
      <div role="status" className="sr-only">
        {actions.fresh ? actions.fresh.title : ""}
      </div>
      {actions.dialog}
    </>
  );
}
