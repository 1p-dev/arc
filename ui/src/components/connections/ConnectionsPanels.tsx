import { GrantsSection } from "@/components/connections/GrantsSection";
import { ImportedAgentsSection } from "@/components/connections/ImportedAgentsSection";
import { JoinFromLinkSection } from "@/components/connections/JoinFromLinkSection";
import { IncomingRequestsSection } from "@/components/connections/IncomingRequestsSection";
import { PeopleSection } from "@/components/connections/PeopleSection";
import { PublishSection } from "@/components/connections/PublishSection";
import { RequestAccessSection } from "@/components/connections/RequestAccessSection";
import { ShareRequestsSection } from "@/components/connections/ShareRequestsSection";
import { SharesByYouSection } from "@/components/connections/SharesByYouSection";
import { SharesWithYouSection } from "@/components/connections/SharesWithYouSection";
import type { ConnectionsTab } from "@/components/connections/tabs";
import type { ConnectionsData } from "@/components/connections/useConnections";
import { Tabs, TabsContent } from "@/components/ui/tabs";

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
  onSelectTab,
}: {
  tab: ConnectionsTab;
  data: ConnectionsData;
  onChanged: () => Promise<void>;
  onSelectTab: (next: ConnectionsTab) => void;
}) {
  const lookups = {
    peerById: data.peerById,
    publicationById: data.publicationById,
    peerHostById: data.peerHostById,
    onChanged,
  };
  return (
    <Tabs value={tab} onValueChange={(next) => onSelectTab(next as ConnectionsTab)} className="w-full">
      <TabsContent value="sharedByYou" className="mt-0 space-y-8">
        <SharesByYouSection shares={data.shares} publications={data.publications} onChanged={onChanged} />
      </TabsContent>
      <TabsContent value="requests" className="mt-0 space-y-8">
        <ShareRequestsSection shares={data.shares} requests={data.shareRequests} onChanged={onChanged} />
        <IncomingRequestsSection requests={data.requests} {...lookups} />
      </TabsContent>
      <TabsContent value="sharedWithYou" className="mt-0 space-y-8">
        <SharesWithYouSection shares={data.shares} onChanged={onChanged} />
        <JoinFromLinkSection onChanged={onChanged} />
      </TabsContent>
      <TabsContent value="pairing" className="mt-0 space-y-8">
        <PublishSection publications={data.publications} onChanged={onChanged} />
        <GrantsSection direction="export" grants={data.grants} {...lookups} />
        <RequestAccessSection requests={data.requests} {...lookups} />
        <ImportedAgentsSection imported={data.imported} {...lookups} />
        <GrantsSection direction="import" grants={data.grants} imported={data.imported} {...lookups} />
      </TabsContent>
      <TabsContent value="people" className="mt-0 space-y-8">
        <PeopleSection
          peerById={data.peerById}
          publicationById={data.publicationById}
          peerHostById={data.peerHostById}
        />
      </TabsContent>
    </Tabs>
  );
}
