import { Link } from "react-router-dom";
import { Globe, KeyRound, Link2 } from "lucide-react";

import { PairingCodeHandover } from "@/components/connections/PairingCodeHandover";
import { ShareLink } from "@/components/connections/ShareLink";
import { CONNECTIONS_REQUESTS_PATH, CONNECTIONS_TAB_LABELS } from "@/components/connections/tabs";
import type { A2aToolCopyBox, A2aToolCopyKind } from "@/lib/a2a-copy-box";
import { formatLocalInstant } from "@/lib/duration";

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
 * would open this installation, which the other person cannot sign in to. That
 * card's body is `PairingCodeHandover`, the same one the Connections page
 * draws, so the two say one thing about a code that is a secret.
 *
 * Both are built from the page's own tab list, never a literal.
 */
const REQUESTS_PATH = CONNECTIONS_REQUESTS_PATH;

const HEADLINES: Record<A2aToolCopyKind, string> = {
  share_link: "Share link",
  pairing_code: "Pairing code",
  open_address: "Public address",
  chat_invite: "Invite to this chat",
};

const COPY_LABELS: Record<A2aToolCopyKind, string> = {
  share_link: "Link",
  pairing_code: "Code",
  open_address: "Address",
  chat_invite: "Invite link",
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
        {box.kind === "pairing_code" ? (
          <div className="mt-1">
            <PairingCodeHandover code={box.value} />
          </div>
        ) : (
          <ShareLink
            url={box.value}
            label={COPY_LABELS[box.kind]}
            className="mt-1 rounded-md border border-border bg-muted/40 pl-2"
          />
        )}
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
        {box.kind === "pairing_code" && box.expiresAtMs !== undefined ? (
          <p className="mt-1 text-[11px] text-muted-foreground">
            The code works until {formatLocalInstant(box.expiresAtMs)}.
          </p>
        ) : null}
        {box.kind === "open_address" ? (
          <p className="mt-1.5 text-muted-foreground">
            Anybody with this address can talk to the agent. It is not shown again, so keep it where it is going.
          </p>
        ) : null}
        {box.kind === "chat_invite" ? (
          <p className="mt-1.5 text-muted-foreground">
            Only a connection that already has access to this agent can use it, and they land in this chat. It is not
            shown again.
          </p>
        ) : null}
      </div>
    </div>
  );
}
