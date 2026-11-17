import { CHIP_BASE, CHIP_NEUTRAL } from "@/components/chat/model-picker/pickerStyles";
import { cn } from "@/lib/utils";

/** The label of the kind a memory space is kept as ("Fold Community", "Fold"): the provider's own name, never worded here. */
export function SpaceKindChip({ kind, className }: { kind: string; className?: string }) {
  return (
    <span className={cn(CHIP_BASE, CHIP_NEUTRAL, "shrink-0", className)} data-space-kind={kind}>
      {kind}
    </span>
  );
}
