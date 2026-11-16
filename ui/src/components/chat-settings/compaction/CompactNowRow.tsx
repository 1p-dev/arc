import { cn } from "@/lib/utils";
import { progressText } from "./compact-now";
import { CompactNowButton } from "./CompactNowButton";
import type { CompactPhase } from "./useCompactNow";

/**
 * The top of the tab: what "Compact now" does and the button, the tab's action, then a line that says how a
 * compaction is going, whoever started it, and how a press of the button ended. A read-only chat has no button and
 * keeps only that line. The line is always on the page, so a change of its words is announced; it takes no room
 * while it is empty, and the row takes none when it holds nothing to show.
 */
export function CompactNowRow({
  readOnly,
  phase,
  notice,
  onPress,
}: {
  readOnly: boolean;
  phase: CompactPhase;
  notice: string | null;
  onPress: () => void;
}) {
  const said = (phase === "idle" ? null : progressText(phase)) ?? notice;
  return (
    <div data-compact-now className={cn((!readOnly || said) && "mb-8")}>
      {readOnly ? null : (
        <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <p className="max-w-xl text-sm text-muted-foreground">
            Replace this chat's older conversation with a summary now, without waiting for it to fill.
          </p>
          <CompactNowButton busy={phase !== "idle"} onPress={onPress} />
        </div>
      )}
      <p
        role="status"
        data-compact-now-status
        className={cn("text-xs leading-[18px] text-muted-foreground", said && !readOnly && "mt-2")}
      >
        {said}
      </p>
    </div>
  );
}
