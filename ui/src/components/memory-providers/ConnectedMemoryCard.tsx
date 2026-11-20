import { TriangleAlert } from "lucide-react";
import { CHIP_BASE, CHIP_NEUTRAL, CHIP_WARN } from "@/components/chat/model-picker/pickerStyles";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { Card } from "@/components/ui/card";
import type { ConnectedMemory } from "@/gateway/memoryAccountsApi";
import {
  MEMORY_ACCESS_WORDS,
  memoryKeptAt,
  memoryKindLabel,
  memoryUsedIn,
  repositoryBranchWords,
  repositoryKeptAt,
  repositoryName,
} from "@/lib/memory-providers";
import { cn } from "@/lib/utils";
import { SpaceKindChip } from "./SpaceKindChip";

/**
 * A memory connected from an account, as one entry of the Memories page's list,
 * in the grid and the card shape the instance's own Memory Spaces wear. It says
 * where the memory is kept and what it is, and opens its card (`ConnectedMemorySheet`)
 * where it is managed.
 */
export function ConnectedMemoryCard({
  memory,
  projectName,
  onOpen,
}: {
  memory: ConnectedMemory;
  projectName: (id: string) => string;
  onOpen: () => void;
}) {
  const used = memoryUsedIn(memory, projectName);
  return (
    <Card
      className="flex flex-col rounded-2xl border-border p-4 shadow-sm transition-all hover:border-primary/40 hover:shadow-md"
      data-connected-memory={memory.sourceId}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Open ${memory.name}`}
        className="block w-full rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold">{memory.name}</h3>
            <code className="block truncate text-[10px] text-muted-foreground">{memory.ref}</code>
          </div>
          <span className={cn(CHIP_BASE, CHIP_NEUTRAL, "shrink-0")}>{MEMORY_ACCESS_WORDS[memory.access]}</span>
        </div>
        {memory.repository ? (
          <p className="mt-3 truncate text-xs text-foreground" data-memory-repository={repositoryName(memory.repository)}>
            <code>{repositoryName(memory.repository)}</code>
            <span className="text-muted-foreground"> on {repositoryBranchWords(memory.repository)}</span>
          </p>
        ) : null}
        <p className="mt-3 line-clamp-4 min-h-16 text-xs leading-relaxed text-muted-foreground">
          {memory.repository ? repositoryKeptAt(memory.repository, memory) : memoryKeptAt(memory)}
        </p>
      </button>
      <div className="mb-3 mt-2 flex flex-wrap items-center gap-1.5">
        <SpaceKindChip kind={memoryKindLabel(memory)} />
        <BillingChip phrase={memory.bills} />
        {memory.held?.levelLabel ? <span className={cn(CHIP_BASE, CHIP_NEUTRAL)}>{memory.held.levelLabel}</span> : null}
        {memory.doubledBy?.length ? (
          <span className={cn(CHIP_BASE, CHIP_WARN)}>
            <TriangleAlert aria-hidden className="h-3 w-3" />
            Reached twice
          </span>
        ) : null}
      </div>
      <div className="mt-auto border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
        <div className="truncate" title={used}>
          Used in: {used}
        </div>
      </div>
    </Card>
  );
}
