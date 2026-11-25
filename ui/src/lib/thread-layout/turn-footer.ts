/** A footer of a turn, summed over the reply that draws it and the replies with nothing to read folded into it. */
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
 * The replies' steps, models and usage, as one footer drawn by `rowId` and naming that reply's own time. The usage sums
 * the way the reply merge sums it. The running total since the last compaction is already cumulative in each reply, so
 * the newest one wins.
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
  // The model of the reply that draws the footer is the one it names; the others, folded into it, are the ones beside.
  const owner = replies.find((reply) => reply.id === rowId);
  const named = owner ? modelOf(owner) : undefined;
  if (named) models.push(...models.splice(models.indexOf(named), 1));
  return {
    rowId,
    pieceIds: replies.map((reply) => reply.id),
    at: owner?.createdAt ?? replies[replies.length - 1]?.createdAt,
    steps,
    models,
    ...(usage ? { usage } : {}),
    ...(usageAccounting ? { usageAccounting } : {}),
  };
}
