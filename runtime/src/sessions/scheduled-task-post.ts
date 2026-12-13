import type { AgentMessage } from "@earendil-works/pi-agent-core";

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
 * projected as labelled user-role context (never system-role, never the
 * assistant's own prior reply) because an isolated job may quote external
 * content, while the on-disk assistant row stays untouched for the UI.
 *
 * The `playerOne` prefix is the on-disk transcript-metadata vocabulary
 * (`playerOneSystem`, `playerOneAppendedWithoutRun`).
 */
export const SCHEDULED_TASK_POST_FIELD = "playerOneScheduledTask";

export type ScheduledTaskPostRecord = {
  jobId?: string;
  jobName?: string;
  runAtMs?: number;
  status?: string;
};

function cleanString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** True when `message` is a row a scheduled task posted into its chat. */
export function isScheduledTaskPost(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }
  const mark = (message as Record<string, unknown>)[SCHEDULED_TASK_POST_FIELD];
  return Boolean(mark) && typeof mark === "object" && !Array.isArray(mark);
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

function withHeader(content: unknown, header: string): unknown[] {
  const blocks = Array.isArray(content)
    ? [...content]
    : typeof content === "string"
      ? [{ type: "text", text: content }]
      : [];
  const textIndex = blocks.findIndex(
    (block) =>
      !!block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  );
  if (textIndex === -1) {
    return [{ type: "text", text: header }, ...blocks];
  }
  const block = blocks[textIndex] as { text: string };
  blocks[textIndex] = { ...block, text: `${header}\n${block.text}` };
  return blocks;
}

/**
 * The model's copy of scheduled-task posts delivered into a chat (`delivery.mode: "chat"`).
 *
 * Runs on history before turn validation, mirroring `prepareRemoteLiveVoiceMessagesForModel`:
 * converts `playerOneScheduledTask` assistant rows into labelled `role: "user"` context
 * (never stamped as system context, so Anthropic system-role promotion does not elevate
 * external content the job may have quoted). Persisted transcript rows and UI display are
 * untouched. A history with no scheduled-task posts is returned as the same array.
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
      next.content = withHeader(raw.content, scheduledTaskPostHeader(record));
    }
    out ??= messages.slice();
    out[index] = next as unknown as AgentMessage;
  }
  return out ?? messages;
}
