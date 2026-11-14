import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import type { AccountPlace, IndexAtStake, UsedForAnswer, UsedForRow } from "@/gateway/accountUsedFor";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import { cn } from "@/lib/utils";
import { EmbeddingRebuildAsk } from "./EmbeddingRebuildAsk";
import { UsedForList, UsedForRowLine } from "./UsedForRows";
import { usedForCounts, usedForNote, usedForSummary } from "./usedForWords";

/**
 * An account's Used for panel on the Accounts page (routing experience,
 * section 05, frame 1): a row for each kind the runtime says it serves, with
 * how the use bills and a switch. Switching a use that can bill on asks once,
 * with the dialog every page shares; switching anything off writes at once,
 * except memory search where an index is built on the account's provider: the
 * runtime holds that switch, and the panel asks before it sends it again with
 * the rebuild confirmed. The panel writes through the page (`onSwitch`) and
 * draws what the runtime answers afterwards.
 */

/**
 * A line of text with a chevron straight after it, inside the same button: the chevron is kept with the last word, so
 * when the line wraps it follows that word and never sits alone on a line of its own.
 */
export function SummaryWithChevron({ text, open }: { text: string; open: boolean }) {
  const cut = text.lastIndexOf(" ");
  const head = cut >= 0 ? text.slice(0, cut + 1) : "";
  const tail = cut >= 0 ? text.slice(cut + 1) : text;
  return (
    <>
      {head}
      <span className="whitespace-nowrap">
        {tail}
        <ChevronDown
          aria-hidden="true"
          className={cn("ml-1 inline-block size-4 align-[-0.2em] transition-transform duration-200 motion-reduce:transition-none", open && "rotate-180")}
        />
      </span>
    </>
  );
}

export interface AccountUsedForPanelProps {
  answer: UsedForAnswer;
  /** The account as the page names it ("OpenAI API key"). */
  accountName: string;
  /** Who bills for a use that can ("OpenAI"). */
  biller: string;
  /** Names an account the runtime says covers a kind ("ChatGPT"). */
  nameOf: (profileId: string) => string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Writes one kind's place; the page reads the runtime's answer back. Resolves
   * with the memory indexes the runtime asks about when it held the switch, else null.
   */
  onSwitch: (kind: RoutingKind, place: AccountPlace, confirmed?: readonly IndexAtStake[]) => Promise<IndexAtStake[] | null>;
  disabled?: boolean;
  /** The closed line, where it is not the account's own summary: in a group, how this account differs from the group's. */
  closedSummary?: string;
}

export function AccountUsedForPanel({
  answer,
  accountName,
  biller,
  nameOf,
  open,
  onOpenChange,
  onSwitch,
  disabled,
  closedSummary,
}: AccountUsedForPanelProps) {
  // The switch the operator just moved, shown where they moved it while it writes; then the runtime's answer.
  const [pending, setPending] = useState<{ kind: RoutingKind; on: boolean } | null>(null);
  const [asking, setAsking] = useState<UsedForRow | null>(null);
  // Memory search held by the runtime: the indexes it would leave, asked about before the switch is sent again.
  const [rebuildAsk, setRebuildAsk] = useState<{ kind: RoutingKind; indexes: IndexAtStake[] } | null>(null);
  const rows = answer.rows;
  if (rows.length === 0) return null;
  const bodyId = `used-for-${answer.profileId}`;

  const write = async (kind: RoutingKind, place: AccountPlace, confirmed?: readonly IndexAtStake[]) => {
    setPending({ kind, on: place === "routable" });
    try {
      const held = await onSwitch(kind, place, confirmed);
      if (held) setRebuildAsk({ kind, indexes: held });
    } finally {
      setPending(null);
    }
  };

  const change = (row: UsedForRow, on: boolean) => {
    if (on && row.canBill) {
      setAsking(row);
      return;
    }
    void write(row.kind, on ? "routable" : "not_routable");
  };

  const askingLabel = asking ? ROUTING_KIND_LABELS[asking.kind] : "";
  return (
    <div data-used-for={answer.profileId} className="text-xs">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => onOpenChange(!open)}
        className="-mx-2 block w-[calc(100%+1rem)] rounded-lg px-2 py-1.5 text-left text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
      >
        {/* The chevron is part of the line, right after its last word, and the same click target. */}
        <SummaryWithChevron
          text={open ? `Used for ${usedForCounts(rows)}` : (closedSummary ?? usedForSummary(rows))}
          open={open}
        />
      </button>
      {open ? (
        <div id={bodyId}>
          <UsedForList label={`What ${accountName} is used for`}>
            {rows.map((row) => (
              <UsedForRowLine
                key={row.kind}
                row={row}
                on={pending?.kind === row.kind ? pending.on : row.routable}
                note={usedForNote(row, pending?.kind === row.kind ? pending.on : row.routable, nameOf)}
                accountName={accountName}
                disabled={disabled || pending !== null}
                onChange={(on) => change(row, on)}
              />
            ))}
          </UsedForList>
        </div>
      ) : null}
      {asking ? (
        <BillingConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setAsking(null);
          }}
          biller={biller}
          // The runtime said it can bill; a phrase that disagrees still asks, as the one that bills per use.
          phrase={asking.phrase === "plan_can_cost_extra" ? "plan_can_cost_extra" : "pay_per_use"}
          uses={[{ label: `${askingLabel}, on ${accountName}` }]}
          confirmLabel={`Use for ${askingLabel.toLowerCase()}`}
          onConfirm={() => {
            const row = asking;
            setAsking(null);
            void write(row.kind, "routable");
          }}
        />
      ) : null}
      <EmbeddingRebuildAsk
        open={rebuildAsk !== null}
        accountName={accountName}
        indexes={rebuildAsk?.indexes ?? []}
        onAnswer={(yes) => {
          const asked = rebuildAsk;
          setRebuildAsk(null);
          if (yes && asked) void write(asked.kind, "not_routable", asked.indexes);
        }}
      />
    </div>
  );
}
