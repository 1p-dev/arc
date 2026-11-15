import { useState, type ReactNode } from "react";
import { Copy, PauseCircle, PlayCircle, RefreshCw, Sliders, Trash2 } from "lucide-react";

import { RowAction } from "@/components/connections/RowAction";
import type { A2aOpenPublicationRow } from "@/lib/a2a-connections";
import {
  a2aOpenDenialSentence,
  a2aOpenStateWords,
  a2aOpenSuspensionSentence,
  describeA2aOpenAlwaysOnGuards,
  describeA2aOpenBusinessLimits,
} from "@/lib/a2a-open";
import { a2aRefusalSentence } from "@/lib/a2a-refusals";

import { SharingStateBadge } from "./ConnectionsSection";
import { OpenLinkLimitsForm, type OpenLinkLimits } from "./OpenLinkLimitsForm";
import { SHARING_ROW_ACTIONS_CLASS, SHARING_ROW_CLASS } from "./sharing-page-classes";

/**
 * One public link, with everything an operator needs to judge it: a share of
 * kind `agent` (private-repo/1p/plans/shared-documents/ D29), drawn on Shared by you.
 *
 * WHAT IT DELIBERATELY DOES NOT SHOW is the address. A row carries `hasLink`
 * and nothing else; Copy link asks the runtime to re-derive it for this
 * person's own connection (`shares.get`), and an address that cannot be shown
 * any more is replaced by New address, which says what it costs.
 *
 * The counters are the honest half of the page. A refusal count with no reason
 * reads as an attack and is just as often one suspended link answering the same
 * person all afternoon, so the last reason is worded beside it.
 *
 * `eligible` is the runtime's answer to "is this agent still sandboxed", asked
 * on every read rather than stored, and it is never re-derived here: a page that
 * decided for itself would offer Resume on an agent the runtime is about to
 * refuse.
 */
export function OpenLinkCard({
  row,
  name,
  face,
  busy,
  onSuspend,
  onResume,
  onRotate,
  onClose,
  onUpdateLimits,
  onCopyLink,
}: {
  row: A2aOpenPublicationRow;
  /** What the publication is called, resolved by the section. */
  name: string;
  /** The agent's face, drawn by the section the same way for every row. */
  face?: ReactNode;
  busy: boolean;
  onSuspend: () => void;
  onResume: () => void;
  onRotate: () => void;
  onClose: () => void;
  onUpdateLimits: (limits: OpenLinkLimits) => Promise<void>;
  /** Copy the address, re-derived for this person by the runtime; absent where nothing can copy. */
  onCopyLink?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [limits, setLimits] = useState<OpenLinkLimits>({
    dailyAllowance: row.caps.dailyAllowance,
    turnsPerConversation: row.caps.turnsPerConversation,
    retentionDays: row.caps.retentionDays,
  });

  const summary = describeA2aOpenBusinessLimits(row.caps);
  const suspension = a2aOpenSuspensionSentence(row.suspensionReason);
  // The runtime's own refusal for an agent that left the jail, said before the
  // click rather than after it. One owner: the page must not carry a second
  // sentence for the fact the server will state if anybody reaches it.
  const notSandboxed = a2aRefusalSentence("not_sandboxed", "");
  const lastRefusal = a2aOpenDenialSentence(row.counters.lastRefusalReason);
  const live = row.state === "open";

  const stateTone = live ? "success" : row.suspensionReason === "not_sandboxed" ? "warning" : "neutral";

  return (
    <li className={SHARING_ROW_CLASS} data-a2a-open={row.publicationId}>
      <div className="flex min-w-0 items-start gap-3">
        {face}
        <div className="min-w-0 flex-1">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <p className="min-w-0 break-words text-sm font-semibold text-foreground">{name}</p>
              <SharingStateBadge tone={stateTone} data-a2a-open-state={row.state}>
                {a2aOpenStateWords(row.state)}
              </SharingStateBadge>
            </div>
            <p className="text-xs text-muted-foreground">
              {row.hasLink
                ? "Anyone with the address can talk to it. Nobody asks you first."
                : "No address exists yet."}
            </p>
          </div>
        </div>
      </div>

      <div className={SHARING_ROW_ACTIONS_CLASS}>
        {live ? (
          <RowAction icon={PauseCircle} disabled={busy} onClick={onSuspend}>
            Suspend
          </RowAction>
        ) : null}
        {row.state === "suspended" ? (
          // Disabled with its reason rather than hidden: a control that
          // vanishes produces "where did it go". The reason is the suspension
          // sentence in the row, in words, because a tooltip on a disabled
          // control is unreachable by keyboard and absent on a phone.
          <RowAction icon={PlayCircle} disabled={busy || !row.eligible} onClick={onResume}>
            Resume
          </RowAction>
        ) : null}
        {row.hasLink && onCopyLink ? (
          <RowAction icon={Copy} disabled={busy} onClick={onCopyLink}>
            Copy link
          </RowAction>
        ) : null}
        {row.hasLink ? (
          // What it costs is said by the confirmation, not by a tooltip.
          <RowAction icon={RefreshCw} disabled={busy} onClick={onRotate}>
            New address
          </RowAction>
        ) : null}
        <RowAction icon={Sliders} disabled={busy} onClick={() => setEditing((open) => !open)} aria-expanded={editing}>
          {editing ? "Done" : "Change limits"}
        </RowAction>
        <RowAction destructive icon={Trash2} disabled={busy} onClick={onClose}>
          Close
        </RowAction>
      </div>

      {/* The row's details run under its name across the whole row, so the
          sentences are not squeezed beside a row of five buttons. */}
      <div className="min-w-0 space-y-2 sm:pl-12 lg:col-span-2">
        {suspension ? (
          <p className="text-xs text-foreground" data-a2a-open-suspension={row.suspensionReason}>
            {suspension}
          </p>
        ) : null}
        {!row.eligible && row.state !== "suspended" ? (
          <p className="text-xs text-foreground" data-a2a-open-ineligible={row.publicationId}>
            {notSandboxed}
          </p>
        ) : null}
        {row.originAllowlistUnreadable ? (
          <p className="text-xs text-destructive">
            The list of websites allowed to use this could not be read, so the link is turning everyone away. Set it
            again.
          </p>
        ) : null}

        {/* The counters, and the last refusal worded. Window-scoped and not yet
            reset by anything (`runtime/src/a2a/open/refusal-tally.ts`), so they
            are labelled as a running total rather than as a rate. */}
        <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <div className="flex gap-1">
            <dt>Conversations</dt>
            <dd className="font-medium tabular-nums text-foreground" data-a2a-open-counter="conversations">
              {row.counters.conversations}
            </dd>
          </div>
          <div className="flex gap-1">
            <dt>Turns</dt>
            <dd className="font-medium tabular-nums text-foreground" data-a2a-open-counter="turns">
              {row.counters.turnsUsed}
            </dd>
          </div>
          <div className="flex gap-1">
            <dt>Turned away</dt>
            <dd className="font-medium tabular-nums text-foreground" data-a2a-open-counter="refusals">
              {row.counters.refusals}
            </dd>
          </div>
        </dl>
        {lastRefusal && row.counters.refusals > 0 ? (
          <p className="text-xs text-muted-foreground">Last time, because {lastRefusal}.</p>
        ) : null}

        <div className="space-y-0.5 text-xs text-muted-foreground">
          <p className="text-foreground">
            {summary.on.length > 0 ? `Limits you chose: ${summary.on.join("; ")}.` : "You chose no limits."}
          </p>
          {summary.off.length > 0 ? <p>Off: {summary.off.join("; ")}.</p> : null}
          <p>{describeA2aOpenAlwaysOnGuards(row.caps)}</p>
        </div>
      </div>

      {editing ? (
        <div className="min-w-0 border-t border-border pt-4 lg:col-span-2">
          <OpenLinkLimitsForm
            value={limits}
            onChange={setLimits}
            onSubmit={() => {
              void onUpdateLimits(limits).then(() => setEditing(false));
            }}
            submitLabel="Save limits"
            busy={busy}
          />
        </div>
      ) : null}
    </li>
  );
}
