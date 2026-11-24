import type { AssistantUsageBuckets } from "@/lib/message-converter";
import { MessageTime } from "./message-parts";
import { formatTokenCount } from "./utils";

/** A thin rule between two replies' steps in a turn's log, with the reply's time and what it cost. */
export function TurnLogRule({ at, usage }: { at: Date | string | number | null | undefined; usage?: AssistantUsageBuckets }) {
  const paidInput = (usage?.input ?? 0) + (usage?.cacheWrite ?? 0);
  const output = usage?.output ?? 0;
  const spent = paidInput > 0 || output > 0;
  if (!at && !spent) return <hr className="my-2 border-0 border-t border-border/50 first:hidden" />;
  return (
    <div
      data-turn-log-rule
      className="mt-2 mb-1 flex items-center gap-1.5 border-t border-border/50 pt-1.5 text-[11px] text-muted-foreground tabular-nums first:mt-0 first:border-t-0 first:pt-0"
    >
      {at ? <MessageTime date={new Date(at)} /> : null}
      {at && spent ? <span aria-hidden="true">·</span> : null}
      {spent ? (
        <span>
          {formatTokenCount(paidInput)} in · {formatTokenCount(output)} out
        </span>
      ) : null}
    </div>
  );
}
