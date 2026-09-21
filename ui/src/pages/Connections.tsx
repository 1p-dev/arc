import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { Link2, Loader2, RefreshCw } from "lucide-react";

import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { GrantsSection } from "@/components/connections/GrantsSection";
import { ImportedAgentsSection } from "@/components/connections/ImportedAgentsSection";
import { IncomingRequestsSection } from "@/components/connections/IncomingRequestsSection";
import { OpenLinksSection } from "@/components/connections/OpenLinksSection";
import { PublishSection } from "@/components/connections/PublishSection";
import { RequestAccessSection } from "@/components/connections/RequestAccessSection";
import { useConnections } from "@/components/connections/useConnections";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * Connections: the page where a person pairs this installation with another.
 *
 * It sits in Admin > Security, beside Devices, because that is the page an
 * operator already knows for "who may reach this installation, and how do I
 * stop them" -- pending requests at the top, a list of approved things below,
 * approve, turn down and revoke. It is also the page the runtime already names:
 * the refusal an agent gets for touching a code, and all three pairing cards,
 * tell the operator to open Connections.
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
 * Section 04 grows this into the full connections surface. This version is the
 * smallest one a real person can pair with.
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

export default function Connections() {
  useAssistDefinition(CONNECTIONS_ASSIST_DEF, "page");
  const { data, loading, error, reload } = useConnections();
  const [params] = useSearchParams();

  // A pairing card in chat links here with the id it carries. Land the operator
  // on the row rather than on a page of five blocks they have to search.
  const highlightRequest = params.get("request");
  const highlightGrant = params.get("grant");
  useEffect(() => {
    if (loading) return;
    const selector = highlightRequest
      ? `[data-a2a-request="${CSS.escape(highlightRequest)}"]`
      : highlightGrant
        ? `[data-a2a-grant="${CSS.escape(highlightGrant)}"]`
        : null;
    if (!selector) return;
    const row = document.querySelector(selector);
    row?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [loading, highlightRequest, highlightGrant]);

  const refresh = () => void reload();

  return (
    <PageShell
      pageHeader={(
        <PageHeader
          icon={Link2}
          title="Connections"
          titleAction={(
            <AssistExplainButton
              prompt="Explain connections in Easy: what publishing an agent does, why pairing needs a code read out between two people, and the difference between ending access and removing an agent."
              title="Help with connections"
            />
          )}
          description="Agents this installation shares with other installations, and the ones other people have shared with it."
          actions={(
            <button
              onClick={refresh}
              disabled={loading}
              className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border px-2.5 text-sm text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            >
              {loading ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
              )}
              Refresh
            </button>
          )}
        />
      )}
    >
      <div className="space-y-8">
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive"
          >
            {error}
          </div>
        ) : null}

        <IncomingRequestsSection
          requests={data.requests}
          peerById={data.peerById}
          publicationById={data.publicationById}
          onChanged={() => reload({ quiet: true })}
        />
        <RequestAccessSection
          requests={data.requests}
          peerById={data.peerById}
          publicationById={data.publicationById}
          onChanged={() => reload({ quiet: true })}
        />
        <PublishSection
          publications={data.publications}
          onChanged={() => reload({ quiet: true })}
        />
        <OpenLinksSection
          open={data.open}
          publications={data.publications}
          onChanged={() => reload({ quiet: true })}
        />
        <GrantsSection
          grants={data.grants}
          peerById={data.peerById}
          publicationById={data.publicationById}
          onChanged={() => reload({ quiet: true })}
        />
        <ImportedAgentsSection
          imported={data.imported}
          peerById={data.peerById}
          publicationById={data.publicationById}
          onChanged={() => reload({ quiet: true })}
        />
      </div>
    </PageShell>
  );
}
