import type { ReactNode } from "react";
import { Switch } from "@/components/ui/switch";
import { BillingChip } from "@/components/routing-list/BillingChip";
import type { UsedForRow } from "@/gateway/accountUsedFor";
import { ROUTING_KIND_LABELS } from "@/lib/provider-kinds";

/**
 * One kind an account serves, as the Used for panel and the last step of
 * adding it both draw it (routing experience, frames 1 and 2): the kind, what
 * its switch means, how the use bills, and the switch (no link to the kind's page:
 * Frank, 2026-11-14, the Order link can go). On a phone the kind and its switch share the first line and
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

export interface UsedForRowLineProps {
  /**
   * A routing kind's row; a memory account's one use passes its own kind and `label`, and so does the one use of an
   * account that serves a single harness ("Use Antigravity", `MachineSignInFooter`).
   */
  row: Pick<UsedForRow, "phrase"> & { kind: UsedForRow["kind"] | "memory" | "harness" };
  /** The use's name, where it is not a routing kind's ("Memory", "Use Antigravity"). */
  label?: string;
  /** Where the switch stands: the row's place on a page, the person's choice in the last step. */
  on?: boolean;
  /** Names the switch for assistive technology with the account ("OpenAI API key"). */
  accountName: string;
  /** Without it the row has no switch: a use the last step's two buttons decide (a memory account's one use). */
  onChange?: (on: boolean) => void;
  disabled?: boolean;
  /** The quiet line under the kind (`usedForNote`): where it comes in the order, or why it is off. */
  note: string;
  /** A second quiet line, under the note and its billing chip: what the switch means past Arc's own chats. */
  more?: string;
}

export function UsedForRowLine({ row, label: ownLabel, on, accountName, onChange, disabled, note, more }: UsedForRowLineProps) {
  const label = ownLabel ?? (row.kind === "memory" ? "Memory" : row.kind === "harness" ? "Harness" : ROUTING_KIND_LABELS[row.kind]);
  // Container variants are spelled whole: Tailwind builds only the classes it finds written out.
  return (
    <li
      data-used-for-kind={row.kind}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2 [@container_usedfor_(min-width:30rem)]:grid-cols-[9rem_minmax(0,1fr)_auto]"
    >
      <span className="col-start-1 row-start-1 min-w-0 truncate text-sm font-medium text-foreground">{label}</span>
      {onChange ? (
        <Switch
          checked={on === true}
          disabled={disabled}
          onCheckedChange={onChange}
          aria-label={`${label}: use ${accountName} automatically`}
          className="relative col-start-2 row-start-1 justify-self-end before:absolute before:-inset-x-1 before:-inset-y-2.5 before:content-[''] [@container_usedfor_(min-width:30rem)]:col-start-3"
        />
      ) : null}
      <div
        className="col-span-2 row-start-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground [@container_usedfor_(min-width:30rem)]:col-span-1 [@container_usedfor_(min-width:30rem)]:col-start-2 [@container_usedfor_(min-width:30rem)]:row-start-1"
      >
        <span className="min-w-0 flex-1 basis-40" data-used-for-note>
          {note}
        </span>
        <BillingChip phrase={row.phrase} />
        {more ? (
          <span className="basis-full" data-used-for-more>
            {more}
          </span>
        ) : null}
      </div>
    </li>
  );
}
