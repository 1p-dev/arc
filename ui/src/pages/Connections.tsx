import { useEffect, useMemo } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Link2, Loader2, RefreshCw } from "lucide-react";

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
 * Agent Sharing (`CONNECTIONS_PAGE_LABEL`; the code keeps the old word
 * "connections"): the page where a person pairs this installation with another.
 *
 * It sits first in Admin > Communications, with the other ways
 * somebody outside reaches an agent here (operator, 2026-09-23; it was under
 * Security before). It is also the page the runtime already names: the refusal
 * an agent gets for touching a code, and all three pairing cards, tell the
 * operator to open it.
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
 * FIVE TABS, EACH A ROUTE (`components/connections/tabs.ts` says why these
 * five; `assist.ts` holds what the side-panel assistant is told on each). The lists are read once, here, and handed down, so moving between tabs
 * costs no round trip and the count on Requests is true whichever tab is open.
 */
/** What the header says on each tab: one line, so the blocks below need not repeat it. */
const TAB_HEADERS: Record<ConnectionsTab, { description: string; prompt: string }> = {
  sharedByYou: {
    description: "Agents of yours that other installations can ask to use, and who you have approved.",
    prompt:
      "Explain sharing an agent from the Agent Sharing page: what publishing does, what somebody holding the link can see, and how I end one person's access or stop sharing altogether.",
  },
  sharedWithYou: {
    description: "Agents other people have shared with this installation, and the links you have asked about.",
    prompt:
      "Someone sent me a link to one of their agents. Explain what happens when I paste it on the Agent Sharing page, why there is a code to send them, and where the agent ends up.",
  },
  requests: {
    description: "People who have asked to use one of your agents and are waiting for you.",
    prompt:
      "Explain the requests on the Agent Sharing page: how I check who is asking, why I have to enter a code they send me, and what turning one down does.",
  },
  publicLinks: {
    description: "A sandboxed agent anyone can talk to, with no pairing and no approval.",
    prompt:
      "Explain public links on the Agent Sharing page: which agents can have one, what the three limits do, and what suspending, a new address and closing each cost.",
  },
  people: {
    description: "Everybody who has talked to your agents from another installation or a public link.",
    prompt:
      "Explain the People & agents tab on the Agent Sharing page: where these contacts come from, what the tick means, and what renaming or verifying one changes.",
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
          icon={Link2}
          title={CONNECTIONS_TAB_LABELS[tab]}
          titleAction={<AssistExplainButton prompt={TAB_HEADERS[tab].prompt} title="Help with agent sharing" />}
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
