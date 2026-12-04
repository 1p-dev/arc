import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, FlaskConical, PlugZap, RefreshCw, ServerOff, Unplug } from "lucide-react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { KEYS_ACTION_BUTTON_CLASS } from "@/components/api-keys/page-classes";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useGateway } from "@/gateway/hooks";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { EndpointRow } from "./endpoints/EndpointRow";
import type { EndpointDescriptor } from "./endpoints/endpoint-quickstart";

/**
 * Admin > AI Providers > LLM Endpoints: the addresses other apps use to call
 * this installation's models directly. The page is one list, so its count is
 * in its title and the list takes no heading of its own (ui-design). Each
 * endpoint is a row (`endpoints/EndpointRow`); the URLs and quickstarts are
 * worked out in `endpoints/endpoint-quickstart`. The keys that open these
 * endpoints are on API keys, under Security.
 */

/** The page's one line. */
const ENDPOINTS_PAGE_DESCRIPTION =
  "The addresses other apps use to call this instance's models directly, in OpenAI or Anthropic format, without your agents, tools or memory.";

type GwClient = ReturnType<typeof useGateway>;

async function gwCall<T = Record<string, unknown>>(gw: GwClient, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await gw.request(method, params);
  if (res.ok) return (res.payload ?? {}) as T;
  const payload = (res.payload ?? {}) as { error?: string; message?: string };
  const msg = payload.message ?? payload.error ?? res.error?.message ?? `${method} failed`;
  throw new Error(msg);
}

const ENDPOINTS_ASSIST_DEF = defineAssist({
  id: "endpoints",
  title: "LLM Endpoints",
  coverage: {
    level: "info",
    notes:
      "The assistant can explain the endpoints, quickstarts and keys. Creating and revoking keys is an operator-only security action on the API keys page; no agent action tool is wired for this page.",
  },
  summary:
    "The LLM Endpoints page (title with the endpoint count in brackets): OpenAI-compatible and Anthropic-compatible HTTP endpoints that give " +
    "external apps direct access to every model connected to this installation. These are raw model streams, not Player One agents or " +
    "their sandboxed sessions. An Early access notice heads the page. Each endpoint is a row: its name with its model count (No models " +
    "in amber when no connected account serves it, Off in red when the runtime's settings turn it off), one line on who it is for, then " +
    "the Base URL (with the environment variable it goes in), the Raw HTTP route and the Model list, each with Copy, and a Quickstart " +
    "that opens in place with Coding agents, SDK and curl snippets, each with Copy. The keys are on API keys, linked above the list.",
  skills: ["ui-endpoints"],
  panel: {
    autoOpen: true,
    title: "LLM Endpoints",
    placeholder: "Ask about endpoints…",
  },
  prompts: [
    {
      id: "configure-endpoint-client",
      label: "Connect an external app",
      mode: "draft",
      prompt: "Help me connect this external app to the Player One LLM endpoint: ",
    },
    {
      id: "explain-endpoint-keys",
      label: "Explain endpoint keys",
      prompt: "Explain how endpoint keys, expiry and revocation work, including what I need to save when creating one.",
    },
  ],
});

function EndpointsSkeleton() {
  return (
    <div className={SECTION_LIST_CLASS} aria-busy="true" aria-label="Loading endpoints">
      {[0, 1, 2].map((row) => (
        <div key={row} className="space-y-3 px-4 py-4 sm:px-5">
          <Skeleton className="h-4 w-56 max-w-full rounded-md" />
          <Skeleton className="h-3 w-80 max-w-full rounded-md" />
          <Skeleton className="h-8 w-full rounded-lg" />
          <Skeleton className="h-8 w-full rounded-lg" />
        </div>
      ))}
    </div>
  );
}

export default function Endpoints({ stickyHeader }: { stickyHeader?: ReactNode } = {}) {
  useAssistDefinition(ENDPOINTS_ASSIST_DEF, "page");
  const gw = useGateway();

  const [endpoints, setEndpoints] = useState<EndpointDescriptor[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const origin = gw.httpBaseUrl || "";

  const refresh = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const eps = await gwCall<{ endpoints: EndpointDescriptor[] }>(gw, "endpoints.list");
      setEndpoints(Array.isArray(eps.endpoints) ? eps.endpoints : []);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [gw]);

  useEffect(() => { void refresh(); }, [refresh]);

  const missingMethod = error !== null && /unknown method/i.test(error);
  const showSkeleton = useDelayedTrue(loading && endpoints === null && error === null, LOADER_DELAY_MS);

  const tryAgain = (
    <Button type="button" variant="outline" size="sm" className={KEYS_ACTION_BUTTON_CLASS} disabled={loading} onClick={() => void refresh()}>
      <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} aria-hidden="true" />
      Try again
    </Button>
  );

  let body: ReactNode;
  if (missingMethod) {
    body = (
      <EmptyState
        size="lg"
        icon={Unplug}
        title="This runtime has no LLM endpoints yet"
        description="The page needs a newer Player One runtime. Update the runtime, then reload this page."
      />
    );
  } else if (endpoints === null && error !== null) {
    body = <EmptyState size="lg" icon={AlertCircle} title="Couldn't load the endpoints" description={error} action={tryAgain} />;
  } else if (endpoints === null) {
    body = showSkeleton ? <EndpointsSkeleton /> : null;
  } else if (endpoints.length === 0) {
    body = (
      <EmptyState
        size="lg"
        icon={ServerOff}
        title="No endpoints"
        description="The runtime reported none, so other apps have no way in. A newer runtime may add them."
      />
    );
  } else {
    body = (
      <div className={SECTION_LIST_CLASS}>
        {endpoints.map((ep) => (
          <EndpointRow key={ep.id} endpoint={ep} origin={origin} />
        ))}
      </div>
    );
  }

  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader={Boolean(stickyHeader)}
      pageHeader={(
        <PageHeader
          icon={PlugZap}
          title={endpoints && endpoints.length > 0 ? `LLM Endpoints (${endpoints.length})` : "LLM Endpoints"}
          titleAction={(
            <AssistExplainButton
              prompt="Explain LLM endpoints: what the OpenAI-compatible and Anthropic-compatible endpoints are for, which to pick, and how to connect an external app or Claude Code to one."
              title="Help with LLM endpoints"
            />
          )}
          description={ENDPOINTS_PAGE_DESCRIPTION}
          actions={(
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="relative h-8 gap-1.5 px-3 text-xs"
              onClick={() => void refresh()}
              disabled={loading}
            >
              {/* A 44px press on a touch screen. */}
              <span aria-hidden="true" className="absolute inset-x-0 -inset-y-1.5 hidden [@media(pointer:coarse)]:block" />
              <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} aria-hidden="true" />
              Refresh
            </Button>
          )}
        />
      )}
    >
      <div className="space-y-6" data-endpoints-page data-assist-surface="LLM Endpoints">
        <Notice tone="info" accent compact>
          <FlaskConical aria-hidden="true" />
          <NoticeText>
            <span className="font-medium text-foreground">Early access.</span> LLM Endpoints works, but it is still being
            built, so don&rsquo;t rely on it for critical work yet.
          </NoticeText>
        </Notice>

        {endpoints !== null && error !== null && !missingMethod ? (
          <Notice tone="warning" accent role="alert">
            <AlertCircle aria-hidden="true" />
            <NoticeTitle>Couldn&rsquo;t refresh the endpoints</NoticeTitle>
            <NoticeText>Showing them as last read. {error}</NoticeText>
            <NoticeEnd>{tryAgain}</NoticeEnd>
          </Notice>
        ) : null}

        {!missingMethod && endpoints !== null && endpoints.length > 0 ? (
          // The list's one line, in place of a heading (the count is in the title).
          <p className="max-w-2xl text-sm text-muted-foreground">
            Give an app an endpoint&rsquo;s base URL and a key from{" "}
            <Link
              to="/admin/api-keys"
              className="font-medium text-foreground underline underline-offset-2 hover:text-brand-icon [@media(pointer:coarse)]:inline-block [@media(pointer:coarse)]:min-h-6"
            >
              API keys
            </Link>
            . One key with model access opens every endpoint.
          </p>
        ) : null}

        {body}
      </div>
    </PageShell>
  );
}
