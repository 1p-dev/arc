import type { ReactNode } from "react";
import { Inbox } from "lucide-react";

import { GrantsSection } from "@/components/connections/GrantsSection";
import { ImportedAgentsSection } from "@/components/connections/ImportedAgentsSection";
import { JoinFromLinkSection } from "@/components/connections/JoinFromLinkSection";
import { IncomingRequestsSection } from "@/components/connections/IncomingRequestsSection";
import { PeopleSection } from "@/components/connections/PeopleSection";
import { PublishSection } from "@/components/connections/PublishSection";
import { RequestAccessSection } from "@/components/connections/RequestAccessSection";
import { ShareRequestsSection } from "@/components/connections/ShareRequestsSection";
import { sharesWithJoinRequests } from "@/components/connections/share-lists";
import { SharesByYouSection } from "@/components/connections/SharesByYouSection";
import { SharesWithYouSection } from "@/components/connections/SharesWithYouSection";
import { ConnectionsEmpty } from "@/components/connections/ConnectionsSection";
import { SHARING_TAB_CLASS } from "@/components/connections/sharing-page-classes";
import { CONNECTIONS_TAB_LABELS, isIncomingRequest, type ConnectionsTab } from "@/components/connections/tabs";
import type { ConnectionsData } from "@/components/connections/useConnections";
import { cn } from "@/lib/utils";

/**
 * What is on each tab of the Sharing page.
 *
 * One place to read "which blocks live where", apart from the page, which owns
 * the address, the header and the notice that somebody is waiting. The blocks
 * take rows and lookups from the one read the page made, so a tab change costs
 * no round trip.
 *
 * Shares (files, public links, chat invites) are drawn by direction: what this
 * installation shares, and what it was given. Pairing, the standing kind of
 * sharing between two installations, keeps its own tab with both directions of
 * its approvals, because it has its own publish, code and roster.
 *
 * Only the open tab is mounted. A block's own state -- a code on screen, a
 * half-written profile -- belongs to a visit to that tab, and a code in
 * particular should not sit in a hidden part of the document.
 */
export function ConnectionsPanels({
  tab,
  data,
  onChanged,
}: {
  tab: ConnectionsTab;
  data: ConnectionsData;
  onChanged: () => Promise<void>;
}) {
  const lookups = {
    peerById: data.peerById,
    publicationById: data.publicationById,
    peerHostById: data.peerHostById,
    onChanged,
  };
  let panel: ReactNode;
  switch (tab) {
    case "sharedByYou":
      panel = <SharesByYouSection shares={data.shares} publications={data.publications} onChanged={onChanged} />;
      break;
    case "requests":
      panel = <RequestsPanel data={data} onChanged={onChanged} />;
      break;
    case "sharedWithYou":
      panel = (
        <>
          <SharesWithYouSection shares={data.shares} onChanged={onChanged} />
          <JoinFromLinkSection onChanged={onChanged} />
        </>
      );
      break;
    case "pairing":
      panel = (
        <>
          <PublishSection publications={data.publications} onChanged={onChanged} />
          <GrantsSection direction="export" grants={data.grants} {...lookups} />
          <RequestAccessSection requests={data.requests} {...lookups} />
          <ImportedAgentsSection imported={data.imported} {...lookups} />
          <GrantsSection direction="import" grants={data.grants} imported={data.imported} {...lookups} />
        </>
      );
      break;
    case "people":
      panel = (
        <PeopleSection
          peerById={data.peerById}
          publicationById={data.publicationById}
          peerHostById={data.peerHostById}
        />
      );
      break;
  }
  // A region named by its tab, so a screen reader can reach the open tab's
  // content by the name the strip gives it, and the place focus goes when the
  // section a removed row was in went with it (`refocusSection`).
  return (
    <section aria-label={CONNECTIONS_TAB_LABELS[tab]} data-sharing-tab={tab} className={cn(SHARING_TAB_CLASS, "outline-none")}>
      {panel}
    </section>
  );
}

/**
 * Requests: join requests on your shares, then pairing requests, each shown
 * only while somebody is waiting; one empty state saying what the tab is for
 * when nobody is.
 */
function RequestsPanel({ data, onChanged }: { data: ConnectionsData; onChanged: () => Promise<void> }) {
  const lookups = {
    peerById: data.peerById,
    publicationById: data.publicationById,
    peerHostById: data.peerHostById,
    onChanged,
  };
  const joinWaiting = sharesWithJoinRequests(data.shares, data.shareRequests).length > 0;
  const pairingWaiting = data.requests.some(isIncomingRequest);
  if (!joinWaiting && !pairingWaiting) {
    return (
      <ConnectionsEmpty icon={Inbox} size="lg" title="Nothing is waiting for you">
        When somebody asks to join one of your shares, or opens a pairing link you sent them and asks for the agent,
        their request appears here for you to answer.
      </ConnectionsEmpty>
    );
  }
  return (
    <>
      <ShareRequestsSection shares={data.shares} requests={data.shareRequests} onChanged={onChanged} />
      <IncomingRequestsSection requests={data.requests} {...lookups} />
    </>
  );
}
