import { useState } from "react";
import { ChevronDown, Power } from "lucide-react";
import { MODEL_LIST_CONTAINER, MODEL_ROW_DIVIDER } from "@/components/model-row-surface";
import { ProviderLogo } from "@/components/ProviderLogo";
import { ROUTING_COPY, purposeInSentence } from "@/components/routing-list/copy";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { PurposeListRow } from "@/gateway/modelPurposesApi";
import { cn } from "@/lib/utils";
import { listRowProviderTitle } from "./purposes";

/**
 * The foot of a kind's page: the models turned off for this kind (the row
 * options' Turn off, `KindRowOptions`), in neither list, so they no longer
 * crowd "Only when you pick it". Collapsed until opened, and drawn only when
 * there is one. **Turn back on** returns a model to where it was before it
 * was turned off: the switch it had then (the row's `offFrom`), or none, so it
 * follows its account again. When that restores an allow on a model that can
 * add to a bill, the page asks once first.
 */
export function TurnedOffRows({
  rows,
  use,
  onTurnBackOn,
  disabled,
}: {
  rows: readonly PurposeListRow[];
  /** What the kind is used for, as the pages name it: "Making images". */
  use: string;
  onTurnBackOn: (row: PurposeListRow) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (rows.length === 0) return null;
  const inSentence = purposeInSentence(use);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="space-y-2" data-turned-off>
      <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-lg text-sm font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11">
        <ChevronDown
          aria-hidden="true"
          className="size-4 text-muted-foreground transition-transform duration-200 group-data-[state=open]:rotate-180 motion-reduce:transition-none"
        />
        <span>
          {ROUTING_COPY.turnedOffHeading}{" "}
          <span className="font-normal tabular-nums text-muted-foreground" data-turned-off-count>
            ({rows.length})
          </span>
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2">
        <p className="text-xs text-muted-foreground">
          Never used for {inSentence}, even when picked. Turning one back on puts it back where it was.
        </p>
        <div role="list" aria-label={`${ROUTING_COPY.turnedOffHeading} for ${inSentence}`} className={MODEL_LIST_CONTAINER}>
          {rows.map((row) => {
            const title = listRowProviderTitle(row);
            return (
              <div
                key={row.key}
                role="listitem"
                data-turned-off-row={row.key}
                className={cn("flex flex-wrap items-center gap-x-2.5 gap-y-1.5 px-3 py-2.5", MODEL_ROW_DIVIDER)}
              >
                <ProviderLogo
                  providerId={row.provider}
                  name={row.name}
                  className="size-9 rounded-lg border border-border opacity-60"
                />
                <div className="min-w-[min(100%,11rem)] flex-1">
                  <p className="truncate text-sm font-medium text-muted-foreground">{row.name}</p>
                  {title !== row.name ? <p className="truncate text-xs text-muted-foreground">{title}</p> : null}
                </div>
                <button
                  type="button"
                  onClick={() => onTurnBackOn(row)}
                  disabled={disabled}
                  aria-label={`${ROUTING_COPY.turnBackOn}: ${row.name}`}
                  className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-full bg-muted px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 [@media(pointer:coarse)]:min-h-11"
                >
                  <Power aria-hidden="true" className="size-3.5" />
                  {ROUTING_COPY.turnBackOn}
                </button>
              </div>
            );
          })}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
