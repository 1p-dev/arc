/**
 * The divider a harness chat draws when its model or effort changes, as an Arc chat's does: the transcript records
 * Arc's embedded runner writes at run time (`model-snapshot` and `thinking-snapshot`, `agents/pi-embedded-runner/google.ts`),
 * which the chat's readers draw as the squiggly line (`gateway/session-utils.fs.ts`, `gateway/chat-history-index.ts`).
 *
 * A harness turn writes them before its first reply row, when the model or effort it runs on differs from the
 * transcript's last record of it (`acp-turn-writer.ts`). So every way of changing them draws one line, where the change
 * took effect: the picker, a typed `/model` or `/think`, an agent's change, a start with a model or effort, and a new
 * default on the agent. The first turn's record is the one later changes are drawn against: a reader draws a record
 * only after an earlier one of its kind, so that one draws nothing itself.
 */

import type { ModelInitiatedBy } from "../config/sessions/types.js";
import { MODEL_SNAPSHOT_CUSTOM_TYPE, THINKING_SNAPSHOT_CUSTOM_TYPE } from "../sessions/transcript-records.js";

export type TurnSnapshot = { customType: string; data: Record<string, unknown> };

type Entry = { type?: unknown; customType?: unknown; data?: unknown; provider?: unknown; modelId?: unknown };

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** The transcript's last record of the model, by `provider/model`, as the runner reads it (a native one counts). */
function lastModel(entries: readonly unknown[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as Entry | undefined;
    const fields =
      entry?.type === "model_change"
        ? entry
        : entry?.type === "custom" && entry.customType === MODEL_SNAPSHOT_CUSTOM_TYPE
          ? (entry.data as Entry | undefined)
          : undefined;
    if (fields) {
      return `${text(fields.provider) ?? ""}/${text(fields.modelId) ?? ""}`;
    }
  }
  return undefined;
}

/** The transcript's last record of the effort. */
function lastEffort(entries: readonly unknown[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as (Entry & { thinkingLevel?: unknown }) | undefined;
    if (entry?.type === "thinking_level_change") {
      return text(entry.thinkingLevel);
    }
    if (entry?.type === "custom" && entry.customType === THINKING_SNAPSHOT_CUSTOM_TYPE) {
      return text((entry.data as { thinkingLevel?: unknown } | undefined)?.thinkingLevel);
    }
  }
  return undefined;
}

/**
 * The records a turn writes before its first reply: one for the model when it is not the last recorded, and one for
 * the effort when the turn runs at one that is not. In that order, so the model's line names the effort beside it and
 * draws the one line for both. `initiatedBy` says an agent chose the model, as the runner's record says it.
 */
export function harnessTurnSnapshots(
  entries: readonly unknown[],
  turn: { provider: string; model: string; effort?: string; initiatedBy?: ModelInitiatedBy },
  now: number = Date.now(),
): TurnSnapshot[] {
  const snapshots: TurnSnapshot[] = [];
  if (lastModel(entries) !== `${turn.provider}/${turn.model}`) {
    snapshots.push({
      customType: MODEL_SNAPSHOT_CUSTOM_TYPE,
      data: {
        timestamp: now,
        provider: turn.provider,
        modelId: turn.model,
        ...(turn.initiatedBy ? { initiatedBy: turn.initiatedBy } : {}),
      },
    });
  }
  if (turn.effort && lastEffort(entries) !== turn.effort) {
    snapshots.push({ customType: THINKING_SNAPSHOT_CUSTOM_TYPE, data: { timestamp: now, thinkingLevel: turn.effort } });
  }
  return snapshots;
}
