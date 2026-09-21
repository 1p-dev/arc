import { useEffect, useMemo } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Link2, Loader2, RefreshCw } from "lucide-react";

import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { GrantsSection } from "@/components/connections/GrantsSection";
import { ImportedAgentsSection } from "@/components/connections/ImportedAgentsSection";
import { IncomingRequestsSection } from "@/components/connections/IncomingRequestsSection";
import { OpenLinksSection } from "@/components/connections/OpenLinksSection";
import { PublishSection } from "@/components/connections/PublishSection";
import { RequestAccessSection } from "@/components/connections/RequestAccessSection";
import {
  CONNECTIONS_BASE_PATH,
  CONNECTIONS_DEFAULT_TAB,
  CONNECTIONS_TAB_LABELS,
  CONNECTIONS_TAB_SLUGS,
  CONNECTIONS_TABS,
  isIncomingRequest,
  tabForHighlight,
  type ConnectionsTab,
} from "@/components/connections/tabs";
import { useConnections } from "@/components/connections/useConnections";
import { Button } from "@/components/ui/button";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { useTabRoute } from "@/lib/tab-routes";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * Connections: the page where a person pairs this installation with another.
 *
 * It sits in Admin > Security, beside Devices, because that is the page an
 * operator already knows for "who may reach this installation, and how do I
 * stop them". It is also the page the runtime already names: the refusal an
 * agent gets for touching a code, and all three pairing cards, tell the
 * operator to open Connections.
 *
 * The page owns the two calls a model may never make. Reading a code and
 * entering one are the whole point of pairing: they prove a person on each side
 * agreed, so they happen here, in an authenticated browser, and no tool has an
 * action for either (`runtime/src/a2a/contract.ts`).
 *
 * Instance-wide, so it takes no notice of the project scope: a pairing is
 * between two installations and outlives any project a shared agent is later
 * organised into.
 *
 * FOUR TABS, EACH A ROUTE (`components/connections/tabs.ts` says why these
 * four). The lists are read once, here, and handed down, so moving between tabs
 * costs no round trip and the count on Requests is true whichever tab is open.
 */
const CONNECTIONS_ASSIST_DEF = defineAssist({
  id: "connections",
  title: "Connections",
  coverage: {
    level: "info",
    notes:
      "Reading a pairing code and approving a request are refused to every agent and tool; only a " +
      "person on this page can do them. Publishing, listing and revoking can also be done from the " +
      "a2a_connections tool.",
  },
  summary:
    "The Connections page: agents this installation shares with other installations, agents other " +
    "people have shared with it, the requests waiting for someone to approve, the public links a " +
    "sandboxed agent can be opened at, and the controls that end any of them.",
  context:
    "Pairing takes two people. One publishes an agent and sends the link; the other pastes it and " +
    "reads out a short code; the first enters that code here. You cannot read or enter a code on " +
    "the operator's behalf, whatever they ask -- say so and point at this page. You can explain " +
    "what publishing does (it grants nothing on its own), the difference between ending access and " +
    "removing a row, and that a shared agent runs on the instance that shared it, so its model, " +
    "tools, files and memory are set there. A public link is the other kind of sharing and needs " +
    "no pairing: only a sandboxed agent can have one, anyone with the address can talk to it, the " +
    "address is shown once and an operator who loses it rotates. The three limits -- turns a day, " +
    "turns in one conversation, days a visitor's chat is kept -- are the operator's choice and are " +
    "off unless they set them, so with no retention window a visitor's chat is kept until somebody " +
    "deletes it.",
  panel: {
    autoOpen: true,
    title: "Connections",
    placeholder: "Ask about sharing agents…",
  },
});

/** What the header says on each tab: one line, so the blocks below need not repeat it. */
const TAB_HEADERS: Record<ConnectionsTab, { description: string; prompt: string }> = {
  sharedByYou: {
    description: "Agents of yours that other installations can ask to use, and who you have approved.",
    prompt:
      "Explain sharing an agent from the Connections page: what publishing does, what somebody holding the link can see, and how I end one person's access or stop sharing altogether.",
  },
  sharedWithYou: {
    description: "Agents other people have shared with this installation, and the links you have asked about.",
    prompt:
      "Someone sent me a link to one of their agents. Explain what happens when I paste it on the Connections page, why there is a code to read out, and where the agent ends up.",
  },
  requests: {
    description: "People who have asked to use one of your agents and are waiting for you.",
    prompt:
      "Explain the requests on the Connections page: how I check who is asking, why I have to enter a code they read out, and what turning one down does.",
  },
  publicLinks: {
    description: "A sandboxed agent anyone can talk to, with no pairing and no approval.",
    prompt:
      "Explain public links on the Connections page: which agents can have one, what the three limits do, and what suspending, a new address and closing each cost.",
  },
};

export default function Connections() {
  useAssistDefinition(CONNECTIONS_ASSIST_DEF, "page");
  const { data, loading, error, reload } = useConnections();
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();

  // Each tab is a route: /admin/connections/<slug>, with Shared by you at the
  // bare path.
  const { tab, routeFor } = useTabRoute<ConnectionsTab>({
    basePath: CONNECTIONS_BASE_PATH,
    tabs: CONNECTIONS_TABS,
    defaultTab: CONNECTIONS_DEFAULT_TAB,
    slugs: CONNECTIONS_TAB_SLUGS,
  });

  // A pairing card in chat links here with the id it carries and no tab. Land
  // the operator on the tab that holds the row, and then on the row.
  const highlightRequest = params.get("request");
  const highlightGrant = params.get("grant");
  const highlightTab = useMemo(
    () => (loading ? null : tabForHighlight(data, { request: highlightRequest, grant: highlightGrant })),
    [loading, data, highlightRequest, highlightGrant],
  );

  useEffect(() => {
    if (loading || (highlightTab !== null && highlightTab !== tab)) return;
    const [attribute, id] = highlightRequest
      ? ["data-a2a-request", highlightRequest]
      : highlightGrant
        ? ["data-a2a-grant", highlightGrant]
        : [null, null];
    if (!attribute) return;
    // Compared as a value rather than spliced into a selector, so an id never
    // has to be escaped to be looked for.
    const row = Array.from(document.querySelectorAll(`[${attribute}]`)).find(
      (element) => element.getAttribute(attribute) === id,
    );
    row?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [loading, tab, highlightTab, highlightRequest, highlightGrant]);

  const incomingCount = useMemo(() => data.requests.filter(isIncomingRequest).length, [data.requests]);

  if (highlightTab !== null && highlightTab !== tab) {
    return <Navigate to={`${routeFor(highlightTab)}${location.search}`} replace />;
  }

  // A highlight belongs to the link that brought the person here. Carrying it
  // to the next tab would send them straight back to this one.
  const selectTab = (next: ConnectionsTab) => navigate(routeFor(next));
  const changed = () => reload({ quiet: true });

  // No actions in the strip: it reserves their width before it counts tabs, and
  // on this page that folded Requests away behind "more".
  const stickyHeader = (
    <ResponsiveTabHeader>
      {CONNECTIONS_TABS.map((value) => (
        <ResponsiveTab
          key={value}
          active={tab === value}
          onClick={() => selectTab(value)}
          // Only when somebody is waiting: a standing zero would read as a
          // fact about the tab rather than as a call on the person.
          count={value === "requests" && incomingCount > 0 ? incomingCount : undefined}
        >
          {CONNECTIONS_TAB_LABELS[value]}
          {value === "requests" && incomingCount > 0 ? <span className="sr-only"> waiting:</span> : null}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader
      pageHeader={(
        <PageHeader
          icon={Link2}
          title={CONNECTIONS_TAB_LABELS[tab]}
          titleAction={<AssistExplainButton prompt={TAB_HEADERS[tab].prompt} title="Help with connections" />}
          description={TAB_HEADERS[tab].description}
          actions={(
            <Button variant="outline" size="sm" className="h-8 text-xs" disabled={loading} onClick={() => void reload()}>
              {loading ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
              Refresh
            </Button>
          )}
        />
      )}
    >
      <div className="w-full" data-assist-surface={`Admin › Connections › ${CONNECTIONS_TAB_LABELS[tab]}`}>
        {error ? (
          <div
            role="alert"
            className="mb-6 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive"
          >
            {error}
          </div>
        ) : null}

        {/* SOMEBODY IS WAITING, said on every tab but the one that shows them.
            The count on the strip is the quick signal; this is the one that
            cannot be folded away, because the strip moves tabs that do not fit
            into a popover and a request runs out while it sits unseen. The
            region is here before it has anything to say, so a request that
            arrives on the fifteen-second read is announced. Margins rather than
            a spaced stack, so the empty region takes no room. */}
        <div role="status">
          {incomingCount > 0 && tab !== "requests" ? (
            <div
              className="mb-6 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border border-l-4 border-l-amber-400 bg-card p-3 dark:border-l-amber-500"
              data-connections-waiting={incomingCount}
            >
              <p className="text-sm text-foreground">
                {incomingCount === 1
                  ? "1 request is waiting for you."
                  : `${incomingCount} requests are waiting for you.`}
              </p>
              <Button
                variant="outline"
                size="sm"
                className="h-11 shrink-0 text-xs sm:h-8"
                onClick={() => selectTab("requests")}
              >
                Review requests
              </Button>
            </div>
          ) : null}
        </div>

        <Tabs value={tab} onValueChange={(next) => selectTab(next as ConnectionsTab)} className="w-full">
          <TabsContent value="sharedByYou" className="mt-0 space-y-8">
            <PublishSection publications={data.publications} onChanged={changed} />
            <GrantsSection
              direction="export"
              grants={data.grants}
              peerById={data.peerById}
              publicationById={data.publicationById}
              onChanged={changed}
            />
          </TabsContent>
          <TabsContent value="sharedWithYou" className="mt-0 space-y-8">
            <RequestAccessSection
              requests={data.requests}
              peerById={data.peerById}
              publicationById={data.publicationById}
              onChanged={changed}
            />
            <ImportedAgentsSection
              imported={data.imported}
              peerById={data.peerById}
              publicationById={data.publicationById}
              onChanged={changed}
            />
            <GrantsSection
              direction="import"
              grants={data.grants}
              peerById={data.peerById}
              publicationById={data.publicationById}
              onChanged={changed}
            />
          </TabsContent>
          <TabsContent value="requests" className="mt-0 space-y-8">
            <IncomingRequestsSection
              requests={data.requests}
              peerById={data.peerById}
              publicationById={data.publicationById}
              onChanged={changed}
            />
          </TabsContent>
          <TabsContent value="publicLinks" className="mt-0 space-y-8">
            <OpenLinksSection open={data.open} publications={data.publications} onChanged={changed} />
          </TabsContent>
        </Tabs>
      </div>
    </PageShell>
  );
}
