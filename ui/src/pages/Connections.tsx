import { useEffect, useMemo, type ReactNode } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { AlertCircle, Inbox, RefreshCw, Share } from "lucide-react";

import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { ConnectionsEmpty, ConnectionsLoading } from "@/components/connections/ConnectionsSection";
import { SHARING_ACTION_CLASS } from "@/components/connections/sharing-page-classes";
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
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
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
/** The page's own line, under its title on every tab: the sections below say what each block is for. */
const SHARING_PAGE_DESCRIPTION =
  "What you share with other Player One installations and the public: files other agents work on with yours, " +
  "chat invites, public links and agents paired for good, and who has asked to join.";

/** What the help button beside the title asks, on each tab. */
const TAB_PROMPTS: Record<ConnectionsTab, string> = {
  sharedByYou:
    "Explain what I am sharing on the Sharing page: the list of what is shared now, who can use each kind, and how I copy a link, give it a new one or stop sharing.",
  requests:
    "Explain the requests on the Sharing page: how I check who is asking to join, why a pairing needs a code, and what refusing does.",
  sharedWithYou:
    "Someone sent me a sharing link. Explain what happens when I paste it on the Sharing page, who approves it, and where the shared files end up.",
  pairing:
    "Explain pairing on the Sharing page: what publishing an agent does, why there is a code to send, and how I end one installation's access.",
  people:
    "Explain the People & agents tab on the Sharing page: where these contacts come from, what the tick means, and what renaming or verifying one changes.",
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

  // A skeleton, and only once the first read has taken 300 ms (ui-design).
  const showSkeleton = useDelayedTrue(loading && !loaded, LOADER_DELAY_MS);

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

  let body: ReactNode;
  if (loaded) {
    body = <ConnectionsPanels tab={tab} data={data} onChanged={changed} />;
  } else if (error) {
    // Nothing was read, so nothing below can be drawn: the runtime's words,
    // as given, and a way to ask again.
    body = (
      <div role="alert">
        <ConnectionsEmpty
          icon={AlertCircle}
          size="lg"
          title="Could not read what this installation shares"
          action={(
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={SHARING_ACTION_CLASS}
              disabled={loading}
              onClick={() => void reload()}
            >
              <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} aria-hidden="true" />
              Try again
            </Button>
          )}
        >
          {error}
        </ConnectionsEmpty>
      </div>
    );
  } else {
    body = showSkeleton ? <ConnectionsLoading /> : null;
  }

  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader
      pageHeader={(
        <PageHeader
          icon={Share}
          title={CONNECTIONS_PAGE_LABEL}
          titleAction={<AssistExplainButton prompt={TAB_PROMPTS[tab]} title="Help with sharing" />}
          description={SHARING_PAGE_DESCRIPTION}
          actions={(
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="relative h-8 gap-1.5 px-3 text-xs"
              disabled={loading}
              onClick={() => void reload()}
            >
              {/* A 44px press on a touch screen, as the header's filter has. */}
              <span aria-hidden="true" className="absolute inset-x-0 -inset-y-1.5 hidden [@media(pointer:coarse)]:block" />
              <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} aria-hidden="true" />
              Refresh
            </Button>
          )}
        />
      )}
    >
      <div
        className="w-full outline-none"
        data-assist-surface={`Admin › ${CONNECTIONS_PAGE_LABEL} › ${CONNECTIONS_TAB_LABELS[tab]}`}
      >
        {/* A later read failed: what is on screen is the last one that worked. */}
        {error && loaded ? (
          <Notice role="alert" tone="warning" accent className="mb-8">
            <AlertCircle aria-hidden="true" />
            <NoticeText>Could not refresh, so this is what the page read last. {error}</NoticeText>
          </Notice>
        ) : null}

        {/* SOMEBODY IS WAITING, said on every tab but the one that shows them.
            The count on the strip is the quick signal; this is the one that
            cannot be folded away, because the strip moves tabs that do not fit
            into a popover and a request runs out while it sits unseen. The
            region is here before it has anything to say, so a request that
            arrives on the fifteen-second read is announced. Margins rather
            than a spaced stack, so the empty region takes no room. */}
        <div role="status">
          {incomingCount > 0 && tab !== "requests" ? (
            <Notice tone="warning" accent className="mb-8" data-connections-waiting={incomingCount}>
              <Inbox aria-hidden="true" />
              <NoticeText>
                {incomingCount === 1
                  ? "1 request is waiting for you."
                  : `${incomingCount} requests are waiting for you.`}
              </NoticeText>
              <NoticeEnd>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={SHARING_ACTION_CLASS}
                  onClick={() => selectTab("requests")}
                >
                  Review requests
                </Button>
              </NoticeEnd>
            </Notice>
          ) : null}
        </div>

        {body}
      </div>
    </PageShell>
  );
}
