import { useEffect, useMemo } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Loader2, RefreshCw, Share } from "lucide-react";

import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { ConnectionsLoading } from "@/components/connections/ConnectionsSection";
import { CONNECTIONS_ASSIST_DEFS, connectionsAssistDefinitionId } from "@/components/connections/assist";
import { ConnectionsPanels } from "@/components/connections/ConnectionsPanels";
import {
  CONNECTIONS_BASE_PATH,
  CONNECTIONS_DEFAULT_TAB,
  CONNECTIONS_PAGE_LABEL,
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
import { useTabRoute } from "@/lib/tab-routes";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { useAssistDefinitions } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText, noticeClassName } from "@/components/ui/notice";
import { cn } from "@/lib/utils";

/**
 * Sharing (`CONNECTIONS_PAGE_LABEL`; the code keeps the old word
 * "connections"): every way this installation shares with others, at
 * `/admin/agent-sharing` (private-repo/1p/plans/shared-documents/; it was "Agent Sharing").
 *
 * It sits first in Admin > Communications, with the other ways somebody outside
 * reaches an agent here. It is also the page the runtime names: the refusal an
 * agent gets for touching a pairing code, the pairing cards and the share
 * notices tell the operator to open it.
 *
 * The page owns the calls a model may never make: entering a pairing code, and
 * answering a join request (D6). Making or widening a share from here is this
 * person's own act on their own connection, which is what the share gate asks
 * for (finding 6).
 *
 * Instance-wide, so it takes no notice of the project scope: a pairing is
 * between two installations, and a share outlives any project its chat is
 * later organised into.
 *
 * FIVE TABS, EACH A ROUTE (`components/connections/tabs.ts` says why these
 * five; `assist.ts` holds what the side-panel assistant is told on each). The
 * lists are read once, here, and handed down, so moving between tabs costs no
 * round trip and the count on Requests is true whichever tab is open.
 */
/** What the header says on each tab: one line, so the blocks below need not repeat it. */
const TAB_HEADERS: Record<ConnectionsTab, { description: string; prompt: string }> = {
  sharedByYou: {
    description: "Everything you share: files, public links and chat invites, with their links.",
    prompt:
      "Explain what I am sharing on the Sharing page: the kinds of share, who can use each, and how I copy a link, give it a new one or end a share.",
  },
  requests: {
    description: "People asking to join your shares, and pairing requests waiting for your code.",
    prompt:
      "Explain the requests on the Sharing page: how I check who is asking to join, why a pairing needs a code, and what refusing does.",
  },
  sharedWithYou: {
    description: "Shares you joined or asked to join, and joining from a link someone sent you.",
    prompt:
      "Someone sent me a sharing link. Explain what happens when I paste it on the Sharing page, who approves it, and where the shared files end up.",
  },
  pairing: {
    description: "Agents paired between installations for good: publishing, codes, and who has access.",
    prompt:
      "Explain pairing on the Sharing page: what publishing an agent does, why there is a code to send, and how I end one installation's access.",
  },
  people: {
    description: "Everybody who has talked to your agents from another installation or a public link.",
    prompt:
      "Explain the People & agents tab on the Sharing page: where these contacts come from, what the tick means, and what renaming or verifying one changes.",
  },
};

export default function Connections() {
  const { data, loading, loaded, error, reload } = useConnections();
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();

  // Each tab is a route: /admin/agent-sharing/<slug>, with Shared by you at the
  // bare path.
  const { tab, routeFor } = useTabRoute<ConnectionsTab>({
    basePath: CONNECTIONS_BASE_PATH,
    tabs: CONNECTIONS_TABS,
    defaultTab: CONNECTIONS_DEFAULT_TAB,
    slugs: CONNECTIONS_TAB_SLUGS,
  });
  // One definition per tab: the assistant answers about the tab that is open.
  useAssistDefinitions(CONNECTIONS_ASSIST_DEFS, connectionsAssistDefinitionId(tab), "tab");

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

  // Both kinds of waiting: a pairing code to enter and a join request to answer.
  const incomingCount = useMemo(
    () =>
      data.requests.filter(isIncomingRequest).length +
      data.shareRequests.filter((request) => request.state === "pending").length,
    [data.requests, data.shareRequests],
  );

  if (highlightTab !== null && highlightTab !== tab) {
    return <Navigate to={`${routeFor(highlightTab)}${location.search}`} replace />;
  }

  // A highlight belongs to the link that brought the person here. Carrying it
  // to the next tab would send them straight back to this one.
  const selectTab = (next: ConnectionsTab) => navigate(routeFor(next));
  const changed = () => reload({ quiet: true });

  // No actions in the strip: it reserves their width before it counts tabs, and
  // on this page that folded Requests away behind "more".
  //
  // A named navigation landmark. Each tab is a place with an address, so the
  // strip is navigation with the open one marked current, which is what the
  // shared strip's buttons already say; the landmark gives a screen reader a
  // way to reach it and a name to reach it by.
  const stickyHeader = (
    <ResponsiveTabHeader role="navigation" aria-label={`${CONNECTIONS_PAGE_LABEL} sections`}>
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
          icon={Share}
          title={CONNECTIONS_TAB_LABELS[tab]}
          titleAction={<AssistExplainButton prompt={TAB_HEADERS[tab].prompt} title="Help with sharing" />}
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
      <div className="w-full" data-assist-surface={`Admin › ${CONNECTIONS_PAGE_LABEL} › ${CONNECTIONS_TAB_LABELS[tab]}`}>
        {error ? (
          <Notice role="alert" tone="danger" accent className="mb-6">
            <NoticeText>{error}</NoticeText>
          </Notice>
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
              className={cn(
                noticeClassName({ tone: "warning", accent: true }, false),
                "mb-6 flex flex-wrap items-center justify-between gap-2 px-[14px] py-3",
              )}
              data-connections-waiting={incomingCount}
            >
              <p>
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

        {/* Nothing is drawn from lists that have not been read: an empty state
            shown meanwhile would be an answer to a question not yet asked. After
            a failed first read the error above stands alone, with Refresh. */}
        {loaded ? (
          <ConnectionsPanels tab={tab} data={data} onChanged={changed} onSelectTab={selectTab} />
        ) : loading ? (
          <ConnectionsLoading />
        ) : null}
      </div>
    </PageShell>
  );
}
