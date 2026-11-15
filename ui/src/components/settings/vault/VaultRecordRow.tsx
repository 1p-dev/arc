/* eslint-disable react-refresh/only-export-components -- the record list's container class beside its row */
import { useId, useState, type MouseEvent, type ReactNode } from "react";
import { ChevronDown, Copy } from "lucide-react";
import { Link } from "react-router-dom";

import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useHeightReveal } from "@/components/ui-cards/components/reveal";
import { copyText } from "@/lib/copy-text";
import { formatExactInstant, formatRelativeInstant } from "@/lib/duration";
import { cn } from "@/lib/utils";
import { VAULT_LINK_CLASS, VAULT_ROW_CLASS, VAULT_ROW_HIGHLIGHT_CLASS, VAULT_ROW_HOVER_CLASS, VaultBadge, type VaultTone } from "./vault-ui";

/**
 * One row of the Vault's records: Sharing changes, the Audit log and an item's
 * Current access (operator, 2026-11-15: "use columns for that information ...
 * not visible columns, just make a nice grouping of the info so it uses the
 * space wisely"). Each list's rows share one grid with no heading over it, so
 * the words in each cell say what they are; a row opens in place on its
 * Details to show every id with Copy and the times in full, and remembers
 * nothing once the list is left.
 *
 * The grid follows the list's own width (a container query), so a list beside
 * the Help panel or on a phone stacks: the record and its status on the first
 * line, then its recipient, then its rights and time on one line, then its
 * actions. The tracks are fractions and rem, never `auto`, so the rows line up
 * (router-design: separate grids share columns only when no track sizes to its
 * content).
 */
export type VaultRecordLayout = "event" | "grant";

/** The list a record row sits in: the section's one surface, and the container its rows lay out by. */
export const VAULT_RECORD_LIST_CLASS = cn(SECTION_LIST_CLASS, "[container-name:vault-records] [container-type:inline-size]");

const ROW_BASE =
  "grid items-start gap-x-3 grid-cols-[minmax(0,1fr)_auto_auto] " +
  "[grid-template-areas:'lead_status_toggle'_'target_target_target'_'meta_meta_meta'_'actions_actions_actions'_'details_details_details'] " +
  "[@container_vault-records_(min-width:46rem)]:gap-x-4";

/**
 * `event` is a sharing change or an audit entry, and both lists share its tracks so their columns line up on the
 * Activity tab; `grant` is a grant on Current access, whose recipient leads and whose Remove sits before Details.
 */
const ROW_LAYOUT: Record<VaultRecordLayout, string> = {
  event:
    "[@container_vault-records_(min-width:46rem)]:grid-cols-[minmax(0,1.25fr)_minmax(0,1.2fr)_minmax(0,0.85fr)_10rem_5.5rem_2rem] " +
    "[@container_vault-records_(min-width:46rem)]:[grid-template-areas:'lead_target_rights_when_status_toggle'_'details_details_details_details_details_details']",
  grant:
    "[@container_vault-records_(min-width:46rem)]:grid-cols-[minmax(0,1.5fr)_minmax(0,0.9fr)_10rem_5.5rem_8.5rem_2rem] " +
    "[@container_vault-records_(min-width:46rem)]:[grid-template-areas:'lead_rights_when_status_actions_toggle'_'details_details_details_details_details_details']",
};

/** A line under the first one in a cell: on a phone each stacked cell keeps a little room above it. */
const STACKED = "mt-1 [@container_vault-records_(min-width:46rem)]:mt-0";

/** A relative time ("Yesterday at 19:08") with its exact instant in a tooltip and in `datetime`. */
export function VaultTime({ at, now, className }: { at: number; now: number; className?: string }) {
  if (!Number.isFinite(at) || at <= 0) return <span className={className}>Unknown time</span>;
  return (
    // Its own provider: the rows pack these close together, so a tooltip's hoverable grace area must not
    // swallow the next row's (ui-design, packed tooltips).
    <TooltipProvider delayDuration={300} disableHoverableContent>
      <Tooltip>
        <TooltipTrigger asChild>
          <time dateTime={new Date(at).toISOString()} className={cn("tabular-nums", className)}>
            {formatRelativeInstant(at, now)}
          </time>
        </TooltipTrigger>
        <TooltipContent>{formatExactInstant(at)}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** Copies a value and says so; a 44px press on a phone. */
export function VaultCopyButton({ text, what }: { text: string; what: string }) {
  return (
    <button
      type="button"
      onClick={() => copyText(text, what)}
      aria-label={`Copy ${what}`}
      title={`Copy ${what}`}
      // 44px on a phone, with margins that keep its line at the words' height.
      className="-my-2.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:my-0 sm:h-6 sm:w-6"
    >
      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  );
}

/** One line of a record's details: words, an exact id with Copy, or a link. */
export type VaultRecordDetail = {
  label: string;
  text?: ReactNode;
  /** The exact value, in full, with a Copy button that names it (`copy`). */
  code?: string;
  copy?: string;
  link?: { to: string; label: string };
};

function RecordDetails({ details }: { details: VaultRecordDetail[] }) {
  return (
    // A step deeper than the row's hover tone, so an open row's details read as their own panel.
    <dl className="grid gap-x-4 gap-y-2.5 rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_80%,hsl(var(--card)))] p-3 text-xs [@container_vault-records_(min-width:46rem)]:grid-cols-[8.5rem_minmax(0,1fr)] [@container_vault-records_(min-width:46rem)]:gap-y-1 [@container_vault-records_(min-width:46rem)]:p-4">
      {details.map((detail) => (
        // A label over its value on a phone; two columns once the list is wide.
        <div key={detail.label} className="min-w-0 space-y-0.5 [@container_vault-records_(min-width:46rem)]:contents">
          <dt className="text-muted-foreground [@container_vault-records_(min-width:46rem)]:leading-6">{detail.label}</dt>
          <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-foreground [@container_vault-records_(min-width:46rem)]:min-h-6">
            {detail.text ? <span className="min-w-0 break-words">{detail.text}</span> : null}
            {detail.code ? (
              // The id and its Copy stay together when the line wraps.
              <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                <code className="min-w-0 break-all font-mono text-[11px] text-muted-foreground" translate="no">
                  {detail.code}
                </code>
                {detail.copy ? <VaultCopyButton text={detail.code} what={detail.copy} /> : null}
              </span>
            ) : null}
            {detail.link ? (
              <Link to={detail.link.to} className={VAULT_LINK_CLASS}>
                {detail.link.label}
              </Link>
            ) : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A click on the row that is not on one of its controls, its details or a selection opens or closes it. */
function isRowToggleClick(event: MouseEvent<HTMLElement>): boolean {
  const target = event.target as HTMLElement;
  if (target.closest("a, button, input, [data-vault-record-details]")) return false;
  return !window.getSelection()?.toString();
}

export function VaultRecordRow({
  layout,
  id,
  highlighted = false,
  defaultOpen = false,
  lead,
  target,
  rights,
  at,
  by,
  now,
  status,
  actions,
  details,
}: {
  layout: VaultRecordLayout;
  /** The row's element id, for a deep link that rings it (`?grant=`). */
  id?: string;
  highlighted?: boolean;
  defaultOpen?: boolean;
  /** The first cell: what happened, or who holds the access; its second line names the item or the scope. */
  lead: { title: ReactNode; sub?: ReactNode };
  /** Who it was for, and where. */
  target?: { title: ReactNode; sub?: ReactNode };
  /** "Can find and use". */
  rights?: string;
  at: number;
  /** Who did it, by name. */
  by?: string;
  now: number;
  status?: { label: string; tone: VaultTone };
  /** The row's own controls (Remove access), always in view. */
  actions?: ReactNode;
  details: VaultRecordDetail[];
}) {
  const [open, setOpen] = useState(defaultOpen);
  const { box, inner, collapsed } = useHeightReveal(open, 0.25);
  const baseId = useId();
  const leadId = `${baseId}-lead`;
  const detailsId = `${baseId}-details`;
  return (
    <li
      id={id}
      tabIndex={highlighted ? -1 : undefined}
      aria-current={highlighted ? "true" : undefined}
      data-highlighted={highlighted ? "true" : undefined}
      data-vault-record={layout}
      className={cn(
        ROW_BASE,
        ROW_LAYOUT[layout],
        VAULT_ROW_CLASS,
        VAULT_ROW_HOVER_CLASS,
        "cursor-pointer text-xs outline-none",
        highlighted && VAULT_ROW_HIGHLIGHT_CLASS,
      )}
      onClick={(event) => {
        if (isRowToggleClick(event)) setOpen((value) => !value);
      }}
    >
      <div id={leadId} className="min-w-0 break-words [grid-area:lead]">
        <div className="text-sm font-medium text-foreground">{lead.title}</div>
        {lead.sub ? <div className="mt-0.5 text-muted-foreground">{lead.sub}</div> : null}
      </div>
      {target ? (
        // One line on a phone ("Scout · Agent in Garden"); the name over its scope once the list is wide.
        <div className={cn("flex min-w-0 flex-wrap gap-x-1.5 break-words [grid-area:target] [@container_vault-records_(min-width:46rem)]:block", STACKED)}>
          <div className="text-foreground [@container_vault-records_(min-width:46rem)]:text-sm">{target.title}</div>
          {target.sub ? (
            <>
              <span aria-hidden="true" className="text-muted-foreground [@container_vault-records_(min-width:46rem)]:hidden">·</span>
              <div className="text-muted-foreground [@container_vault-records_(min-width:46rem)]:mt-0.5">{target.sub}</div>
            </>
          ) : null}
        </div>
      ) : null}
      {/* One line on a phone (rights · time · by); its own columns once the list is wide. */}
      <div className={cn("flex min-w-0 flex-wrap gap-x-1.5 text-muted-foreground [grid-area:meta] [@container_vault-records_(min-width:46rem)]:contents", STACKED)}>
        {rights ? (
          <>
            <span className="min-w-0 break-words text-foreground [grid-area:rights]">{rights}</span>
            <span aria-hidden="true" className="[@container_vault-records_(min-width:46rem)]:hidden">·</span>
          </>
        ) : null}
        <div className="flex min-w-0 flex-wrap gap-x-1.5 [grid-area:when] [@container_vault-records_(min-width:46rem)]:flex-col [@container_vault-records_(min-width:46rem)]:gap-0.5">
          <VaultTime at={at} now={now} className="text-foreground" />
          {by ? (
            <>
              <span aria-hidden="true" className="[@container_vault-records_(min-width:46rem)]:hidden">·</span>
              <span className="min-w-0 break-words">by {by}</span>
            </>
          ) : null}
        </div>
      </div>
      {status ? (
        <div className="[grid-area:status]">
          <VaultBadge tone={status.tone}>{status.label}</VaultBadge>
        </div>
      ) : null}
      {actions ? (
        // Lifted on a wide list so the button's middle meets the first line of words beside it.
        <div className="mt-2 flex flex-wrap gap-2 [grid-area:actions] [@container_vault-records_(min-width:46rem)]:-mt-1.5 [@container_vault-records_(min-width:46rem)]:justify-end">
          {actions}
        </div>
      ) : null}
      <button
        type="button"
        aria-label="Details"
        aria-expanded={open}
        aria-controls={detailsId}
        aria-describedby={leadId}
        onClick={() => setOpen((value) => !value)}
        className="-my-2.5 -mr-2 inline-flex h-11 w-11 items-center justify-center justify-self-end rounded-md text-muted-foreground transition-colors [grid-area:toggle] hover:bg-accent hover:text-foreground sm:-my-1.5 sm:mr-0 sm:h-8 sm:w-8"
      >
        <ChevronDown
          className={cn("h-4 w-4 transition-transform duration-200 motion-reduce:transition-none", open && "rotate-180")}
          aria-hidden="true"
        />
      </button>
      <div
        ref={box}
        id={detailsId}
        data-vault-record-details=""
        className={cn("cursor-auto overflow-hidden [grid-area:details]", collapsed && "invisible")}
      >
        <div ref={inner} className="pt-3">
          {open || !collapsed ? <RecordDetails details={details} /> : null}
        </div>
      </div>
    </li>
  );
}
