import { Check, Loader2, RotateCcw } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

/**
 * The bar a settings editor shows once it holds a change: **Apply** saves it and **Discard** goes back to what is
 * saved. Drawn only while there is something to apply, so a clean editor has no bar. The model routing editor
 * (`ModelRoutingEditor`) and a harness agent's sections (`pages/agents/harness`) share it, so a change is applied the
 * same way everywhere. `note` is one quiet line at the bar's left, for what applying does that the buttons do not say
 * ("Saving restarts its open sessions at their next message.").
 */
export function ApplyDiscardBar({
  onApply,
  onDiscard,
  saving = false,
  note,
}: {
  onApply: () => void;
  onDiscard: () => void;
  saving?: boolean;
  note?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2" data-apply-bar="true">
      {note ? <p className="mr-auto min-w-0 text-xs text-muted-foreground">{note}</p> : null}
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" className="h-8 gap-1.5 text-xs" onClick={onApply} disabled={saving}>
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Check className="h-3.5 w-3.5" aria-hidden="true" />}
          Apply
        </Button>
        <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 text-xs" onClick={onDiscard} disabled={saving}>
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          Discard
        </Button>
      </div>
    </div>
  );
}
