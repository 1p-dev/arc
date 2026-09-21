import { Link } from "react-router-dom";
import { Globe, KeyRound, Link2 } from "lucide-react";

import { ShareLink } from "@/components/connections/ShareLink";
import {
  CONNECTIONS_BASE_PATH,
  CONNECTIONS_DEFAULT_TAB,
  CONNECTIONS_TAB_LABELS,
  CONNECTIONS_TAB_SLUGS,
} from "@/components/connections/tabs";
import type { A2aToolCopyBox, A2aToolCopyKind } from "@/lib/a2a-copy-box";
import { formatLocalInstant } from "@/lib/duration";
import { tabRoutePath } from "@/lib/tab-routes";

/**
 * A share link, a pairing code or a public address, in a copy box in the chat.
 *
 * Operator, 2026-09-21: "when a sharing link is made that should be put in a
 * copy box (the code exchange)". The value comes from the typed line the
 * `a2a_connections` tool puts in its answer (`@/lib/a2a-copy-box`), never from
 * the agent's prose, and the box is `ShareLink`, the one the Connections page
 * already uses for the same link.
 *
 * TWO DIFFERENT READERS NEED THE REQUESTS TAB, and they get two different
 * things. The person who OWNS the agent enters the code on this installation,
 * so a share link's card carries a real link to the tab. The person who was
 * given a CODE has to tell somebody on another installation where to go, so
 * that card carries the tab's PATH in a copy box of its own: a link from here
 * would open this installation, which the other person cannot sign in to.
 *
 * Both are built from the page's own tab list, never a literal.
 */
const REQUESTS_PATH = tabRoutePath(CONNECTIONS_BASE_PATH, CONNECTIONS_DEFAULT_TAB, "requests", CONNECTIONS_TAB_SLUGS);

const HEADLINES: Record<A2aToolCopyKind, string> = {
  share_link: "Share link",
  pairing_code: "Pairing code",
  open_address: "Public address",
};

const COPY_LABELS: Record<A2aToolCopyKind, string> = {
  share_link: "Link",
  pairing_code: "Code",
  open_address: "Address",
};

export function A2aCopyBoxCard({ box }: { box: A2aToolCopyBox }) {
  const Icon = box.kind === "pairing_code" ? KeyRound : box.kind === "open_address" ? Globe : Link2;
  return (
    <div
      className="my-2 flex items-start gap-2.5 rounded-lg border border-border bg-card px-3 py-2 text-xs"
      data-a2a-copy-box={box.kind}
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="font-medium text-foreground/90">{HEADLINES[box.kind]}</div>
        <ShareLink
          url={box.value}
          label={COPY_LABELS[box.kind]}
          className="mt-1 rounded-md border border-border bg-muted/40 pl-2"
        />
        {box.kind === "share_link" ? (
          <p className="mt-1.5 text-muted-foreground">
            Send this to the other person. It grants nothing by itself. When they ask, you enter the code they give
            you under{" "}
            <Link to={REQUESTS_PATH} className="text-foreground underline underline-offset-2">
              {CONNECTIONS_TAB_LABELS.requests}
            </Link>
            .
          </p>
        ) : null}
        {box.kind === "pairing_code" ? (
          <>
            <p className="mt-1.5 text-muted-foreground">
              Give this code to the person who owns the agent. They enter it on their own Easy, under Connections,{" "}
              {CONNECTIONS_TAB_LABELS.requests}. This is the path to send them; it opens on their address, not yours.
            </p>
            <ShareLink
              url={REQUESTS_PATH}
              label="Path"
              className="mt-1 rounded-md border border-border bg-muted/40 pl-2"
            />
            {box.expiresAtMs !== undefined ? (
              <p className="mt-1 text-[11px] text-muted-foreground">
                The code works until {formatLocalInstant(box.expiresAtMs)}.
              </p>
            ) : null}
          </>
        ) : null}
        {box.kind === "open_address" ? (
          <p className="mt-1.5 text-muted-foreground">
            Anybody with this address can talk to the agent. It is not shown again, so keep it where it is going.
          </p>
        ) : null}
      </div>
    </div>
  );
}
