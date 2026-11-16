import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The page header's Refresh on a Communications page: the toolbar's h-8 with a
 * 44 px press on a touch screen, as the header's filter has, and its icon
 * turning while a read is out. The label stays "Refresh" so the button does
 * not change width under the pointer.
 */
export function PageRefreshButton({ refreshing, disabled, onRefresh }: { refreshing: boolean; disabled?: boolean; onRefresh: () => void }) {
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="relative h-8 shrink-0 gap-1.5 px-3 text-xs"
      disabled={disabled || refreshing}
      onClick={onRefresh}
    >
      <span aria-hidden="true" className="absolute inset-x-0 -inset-y-1.5 hidden [@media(pointer:coarse)]:block" />
      <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin")} aria-hidden="true" />
      Refresh
    </Button>
  );
}
