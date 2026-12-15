/** A footer of a turn, summed over the reply that draws it and the replies with nothing to read folded into it. */
import type { AssistantUsageAccounting, AssistantUsageBuckets } from "@/lib/message-converter";
import { replyFooterModel } from "@/lib/reply-model";
import { mergeAssistantUsage } from "./merge-usage";
import type { LayoutRow, TurnFooter, TurnReminder } from "./types";

function modelOf(row: LayoutRow): string | undefined {
  const meta = row.metadata?.custom ?? {};
  return replyFooterModel(
    typeof meta.provider === "string" ? meta.provider : undefined,
    typeof meta.model === "string" ? meta.model : undefined,
  );
}

/**
 * The replies' steps, models and usage, as one footer drawn by `rowId` and naming that reply's own time (plus `firstAt`
 * and `lastAt` for collapsed silent-turn ranges). The usage sums the way the reply merge sums it. The running total
 * since the last compaction is already cumulative in each reply, so the newest one wins.
 */
export function sumTurnFooter(
  replies: readonly LayoutRow[],
  rowId: string,
  options?: { bare?: boolean; reminders?: readonly TurnReminder[] },
): TurnFooter {
  let usage: AssistantUsageBuckets | undefined;
  let usageAccounting: AssistantUsageAccounting | undefined;
  let steps = 0;
  let firstAt: LayoutRow["createdAt"];
  let lastAt: LayoutRow["createdAt"];
  const models: string[] = [];
  for (const reply of replies) {
    const meta = reply.metadata?.custom ?? {};
    usage = mergeAssistantUsage(usage, meta.usage as AssistantUsageBuckets | undefined);
    usageAccounting = (meta.usageAccounting as AssistantUsageAccounting | undefined) ?? usageAccounting;
    steps += reply.stepCount ?? 0;
    if (reply.createdAt != null) {
      if (firstAt == null) firstAt = reply.createdAt;
      lastAt = reply.createdAt;
    }
    const model = modelOf(reply);
    if (model && !models.includes(model)) models.push(model);
  }
  // For a reply with words, its own model is named last; for a collapsed bare group, the newest reply's model is last.
  const owner = replies.find((reply) => reply.id === rowId);
  const newest = replies[replies.length - 1];
  const primary = options?.bare ? newest : owner;
  const named = primary ? modelOf(primary) : undefined;
  if (named) models.push(...models.splice(models.indexOf(named), 1));
  const reminders = options?.reminders && options.reminders.length > 0 ? [...options.reminders] : undefined;
  return {
    rowId,
    pieceIds: replies.map((reply) => reply.id),
    at: owner?.createdAt ?? newest?.createdAt,
    ...(firstAt != null ? { firstAt } : {}),
    ...(lastAt != null ? { lastAt } : {}),
    steps,
    models,
    ...(usage ? { usage } : {}),
    ...(usageAccounting ? { usageAccounting } : {}),
    ...(reminders ? { reminders } : {}),
  };
}
