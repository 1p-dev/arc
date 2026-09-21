import { Check, Copy, KeyRound, RefreshCw } from "lucide-react";

import { ShareCard } from "@/components/a2a/ShareCard";
import {
  publicationCard,
  shortKeyId,
  type A2aPairingRequestRow,
  type A2aPeerRow,
  type A2aPublicationRow,
} from "@/lib/a2a-connections";
import { copyText } from "@/lib/copy-text";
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
 * to read out, and the press that finishes it.
 *
 * Drawing only. Where the code comes from, why asking and finishing are two
 * calls with a person between them, and what a refusal on the beat means are
 * all in `RequestAccessSection`, which owns the state this row is handed.
 */
export function OutgoingRequestRow({
  row,
  peer,
  hostName,
  publication,
  now,
  askedUrl,
  shown,
  theySaidYes,
  warning,
  busy,
  onReveal,
  onPoll,
  onConfirm,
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
  /** The other side says it approved. Nothing is imported until the person confirms. */
  theySaidYes: boolean;
  warning: string | undefined;
  busy: boolean;
  onReveal: () => void;
  onPoll: () => void;
  onConfirm: () => void;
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
            {peer ? ` · ${shortKeyId(peer.keyId)}` : ""}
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
            <p className="text-[11px] text-muted-foreground">Read this out to them</p>
            <p className="font-mono text-xl font-semibold tracking-[0.2em] text-foreground" translate="no">
              {shown.code}
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground" title={formatLocalInstant(shown.expiresAtMs)}>
              {codeRemaining ? `Runs out in ${codeRemaining}` : "Run out. Ask again for a new one."}
            </p>
            {/* WHAT TO ASK THEM, in the words to use. The code is only worth
                anything if it is compared at both ends, and this is the
                sentence that makes the person do the comparing rather than
                watch a spinner. */}
            <p className="mt-2 text-[11px] text-muted-foreground">
              Stay on the call. Ask them: did a request from you arrive, and did this code go in? If they say there
              is no request waiting on their side, stop here and do not finish it -- you are not talking to their
              installation.
            </p>
          </div>
        ) : null}
      </div>

      {/* The other side has said yes. Nothing has been imported: the press
          below is the second half of the comparison, and the text says what it
          is confirming rather than "continue". The region is here before it
          has anything to say, for the same reason the code's is. */}
      <div role="status" aria-live="polite">
        {theySaidYes ? (
          <div className="mt-2 rounded-md border border-emerald-500/40 bg-emerald-500/5 p-3">
            <p className="text-xs font-medium text-foreground">They have approved on their side.</p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Only finish this if they have told you, on this call, that the code you read out is the one they
              accepted. Nothing is added to your list until you do.
            </p>
            <RowAction primary icon={Check} busy={busy} disabled={busy} className="mt-2" onClick={onConfirm}>
              They said the code was accepted
            </RowAction>
          </div>
        ) : null}
      </div>

      {warning ? (
        <p role="alert" className="mt-2 text-[11px] text-destructive">
          {warning}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {shown ? (
          <RowAction icon={Copy} onClick={() => copyText(shown.code, "Code")}>
            Copy code
          </RowAction>
        ) : (
          <RowAction primary icon={KeyRound} busy={busy} disabled={busy} onClick={onReveal}>
            Show the code
          </RowAction>
        )}
        <RowAction icon={RefreshCw} onClick={onPoll}>
          Check if they approved
        </RowAction>
      </div>
    </li>
  );
}
