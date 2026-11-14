import type { ReactNode } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { BillingChip } from "@/components/routing-list/BillingChip";
import type { UsedForRow } from "@/gateway/accountUsedFor";
import { ROUTING_KIND_LABELS, ROUTING_KIND_PAGES, type RoutingKind } from "@/lib/provider-kinds";
import { usedForNote } from "./usedForWords";

/**
 * One kind an account serves, as the Used for panel and the last step of
 * adding it both draw it (routing experience, frames 1 and 2): the kind, what
 * its switch means, how the use bills, a link to the kind's page for the order,
 * and the switch. On a phone the kind and its switch share the first line and
 * the rest goes under them; from 30rem of room it is one line.
 *
 * The words are `usedForWords.ts`'s.
 */

/** The list's own container, so the rows lay out by the room they have, in a dialog, a page or a phone. */
export function UsedForList({ children, label }: { children: ReactNode; label: string }) {
  return (
    <ul aria-label={label} className="divide-y divide-border [container-name:usedfor] [container-type:inline-size]">
      {children}
    </ul>
  );
}

const LINK_CLASS =
  "inline-flex h-7 shrink-0 items-center gap-0.5 rounded-full px-2 font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11";

/** The kind's page, for its order and its single models. A plain link where the panel is drawn outside the router (a gate). */
function KindPageLink({ kind }: { kind: RoutingKind }) {
  const routed = useInRouterContext();
  const label = ROUTING_KIND_LABELS[kind];
  const body = (
    <>
      Order
      <ChevronRight className="size-3.5" aria-hidden="true" />
    </>
  );
  const name = `Order for ${label.toLowerCase()}`;
  return routed ? (
    <Link to={ROUTING_KIND_PAGES[kind]} aria-label={name} className={LINK_CLASS}>
      {body}
    </Link>
  ) : (
    <a href={ROUTING_KIND_PAGES[kind]} aria-label={name} className={LINK_CLASS}>
      {body}
    </a>
  );
}

export interface UsedForRowLineProps {
  row: UsedForRow;
  /** Where the switch stands: the row's place on a page, the person's choice in the last step. */
  on: boolean;
  /** Names the switch for assistive technology with the account ("OpenAI API key"). */
  accountName: string;
  onChange: (on: boolean) => void;
  disabled?: boolean;
  /** Link the kind to its page for the order. The last step leaves it out: the dialog is not left mid-step. */
  linkPage?: boolean;
  /** The note's words when the page has better ones (a held use). */
  note?: string;
}

export function UsedForRowLine({ row, on, accountName, onChange, disabled, linkPage = true, note }: UsedForRowLineProps) {
  const label = ROUTING_KIND_LABELS[row.kind];
  // Container variants are spelled whole: Tailwind builds only the classes it finds written out.
  return (
    <li
      data-used-for-kind={row.kind}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2 [@container_usedfor_(min-width:30rem)]:grid-cols-[9rem_minmax(0,1fr)_auto]"
    >
      <span className="col-start-1 row-start-1 min-w-0 truncate text-sm font-medium text-foreground">{label}</span>
      <Switch
        checked={on}
        disabled={disabled}
        onCheckedChange={onChange}
        aria-label={`${label}: use ${accountName} automatically`}
        className="relative col-start-2 row-start-1 justify-self-end before:absolute before:-inset-x-1 before:-inset-y-2.5 before:content-[''] [@container_usedfor_(min-width:30rem)]:col-start-3"
      />
      <div
        className="col-span-2 row-start-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground [@container_usedfor_(min-width:30rem)]:col-span-1 [@container_usedfor_(min-width:30rem)]:col-start-2 [@container_usedfor_(min-width:30rem)]:row-start-1"
      >
        <span className="min-w-0 flex-1 basis-40" data-used-for-note>
          {note ?? usedForNote(row.kind, on, row.held === true)}
        </span>
        {linkPage ? <KindPageLink kind={row.kind} /> : null}
        <BillingChip phrase={row.phrase} />
      </div>
    </li>
  );
}
