import { KeyRound, RefreshCw } from "lucide-react";

import { ShareCard } from "@/components/a2a/ShareCard";
import { PairingCodeHandover } from "@/components/connections/PairingCodeHandover";
import {
  publicationCard,
  shortKeyId,
  type A2aPairingRequestRow,
  type A2aPeerRow,
  type A2aPublicationRow,
} from "@/lib/a2a-connections";
import { formatLocalInstant, formatTimeUntil } from "@/lib/duration";

import { RowAction } from "./RowAction";

/**
 * Where a request went, as the installation's origin and nothing after it.
 *
 * The address the runtime echoes back is the other side's protocol endpoint,
 * and its path names the OWNER's private id for their agent. The share link
 * deliberately names no agent, so a row that printed the endpoint told the
 * asker, before anybody had approved them, the one thing the link was built to
 * keep back. Scheme and host answer "is this the installation I meant" and
 * disclose nothing else. Something that does not parse is not shown at all:
 * printing it raw would be the same leak by another route.
 */
function originOnly(address: string | undefined): string | null {
  if (!address) return null;
  try {
    const { origin } = new URL(address);
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/**
 * One request this installation started: the card that was asked for, the code
 * to send, and where the other person pastes it.
 *
 * Drawing only. Where the code comes from, why the page finishes by itself and
 * what a refusal on the beat means are all in `RequestAccessSection`, which
 * owns the state this row is handed.
 */
export function OutgoingRequestRow({
  row,
  peer,
  hostName,
  publication,
  now,
  askedUrl,
  shown,
  warning,
  busy,
  onReveal,
  onPoll,
}: {
  row: A2aPairingRequestRow;
  /** The installation that was asked, which hosts the agent. */
  peer: A2aPeerRow | undefined;
  /** What to call it (`peerName`). */
  hostName: string;
  publication: A2aPublicationRow | undefined;
  now: number;
  /** The address the request was started from, echoed back by the runtime. */
  askedUrl: string | undefined;
  /** The code, once the person has asked to see it. Never on the list row. */
  shown: { code: string; expiresAtMs: number } | undefined;
  warning: string | undefined;
  busy: boolean;
  onReveal: () => void;
  /** Ask the other installation now; it finishes the import when they have proved a yes. */
  onPoll: () => void;
}) {
  const remaining = formatTimeUntil(row.expiresAtMs, now);
  const where = originOnly(askedUrl ?? publication?.cardUrl);
  const codeRemaining = shown ? formatTimeUntil(shown.expiresAtMs, now) : null;

  return (
    <li
      className="rounded-lg border border-border border-l-4 border-l-amber-400 bg-card p-3 dark:border-l-amber-500"
      data-a2a-request={row.requestId}
    >
      <ShareCard
        card={publicationCard(publication)}
        compact
        className="border-0 bg-transparent p-0"
        footnote={
          <>
            on {hostName}
            {peer ? ` · ${shortKeyId(peer.keyId)}` : row.askedKeyId ? ` · ${shortKeyId(row.askedKeyId)}` : ""}
          </>
        }
      />
      {where ? (
        <p className="truncate text-[11px] text-muted-foreground" data-a2a-request-origin={row.requestId}>
          {where}
        </p>
      ) : null}
      <p className="text-[11px] text-muted-foreground" title={formatLocalInstant(row.expiresAtMs)}>
        {remaining ? `Code good for another ${remaining}` : "The code has run out"}
      </p>

      {/* Present before it has anything to say, so a screen reader announces
          the code when it arrives rather than mounting silently with it. */}
      <div role="status" aria-live="polite" className="mt-2">
        {shown ? (
          <div className="rounded-md bg-muted/50 p-3">
            <p className="mb-1 text-[11px] text-muted-foreground">Your code for this request</p>
            <PairingCodeHandover code={shown.code} />
            <p className="mt-1.5 text-[11px] text-muted-foreground" title={formatLocalInstant(shown.expiresAtMs)}>
              {codeRemaining
                ? `Runs out in ${codeRemaining}. When they have pasted it in, the agent arrives here by itself.`
                : "Run out. Ask again for a new one."}
            </p>
          </div>
        ) : null}
      </div>

      {warning ? (
        <p role="alert" className="mt-2 text-[11px] text-destructive">
          {warning}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {shown ? null : (
          <RowAction primary icon={KeyRound} busy={busy} disabled={busy} onClick={onReveal}>
            Show the code
          </RowAction>
        )}
        <RowAction icon={RefreshCw} busy={shown !== undefined && busy} disabled={busy} onClick={onPoll}>
          Check if they approved
        </RowAction>
      </div>
    </li>
  );
}
