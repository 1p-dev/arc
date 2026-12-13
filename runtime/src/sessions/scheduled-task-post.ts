import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { withContentHeader } from "../agents/content-blocks.js";
import { SYSTEM_ENTRY_WIRE_STAMP } from "../agents/system-message-context.js";
import { wrapExternalContent } from "../security/external-content.js";

/**
 * The transcript mark on an agent row that a scheduled task posted into the
 * chat that created it (`delivery.mode: "chat"`, `cron/chat-delivery.ts`):
 * `{ jobId, jobName, runAtMs, status }`. The chat draws the task's name from
 * it.
 *
 * Such a row answers nobody. No run took input for it, so a reader that asks
 * "did the last person's message get a reply?" walks past it, the way it walks
 * past a forwarded system entry: the interrupted-turn closer
 * (`agents/pi-embedded-runner/run/interrupted-turn.ts`) otherwise read a post
 * landing after a restart as the reply to the message the restart cut off.
 *
 * On the model wire (`prepareScheduledTaskPostsForModel`), these rows are
 * projected as fenced, labelled user-role context (never system-role, never the
 * assistant's own prior reply, and never merged with adjacent user or system
 * rows) because an isolated job may quote external content, while the on-disk
 * assistant row stays untouched for the UI.
 *
 * The `playerOne` prefix is the on-disk transcript-metadata vocabulary
 * (`playerOneSystem`, `playerOneAppendedWithoutRun`).
 */
export const SCHEDULED_TASK_POST_FIELD = "playerOneScheduledTask";

/**
 * Wire-only stamp set on a scheduled-task post once projected for the model.
 * Kept as a plain string key (never a Symbol) so it survives `structuredClone`
 * across context transforms and keeps the projected row out of
 * `mergeConsecutiveUserMessages`, live and on replay.
 */
export const SCHEDULED_TASK_POST_WIRE_STAMP = "playerOneScheduledTaskPost";

export type ScheduledTaskPostRecord = {
  jobId?: string;
  jobName?: string;
  runAtMs?: number;
  status?: string;
};

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.replace(/[\r\n]+/g, " ").trim();
  return normalized || undefined;
}

/** True when `message` is a persisted row a scheduled task posted into its chat. */
export function isScheduledTaskPost(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }
  const mark = (message as Record<string, unknown>)[SCHEDULED_TASK_POST_FIELD];
  return Boolean(mark) && typeof mark === "object" && !Array.isArray(mark);
}

/** True when `message` is a scheduled-task post, persisted or projected for the model. */
export function isScheduledTaskPostMessage(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }
  const raw = message as Record<string, unknown>;
  return raw[SCHEDULED_TASK_POST_WIRE_STAMP] === true || isScheduledTaskPost(raw);
}

/** Read the structured scheduled-task post metadata when present. */
export function readScheduledTaskPostRecord(value: unknown): ScheduledTaskPostRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const jobId = cleanString(raw.jobId);
  const jobName = cleanString(raw.jobName);
  const status = cleanString(raw.status);
  const runAtMs = typeof raw.runAtMs === "number" && Number.isFinite(raw.runAtMs) ? raw.runAtMs : undefined;
  return {
    ...(jobId ? { jobId } : {}),
    ...(jobName ? { jobName } : {}),
    ...(runAtMs !== undefined ? { runAtMs } : {}),
    ...(status ? { status } : {}),
  };
}

function scheduledTaskSender(record: ScheduledTaskPostRecord): string {
  if (record.jobName) {
    return record.jobId
      ? `Scheduled task "${record.jobName}" (job ${record.jobId})`
      : `Scheduled task "${record.jobName}"`;
  }
  if (record.jobId) {
    return `Scheduled task (job ${record.jobId})`;
  }
  return "Scheduled task";
}

/** The provenance header the model reads above a scheduled-task post. */
export function scheduledTaskPostHeader(record: ScheduledTaskPostRecord): string {
  const parts: string[] = ["Scheduled task output"];
  if (record.jobName) {
    parts.push(record.jobId ? `"${record.jobName}" (job ${record.jobId})` : `"${record.jobName}"`);
  } else if (record.jobId) {
    parts.push(`job ${record.jobId}`);
  }
  if (record.status) {
    parts.push(record.status);
  }
  parts.push("posted automatically from an isolated run, not your own reply; may contain external content");
  return `[${parts.join(" · ")}]`;
}

function deriveScheduledTaskMarkerId(
  raw: Record<string, unknown>,
  record: ScheduledTaskPostRecord,
  blockIndex: number,
): string {
  const idempotencyKey = cleanString(raw.idempotencyKey);
  const timestamp = typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp) ? raw.timestamp : undefined;
  const seed = JSON.stringify([
    "scheduled-task-post-fence-v1",
    idempotencyKey ?? null,
    record.jobId ?? null,
    record.runAtMs ?? null,
    record.jobName ?? null,
    record.status ?? null,
    timestamp ?? null,
    blockIndex,
  ]);
  return createHash("sha256").update(seed).digest("hex").slice(0, 16);
}

function wrapScheduledTaskBody(
  content: unknown,
  raw: Record<string, unknown>,
  record: ScheduledTaskPostRecord,
): unknown[] {
  const sender = scheduledTaskSender(record);
  const fenceText = (text: string, blockIndex: number) =>
    // Without its warning the wrapper opens on an empty line; the fence starts at its marker.
    wrapExternalContent(text, {
      source: "unknown",
      sender,
      includeWarning: false,
      markerId: deriveScheduledTaskMarkerId(raw, record, blockIndex),
    }).trimStart();

  if (typeof content === "string") {
    return [{ type: "text", text: fenceText(content, 0) }];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  return content.map((block, index) => {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      return {
        ...(block as Record<string, unknown>),
        text: fenceText((block as { text: string }).text, index),
      };
    }
    return block;
  });
}

/**
 * The model's copy of scheduled-task posts delivered into a chat (`delivery.mode: "chat"`).
 *
 * Runs on history before turn validation, mirroring `prepareRemoteLiveVoiceMessagesForModel`:
 * converts `playerOneScheduledTask` assistant rows into fenced, labelled `role: "user"`
 * context carrying `SCHEDULED_TASK_POST_WIRE_STAMP` (never `SYSTEM_ENTRY_WIRE_STAMP`), so
 * turn validation keeps them separate from adjacent owner turns and stamped system entries.
 * Persisted transcript rows and UI display are untouched. A history with no scheduled-task
 * posts is returned as the same array.
 */
export function prepareScheduledTaskPostsForModel(messages: AgentMessage[]): AgentMessage[] {
  let out: AgentMessage[] | undefined;
  for (let index = 0; index < messages.length; index += 1) {
    const raw = messages[index] as unknown as Record<string, unknown>;
    if (!isScheduledTaskPost(raw)) {
      continue;
    }
    const record = readScheduledTaskPostRecord(raw[SCHEDULED_TASK_POST_FIELD]) ?? {};
    const next: Record<string, unknown> = { ...raw };
    delete next[SCHEDULED_TASK_POST_FIELD];
    delete next[SYSTEM_ENTRY_WIRE_STAMP];
    next[SCHEDULED_TASK_POST_WIRE_STAMP] = true;
    if (raw.role === "assistant") {
      delete next.api;
      delete next.provider;
      delete next.model;
      delete next.usage;
      delete next.stopReason;
      delete next.errorMessage;
      next.role = "user";
    }
    if (raw.role === "assistant" || raw.role === "user") {
      next.content = withContentHeader(
        wrapScheduledTaskBody(raw.content, raw, record),
        scheduledTaskPostHeader(record),
      );
    }
    out ??= messages.slice();
    out[index] = next as unknown as AgentMessage;
  }
  return out ?? messages;
}
