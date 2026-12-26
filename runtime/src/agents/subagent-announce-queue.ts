import { createHash } from "node:crypto";
import { type QueueDropPolicy, type QueueMode } from "../auto-reply/reply/queue.js";
import { defaultRuntime } from "../runtime.js";
import { type MessageOrigin, moreOutsideOrigin } from "../sessions/message-origin.js";
import {
  mergeScheduledJobsCarriers,
  type ScheduledJobMakers,
  type ScheduledJobsStamp,
} from "../sessions/turn-scheduled-jobs.js";
import { type DeliveryContext, deliveryContextKey, normalizeDeliveryContext } from "../utils/delivery-context.js";
import {
  applyQueueRuntimeSettings,
  applyQueueDropPolicy,
  beginQueueDrain,
  buildCollectPrompt,
  clearQueueSummaryState,
  hasCrossChannelItems,
  previewQueueSummaryPrompt,
  waitForQueueDebounce,
} from "../utils/queue-helpers.js";
import { resolveQueueAnnounceId } from "./announce-idempotency.js";
import type { AgentInternalEvent } from "./internal-events.js";
import { isGatewayInvalidRequestRefusal } from "./tools/tool-refusal.js";

export type AnnounceQueueItem = {
  // Stable announce identity shared by direct + queued delivery paths.
  // Optional for backward compatibility with previously queued items.
  announceId?: string;
  prompt: string;
  summaryLine?: string;
  internalEvents?: AgentInternalEvent[];
  enqueuedAt: number;
  sessionKey: string;
  origin?: DeliveryContext;
  originKey?: string;
  sourceSessionKey?: string;
  sourceChannel?: string;
  sourceTool?: string;
  /** The origin the announce carries; null when it has none, absent on an item an older build queued. */
  sourceOrigin?: MessageOrigin | null;
  /** The scheduled jobs the announce carries beside its origin (`sessions/turn-scheduled-jobs.ts`); absent for none. */
  sourceScheduledJobs?: string[];
  /** And their maker stamps (`sessions/turn-scheduled-jobs.ts`). */
  sourceScheduledJobMakers?: ScheduledJobMakers;
  /** The chat may have it from a direct try, which only its own key can tell: it never goes in a collected message. */
  triedDirectly?: boolean;
};

/** The jobs a merged announce carries, under the item's own names. */
function sourceScheduledJobsOf(
  jobs: ScheduledJobsStamp,
): Pick<AnnounceQueueItem, "sourceScheduledJobs" | "sourceScheduledJobMakers"> {
  return { sourceScheduledJobs: jobs.scheduledJobs, sourceScheduledJobMakers: jobs.scheduledJobMakers };
}

/**
 * Pure. The origin one message made of several queued announces carries: the
 * most outside of theirs, none when any has none, and undefined (each read as
 * an older build's item is) when one was queued without the field.
 */
function mostOutsideSourceOrigin(items: readonly AnnounceQueueItem[]): MessageOrigin | null | undefined {
  if (items.length === 0 || items.some((item) => item.sourceOrigin === undefined)) {
    return undefined;
  }
  let merged: MessageOrigin | undefined;
  for (const item of items) {
    if (item.sourceOrigin === null || item.sourceOrigin === undefined) {
      return null;
    }
    merged = merged === undefined ? item.sourceOrigin : moreOutsideOrigin(merged, item.sourceOrigin);
  }
  return merged ?? null;
}

export type AnnounceQueueSettings = {
  mode: QueueMode;
  debounceMs?: number;
  cap?: number;
  dropPolicy?: QueueDropPolicy;
};

/** Tells the chat about a result no longer retried, and how many the cap dropped with no message left to say so. */
type AnnounceGiveUp = (item: AnnounceQueueItem, droppedCount: number) => Promise<void>;

/** A message on its way, with the results and the dropped ones it tells of. A repeat sends it exactly as it was built. */
type OutgoingAnnounce = {
  message: AnnounceQueueItem;
  items: AnnounceQueueItem[];
  dropped: { droppedCount: number; summaryLines: string[] };
};

/** Every message gets this many tries. After them a refusal is final, and any other error once the time is up too. */
const ANNOUNCE_MIN_TRIES = 3;
const ANNOUNCE_RETRY_WINDOW_MS = 30 * 60_000;

type AnnounceQueueState = {
  /** The results still waiting: the cap applies to these, never to the message on its way. */
  items: AnnounceQueueItem[];
  outgoing?: OutgoingAnnounce;
  /** Until the queue is empty, each result goes by itself: different routes, a direct try, or a failed joint message. */
  oneAtATime?: boolean;
  draining: boolean;
  lastEnqueuedAt: number;
  mode: QueueMode;
  debounceMs: number;
  cap: number;
  dropPolicy: QueueDropPolicy;
  droppedCount: number;
  summaryLines: string[];
  send: (item: AnnounceQueueItem) => Promise<void>;
  onGiveUp: AnnounceGiveUp;
  /** Failed tries of the outgoing message — drives exponential backoff and the limit on tries. */
  consecutiveFailures: number;
};

const ANNOUNCE_QUEUES = new Map<string, AnnounceQueueState>();

export function resetAnnounceQueuesForTests() {
  // Test isolation: other suites may leave a draining queue behind in the worker.
  // Clearing the map alone isn't enough because drain loops capture `queue` by reference.
  for (const queue of ANNOUNCE_QUEUES.values()) {
    queue.items.length = 0;
    queue.outgoing = undefined;
    queue.summaryLines.length = 0;
    queue.droppedCount = 0;
    queue.lastEnqueuedAt = 0;
  }
  ANNOUNCE_QUEUES.clear();
}

function getAnnounceQueue(
  key: string,
  settings: AnnounceQueueSettings,
  send: (item: AnnounceQueueItem) => Promise<void>,
  onGiveUp: AnnounceGiveUp,
) {
  const existing = ANNOUNCE_QUEUES.get(key);
  if (existing) {
    applyQueueRuntimeSettings({
      target: existing,
      settings,
    });
    existing.send = send;
    existing.onGiveUp = onGiveUp;
    return existing;
  }
  const created: AnnounceQueueState = {
    items: [],
    draining: false,
    lastEnqueuedAt: 0,
    mode: settings.mode,
    debounceMs: typeof settings.debounceMs === "number" ? Math.max(0, settings.debounceMs) : 1000,
    cap: typeof settings.cap === "number" && settings.cap > 0 ? Math.floor(settings.cap) : 20,
    dropPolicy: settings.dropPolicy ?? "summarize",
    droppedCount: 0,
    summaryLines: [],
    send,
    onGiveUp,
    consecutiveFailures: 0,
  };
  applyQueueRuntimeSettings({
    target: created,
    settings,
  });
  ANNOUNCE_QUEUES.set(key, created);
  return created;
}

function hasAnnounceCrossChannelItems(items: AnnounceQueueItem[]): boolean {
  return hasCrossChannelItems(items, (item) => {
    if (!item.origin) {
      return {};
    }
    if (!item.originKey) {
      return { cross: true };
    }
    return { key: item.originKey };
  });
}

function takeDropped(queue: AnnounceQueueState): OutgoingAnnounce["dropped"] {
  const dropped = { droppedCount: queue.droppedCount, summaryLines: queue.summaryLines };
  clearQueueSummaryState(queue);
  return dropped;
}

/** After a failed try: false to repeat the message, true when the queue goes on without it. */
function moveOnAfterFailure(key: string, queue: AnnounceQueueState, failed: OutgoingAnnounce, err: unknown): boolean {
  const { message, items, dropped } = failed;
  const final = isGatewayInvalidRequestRefusal(err) || Date.now() - message.enqueuedAt >= ANNOUNCE_RETRY_WINDOW_MS;
  if (!final || queue.consecutiveFailures < ANNOUNCE_MIN_TRIES) {
    return false;
  }
  queue.outgoing = undefined;
  if (items.length > 1) {
    queue.items.unshift(...items);
    queue.oneAtATime = true;
  }
  queue.droppedCount += dropped.droppedCount;
  queue.summaryLines.unshift(...dropped.summaryLines);
  if (items.length === 1) {
    // The next message tells of the dropped ones; with none left, the line does.
    const droppedCount = queue.items.length === 0 ? takeDropped(queue).droppedCount : 0;
    defaultRuntime.error?.(`announce queue gave up on a result for ${key}: ${String(err)}`);
    // Not awaited: the line may wait for the chat's running turn, and the next result does not.
    void queue.onGiveUp(message, droppedCount).catch((noteErr: unknown) => {
      defaultRuntime.error?.(`announce queue could not tell ${key} about a result it gave up on: ${String(noteErr)}`);
    });
  }
  return true;
}

function scheduleAnnounceDrain(key: string) {
  const queue = beginQueueDrain(ANNOUNCE_QUEUES, key);
  if (!queue) {
    return;
  }
  void (async () => {
    try {
      while (queue.outgoing || queue.items.length > 0) {
        await waitForQueueDebounce(queue);
        queue.oneAtATime ||=
          hasAnnounceCrossChannelItems(queue.items) || queue.items.some((item) => item.triedDirectly);
        if (!queue.outgoing && queue.mode === "collect" && !queue.oneAtATime) {
          const items = queue.items.slice();
          const summary = previewQueueSummaryPrompt({ state: queue, noun: "announce" });
          const prompt = buildCollectPrompt({
            title: "[Queued announce messages while agent was busy]",
            items,
            summary,
            renderItem: (item, idx) => `---\nQueued #${idx + 1}\n${item.prompt}`.trim(),
          });
          const internalEvents = items.flatMap((item) => item.internalEvents ?? []);
          const last = items.at(-1);
          if (!last) {
            break;
          }
          const ids = items.map(resolveQueueAnnounceId).join("\n");
          const message = {
            ...last,
            // A key of its own, so one result the gateway already has never vouches for the others.
            ...(items.length > 1 ? { announceId: `batch:${createHash("sha256").update(ids).digest("hex")}` } : {}),
            prompt,
            internalEvents: internalEvents.length > 0 ? internalEvents : last.internalEvents,
            // One message carrying every report: the most outside of their origins, and all their jobs.
            sourceOrigin: mostOutsideSourceOrigin(items),
            ...sourceScheduledJobsOf(
              mergeScheduledJobsCarriers(
                ...items.map((item) => ({
                  scheduledJobs: item.sourceScheduledJobs,
                  scheduledJobMakers: item.sourceScheduledJobMakers,
                })),
              ),
            ),
          };
          queue.outgoing = { message, items, dropped: takeDropped(queue) };
          queue.items.splice(0, items.length);
        }
        const next = queue.outgoing ? undefined : queue.items.shift();
        if (next) {
          const summary = previewQueueSummaryPrompt({ state: queue, noun: "announce" });
          const message = summary ? { ...next, prompt: `${summary}\n\n${next.prompt}` } : next;
          queue.outgoing = { message, items: [next], dropped: takeDropped(queue) };
        }
        if (queue.outgoing) {
          await queue.send(queue.outgoing.message);
        }
        queue.outgoing = undefined;
        queue.consecutiveFailures = 0;
      }
    } catch (err) {
      queue.consecutiveFailures++;
      if (queue.outgoing && moveOnAfterFailure(key, queue, queue.outgoing, err)) {
        queue.consecutiveFailures = 0;
        return;
      }
      // Exponential backoff on consecutive failures: 2s, 4s, 8s, ... capped at 60s.
      const errorBackoffMs = Math.min(1000 * Math.pow(2, queue.consecutiveFailures), 60_000);
      const retryDelayMs = Math.max(errorBackoffMs, queue.debounceMs);
      queue.lastEnqueuedAt = Date.now() + retryDelayMs - queue.debounceMs;
      defaultRuntime.error?.(
        `announce queue drain failed for ${key} (attempt ${queue.consecutiveFailures}, retry in ${Math.round(retryDelayMs / 1000)}s): ${String(err)}`,
      );
    } finally {
      queue.draining = false;
      if (!queue.outgoing && queue.items.length === 0) {
        ANNOUNCE_QUEUES.delete(key);
      } else {
        scheduleAnnounceDrain(key);
      }
    }
  })();
}

export function enqueueAnnounce(params: {
  key: string;
  item: AnnounceQueueItem;
  settings: AnnounceQueueSettings;
  send: (item: AnnounceQueueItem) => Promise<void>;
  onGiveUp: AnnounceGiveUp;
}): boolean {
  const queue = getAnnounceQueue(params.key, params.settings, params.send, params.onGiveUp);
  // Preserve any retry backoff marker already encoded in lastEnqueuedAt.
  queue.lastEnqueuedAt = Math.max(queue.lastEnqueuedAt, Date.now());

  const shouldEnqueue = applyQueueDropPolicy({
    queue,
    summarize: (item) => item.summaryLine?.trim() || item.prompt.trim(),
  });
  if (!shouldEnqueue) {
    if (queue.dropPolicy === "new") {
      scheduleAnnounceDrain(params.key);
    }
    return false;
  }

  const origin = normalizeDeliveryContext(params.item.origin);
  const originKey = deliveryContextKey(origin);
  queue.items.push({ ...params.item, origin, originKey });
  scheduleAnnounceDrain(params.key);
  return true;
}
