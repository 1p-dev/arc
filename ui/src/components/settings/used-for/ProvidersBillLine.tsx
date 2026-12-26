import { useState } from "react";
import { ChevronDown, Info, TriangleAlert } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Notice, NoticeText } from "@/components/ui/notice";
import { mayChargePastPlan, usesInBillLine, type UsedForRow } from "@/gateway/accountUsedFor";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import { cn } from "@/lib/utils";
import { listSentence } from "./usedForWords";

/**
 * The Accounts page's top line (routing experience, section 05): what can add
 * to a bill, use by use with the account it is on, each a way to that
 * account's panel; and any kind nothing is used for automatically. It counts
 * the runtime's rows and names the runtime's kinds; it decides none of them.
 */

export interface BillLineAccount {
  profileId: string;
  /** The account as the page names it ("OpenAI API key"). */
  name: string;
  rows: readonly UsedForRow[];
}

export interface ProvidersBillLineProps {
  accounts: readonly BillLineAccount[];
  /** The kinds nothing is used for automatically, from the runtime's answers. */
  quietKinds: readonly RoutingKind[];
  /** Opens an account's panel and brings it into view. */
  onShow: (profileId: string) => void;
  /**
   * Every account on the page has the runtime's answer. Without it the line
   * never says that nothing can add to a bill: a legacy key or a failed read
   * is no evidence of that. Nor does it while a use is on whose plan charges
   * for use past what it includes.
   */
  complete: boolean;
}

const SHOW_CLASS =
  "inline-flex h-7 items-center rounded-full bg-card px-3 text-xs font-medium text-foreground shadow-surface transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11";

/** Whether the viewer left the warning open, kept in this browser. It starts collapsed, and works without storage. */
export const BILL_LINE_OPEN_KEY = "aa:accountsBillLineOpen";

function readOpen(): boolean {
  try {
    return window.localStorage.getItem(BILL_LINE_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function writeOpen(open: boolean) {
  try {
    window.localStorage.setItem(BILL_LINE_OPEN_KEY, open ? "1" : "0");
  } catch {
    // Storage can be refused (a private window, blocked site data); the panel still opens and closes.
  }
}

export function ProvidersBillLine({ accounts, quietKinds, onShow, complete }: ProvidersBillLineProps) {
  const billing = accounts.flatMap((account) => {
    const uses = usesInBillLine(account.rows);
    return uses.length > 0 ? [{ ...account, uses }] : [];
  });
  const total = billing.reduce((sum, account) => sum + account.uses.length, 0);
  const [open, setOpen] = useState(readOpen);
  const quiet =
    quietKinds.length > 0 ? (
      <NoticeText data-quiet-kinds>
        Nothing is used automatically for {listSentence(quietKinds.map((kind) => ROUTING_KIND_LABELS[kind]))}: Arc
        will not pick anything for {quietKinds.length === 1 ? "it" : "them"} by itself.
      </NoticeText>
    ) : null;

  if (total === 0) {
    if (!complete || accounts.some((account) => mayChargePastPlan(account.rows))) {
      return quiet ? (
        <Notice data-bill-line="quiet">
          <Info aria-hidden="true" />
          {quiet}
        </Notice>
      ) : null;
    }
    return (
      <Notice data-bill-line="none">
        <Info aria-hidden="true" />
        <NoticeText>Nothing Arc uses by itself can add to a bill.</NoticeText>
        {quiet}
      </Notice>
    );
  }
  const title = total === 1 ? "1 use can add to a bill" : `${total} uses can add to a bill`;
  return (
    <Notice tone="warning" accent data-bill-line="bills">
      <TriangleAlert aria-hidden="true" />
      {/* One line until the viewer opens it; the list of uses and accounts is under it. */}
      <Collapsible
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          writeOpen(next);
        }}
        className="min-w-0"
      >
        <CollapsibleTrigger
          data-bill-line-toggle
          className="flex w-full items-center gap-2 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
        >
          <span className="notice-title min-w-0 flex-1">{title}</span>
          <ChevronDown
            aria-hidden="true"
            className={cn("size-4 shrink-0 transition-transform duration-200 motion-reduce:transition-none", open && "rotate-180")}
          />
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-1.5 pt-1.5">
          {billing.map((account) => (
            <NoticeText key={account.profileId} className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>
                {listSentence(account.uses.map((use) => ROUTING_KIND_LABELS[use.kind]))}, on {account.name}.
              </span>
              <button
                type="button"
                onClick={() => onShow(account.profileId)}
                aria-label={`Show ${account.name}`}
                className={SHOW_CLASS}
              >
                Show
              </button>
            </NoticeText>
          ))}
          {complete ? null : (
            <NoticeText data-bill-line-partial>Some accounts could not be read, so there may be more.</NoticeText>
          )}
        </CollapsibleContent>
      </Collapsible>
      {quiet}
    </Notice>
  );
}
