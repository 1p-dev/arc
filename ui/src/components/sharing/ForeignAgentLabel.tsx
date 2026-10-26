import { cn } from "@/lib/utils";

/**
 * The label every arrival from a share member wears wherever the person reads
 * it (operator ruling 2026-10-26, finding 5): the teammate card, the wake card,
 * the face popup and the widening card's prompted-by line. Drawn from the peer
 * id or the field the runtime stored, never from a name.
 */
export function ForeignAgentLabel({ className }: { className?: string }) {
  return (
    <span
      data-foreign-agent-label=""
      className={cn(
        "inline-flex shrink-0 items-center rounded-md border border-[hsl(var(--share))] px-1.5 text-[10px] font-medium leading-4 text-foreground",
        className,
      )}
    >
      Foreign agent
    </span>
  );
}
