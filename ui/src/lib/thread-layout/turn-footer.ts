/** The one footer of a turn, summed over its replies. */
import type { AssistantUsageAccounting, AssistantUsageBuckets } from "@/lib/message-converter";
import { replyFooterModel } from "@/lib/reply-model";
import { mergeAssistantUsage } from "./merge-usage";
import type { LayoutRow, TurnFooter } from "./types";

function modelOf(row: LayoutRow): string | undefined {
  const meta = row.metadata?.custom ?? {};
  return replyFooterModel(
    typeof meta.provider === "string" ? meta.provider : undefined,
    typeof meta.model === "string" ? meta.model : undefined,
  );
}

/**
 * The replies' time, steps, models and usage, as one footer drawn by `rowId`. The usage sums the way the reply merge
 * sums it. The running total since the last compaction is already cumulative in each reply, so the newest one wins.
 */
export function sumTurnFooter(replies: readonly LayoutRow[], rowId: string): TurnFooter {
  let usage: AssistantUsageBuckets | undefined;
  let usageAccounting: AssistantUsageAccounting | undefined;
  let steps = 0;
  const models: string[] = [];
  for (const reply of replies) {
    const meta = reply.metadata?.custom ?? {};
    usage = mergeAssistantUsage(usage, meta.usage as AssistantUsageBuckets | undefined);
    usageAccounting = (meta.usageAccounting as AssistantUsageAccounting | undefined) ?? usageAccounting;
    steps += reply.stepCount ?? 0;
    const model = modelOf(reply);
    if (model && !models.includes(model)) models.push(model);
  }
  // The model that answered last is the one the footer names; the others are the ones before it.
  const last = replies.length > 0 ? modelOf(replies[replies.length - 1]) : undefined;
  if (last) models.push(...models.splice(models.indexOf(last), 1));
  return {
    rowId,
    pieceIds: replies.map((reply) => reply.id),
    firstAt: replies[0]?.createdAt,
    lastAt: replies[replies.length - 1]?.createdAt,
    steps,
    models,
    ...(usage ? { usage } : {}),
    ...(usageAccounting ? { usageAccounting } : {}),
  };
}
