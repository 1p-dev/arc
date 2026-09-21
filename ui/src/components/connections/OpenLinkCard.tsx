import { useState } from "react";
import { Loader2, PauseCircle, PlayCircle, RefreshCw, Sliders, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import type { A2aOpenPublicationRow } from "@/lib/a2a-connections";
import {
  a2aOpenDenialSentence,
  a2aOpenStateWords,
  a2aOpenSuspensionSentence,
  describeA2aOpenAlwaysOnGuards,
  describeA2aOpenBusinessLimits,
} from "@/lib/a2a-open";
import { a2aRefusalSentence } from "@/lib/a2a-refusals";
import { cn } from "@/lib/utils";

import { OpenLinkLimitsForm, type OpenLinkLimits } from "./OpenLinkLimitsForm";

/**
 * One public link, with everything an operator needs to judge it.
 *
 * WHAT IT DELIBERATELY DOES NOT SHOW is the address. It is handed back once, by
 * the call that minted it, and only its hash is kept; a row carries `hasLink`
 * and nothing else. An operator who lost the address rotates, which is why that
 * control is here and says what it costs.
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
  busy,
  onConfirm,
  onSuspend,
  onResume,
  onRotate,
  onClose,
  onUpdateLimits,
}: {
  row: A2aOpenPublicationRow;
  /** What the publication is called, resolved by the section. */
  name: string;
  busy: boolean;
  onConfirm: () => void;
  onSuspend: () => void;
  onResume: () => void;
  onRotate: () => void;
  onClose: () => void;
  onUpdateLimits: (limits: OpenLinkLimits) => Promise<void>;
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

  return (
    <li
      className={cn(
        "space-y-2 rounded-lg border border-border p-3",
        live ? "bg-card" : "bg-muted/30",
      )}
      data-a2a-open={row.publicationId}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground">{name}</p>
          <p className="text-[11px] text-muted-foreground" data-a2a-open-state={row.state}>
            {a2aOpenStateWords(row.state)}
            {row.hasLink ? " · anyone with the address can talk to it" : " · no address exists yet"}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {row.state === "pending" ? (
            <Button size="sm" className="h-8 text-xs" disabled={busy} onClick={onConfirm}>
              {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
              Confirm and get the address
            </Button>
          ) : null}
          {live ? (
            <Button variant="outline" size="sm" className="h-8 text-xs" disabled={busy} onClick={onSuspend}>
              <PauseCircle aria-hidden="true" />
              Suspend
            </Button>
          ) : null}
          {row.state === "suspended" ? (
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-xs"
              disabled={busy || !row.eligible}
              onClick={onResume}
              // Disabled with its reason rather than hidden: a control that
              // vanishes produces "where did it go", and the reason here is
              // something the operator can act on in one step.
              title={row.eligible ? undefined : notSandboxed}
            >
              <PlayCircle aria-hidden="true" />
              Resume
            </Button>
          ) : null}
          {row.hasLink ? (
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-xs"
              disabled={busy}
              onClick={onRotate}
              title="Mint a new address. The old one stops working and the conversations it was carrying end."
            >
              <RefreshCw aria-hidden="true" />
              New address
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            disabled={busy}
            onClick={() => setEditing((open) => !open)}
            aria-expanded={editing}
          >
            <Sliders aria-hidden="true" />
            {editing ? "Done" : "Change limits"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-8 shrink-0 border-destructive/40 text-xs text-destructive hover:bg-destructive/5 hover:text-destructive"
            disabled={busy}
            onClick={onClose}
          >
            <Trash2 aria-hidden="true" />
            Close
          </Button>
        </div>
      </div>

      {suspension ? (
        <p className="text-[11px] text-foreground" data-a2a-open-suspension={row.suspensionReason}>
          {suspension}
        </p>
      ) : null}
      {!row.eligible && row.state !== "suspended" ? (
        <p className="text-[11px] text-foreground" data-a2a-open-ineligible={row.publicationId}>
          {notSandboxed}
        </p>
      ) : null}
      {row.originAllowlistUnreadable ? (
        <p className="text-[11px] text-destructive">
          The list of websites allowed to use this could not be read, so the link is turning everyone away. Set it
          again.
        </p>
      ) : null}

      {/* The counters, and the last refusal worded. Window-scoped and not yet
          reset by anything (`runtime/src/a2a/open/refusal-tally.ts`), so they
          are labelled as a running total rather than as a rate. */}
      <dl className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
        <div className="flex gap-1">
          <dt>Conversations</dt>
          <dd className="font-medium text-foreground" data-a2a-open-counter="conversations">
            {row.counters.conversations}
          </dd>
        </div>
        <div className="flex gap-1">
          <dt>Turns</dt>
          <dd className="font-medium text-foreground" data-a2a-open-counter="turns">
            {row.counters.turnsUsed}
          </dd>
        </div>
        <div className="flex gap-1">
          <dt>Turned away</dt>
          <dd className="font-medium text-foreground" data-a2a-open-counter="refusals">
            {row.counters.refusals}
          </dd>
        </div>
      </dl>
      {lastRefusal && row.counters.refusals > 0 ? (
        <p className="text-[11px] text-muted-foreground">Last time, because {lastRefusal}.</p>
      ) : null}

      <div className="text-[11px] text-muted-foreground">
        <p className="text-foreground">
          {summary.on.length > 0 ? `Limits you chose: ${summary.on.join("; ")}.` : "You chose no limits."}
        </p>
        {summary.off.length > 0 ? <p>Off: {summary.off.join("; ")}.</p> : null}
        <p>{describeA2aOpenAlwaysOnGuards(row.caps)}</p>
      </div>

      {editing ? (
        <OpenLinkLimitsForm
          value={limits}
          onChange={setLimits}
          onSubmit={() => {
            void onUpdateLimits(limits).then(() => setEditing(false));
          }}
          submitLabel="Save limits"
          busy={busy}
        />
      ) : null}
    </li>
  );
}
