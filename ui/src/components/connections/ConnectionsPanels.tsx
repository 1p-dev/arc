import { GrantsSection } from "@/components/connections/GrantsSection";
import { ImportedAgentsSection } from "@/components/connections/ImportedAgentsSection";
import { JoinChatSection } from "@/components/connections/JoinChatSection";
import { IncomingRequestsSection } from "@/components/connections/IncomingRequestsSection";
import { OpenLinksSection } from "@/components/connections/OpenLinksSection";
import { PeopleSection } from "@/components/connections/PeopleSection";
import { PublishSection } from "@/components/connections/PublishSection";
import { RequestAccessSection } from "@/components/connections/RequestAccessSection";
import type { ConnectionsTab } from "@/components/connections/tabs";
import type { ConnectionsData } from "@/components/connections/useConnections";
import { Tabs, TabsContent } from "@/components/ui/tabs";

/**
 * What is on each tab of the Connections page.
 *
 * One place to read "which blocks live where", apart from the page, which owns
 * the address, the header and the notice that somebody is waiting. The blocks
 * take rows and lookups from the one read the page made, so a tab change costs
 * no round trip.
 *
 * Approvals are drawn once per direction: what this installation has let out
 * sits with what it shares, and what it has been given sits with what arrived.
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
        <PublishSection publications={data.publications} onChanged={onChanged} />
        <GrantsSection direction="export" grants={data.grants} {...lookups} />
      </TabsContent>
      <TabsContent value="requests" className="mt-0 space-y-8">
        <IncomingRequestsSection requests={data.requests} {...lookups} />
      </TabsContent>
      <TabsContent value="sharedWithYou" className="mt-0 space-y-8">
        <RequestAccessSection requests={data.requests} {...lookups} />
        <ImportedAgentsSection imported={data.imported} {...lookups} />
        <GrantsSection direction="import" grants={data.grants} imported={data.imported} {...lookups} />
        <JoinChatSection />
      </TabsContent>
      <TabsContent value="publicLinks" className="mt-0 space-y-8">
        <OpenLinksSection open={data.open} publications={data.publications} onChanged={onChanged} />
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
