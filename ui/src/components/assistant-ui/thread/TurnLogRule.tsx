import { Bell } from "lucide-react";
import type { AssistantUsageBuckets } from "@/lib/message-converter";
import type { TurnReminder } from "@/lib/thread-layout";
import { MessageTime } from "./message-parts";
import { formatTokenCount } from "./utils";

/** Quiet reminder rows for agent-set timer callbacks folded into a turn or silent-turn group. */
export function TurnReminderRows({ reminders }: { reminders: readonly TurnReminder[] }) {
  if (reminders.length === 0) return null;
  return (
    <>
      {reminders.map((reminder) => (
        <div
          key={reminder.id}
          data-turn-log-reminder
          className="flex items-center gap-1.5 py-0.5 text-xs text-muted-foreground"
        >
          <Bell className="h-3 w-3 shrink-0 text-muted-foreground/70" aria-hidden="true" />
          <span className="min-w-0 truncate">{reminder.label}</span>
          {reminder.at != null ? (
            <>
              <span aria-hidden="true" className="text-muted-foreground/60">·</span>
              <span className="shrink-0 tabular-nums text-[11px]">
                <MessageTime date={new Date(reminder.at)} />
              </span>
            </>
          ) : null}
        </div>
      ))}
    </>
  );
}

/** A thin rule between two replies' steps in a turn's log, with any reminders that woke the turn, its time and what it cost. */
export function TurnLogRule({
  at,
  usage,
  reminders,
}: {
  at: Date | string | number | null | undefined;
  usage?: AssistantUsageBuckets;
  reminders?: readonly TurnReminder[];
}) {
  const paidInput = (usage?.input ?? 0) + (usage?.cacheWrite ?? 0);
  const output = usage?.output ?? 0;
  const spent = paidInput > 0 || output > 0;
  const hasReminders = (reminders?.length ?? 0) > 0;
  if (!at && !spent && !hasReminders) return <hr className="my-2 border-0 border-t border-border/50 first:hidden" />;
  return (
    <div
      data-turn-log-rule
      className="mt-2 mb-1 border-t border-border/50 pt-1.5 text-[11px] text-muted-foreground tabular-nums first:mt-0 first:border-t-0 first:pt-0"
    >
      {hasReminders ? <TurnReminderRows reminders={reminders!} /> : null}
      {at || spent ? (
        <div className="flex items-center gap-1.5">
          {at ? <MessageTime date={new Date(at)} /> : null}
          {at && spent ? <span aria-hidden="true">·</span> : null}
          {spent ? (
            <span>
              {formatTokenCount(paidInput)} in · {formatTokenCount(output)} out
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
