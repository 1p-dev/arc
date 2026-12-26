// Lightweight in-memory queue for human-readable system events that should be
// prefixed to the next prompt. We intentionally avoid persistence to keep
// events ephemeral. Events are session-scoped and require an explicit key.

import type { MessageOrigin } from "../sessions/message-origin.js";
import { type ScheduledJobMakers, scheduledJobsStamp } from "../sessions/turn-scheduled-jobs.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { resolveSystemEventOriginClass, type SystemEventOriginClass } from "./system-event-origin.js";

export { resolveSystemEventOriginClass, type SystemEventOriginClass };

export type SystemEventRunAuthority = "owner";

export type SystemEvent = {
  text: string;
  ts: number;
  contextKey?: string | null;
  /** Trusted authority delegated by the internal producer for the turn this event starts. */
  runAuthority?: SystemEventRunAuthority;
  /** The origin of the turn that scheduled this event, for a scheduled job's (`sessions/message-origin.ts`). */
  origin?: MessageOrigin;
  /** The jobs a scheduled job's event carries, its own and its parents (`cron/scheduled-lineage.ts`). */
  scheduledJobs?: string[];
  /** And their maker stamps, the job's own taken as it fired. */
  scheduledJobMakers?: ScheduledJobMakers;
};

const MAX_EVENTS = 20;

type ClassLastMeta = {
  text: string | null;
  contextKey: string | null;
  runAuthority: SystemEventRunAuthority | null;
};

function emptyClassLastMeta(): ClassLastMeta {
  return {
    text: null,
    contextKey: null,
    runAuthority: null,
  };
}

type SessionQueue = {
  queue: SystemEvent[];
  lastByClass: Record<SystemEventOriginClass, ClassLastMeta>;
};

const SYSTEM_EVENT_QUEUES_KEY = Symbol.for("player-one.systemEvents.queues");

const queues = resolveGlobalMap<string, SessionQueue>(SYSTEM_EVENT_QUEUES_KEY);

type SystemEventOptions = {
  sessionKey: string;
  contextKey?: string | null;
  runAuthority?: SystemEventRunAuthority;
  origin?: MessageOrigin;
  scheduledJobs?: string[];
  scheduledJobMakers?: ScheduledJobMakers;
  /** Bypass consecutive-duplicate suppression (used when moving events between queues). */
  allowDuplicate?: boolean;
  /** Preserve the event's original timestamp when re-enqueueing a moved event. */
  ts?: number;
};

function requireSessionKey(key?: string | null): string {
  const trimmed = typeof key === "string" ? key.trim() : "";
  if (!trimmed) {
    throw new Error("system events require a sessionKey");
  }
  return trimmed;
}

function normalizeContextKey(key?: string | null): string | null {
  if (!key) {
    return null;
  }
  const trimmed = key.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.toLowerCase();
}

function getSessionQueue(sessionKey: string): SessionQueue | undefined {
  return queues.get(requireSessionKey(sessionKey));
}

function getOrCreateSessionQueue(sessionKey: string): SessionQueue {
  const key = requireSessionKey(sessionKey);
  const existing = queues.get(key);
  if (existing) {
    return existing;
  }
  const created: SessionQueue = {
    queue: [],
    lastByClass: {
      inside: emptyClassLastMeta(),
      outside: emptyClassLastMeta(),
    },
  };
  queues.set(key, created);
  return created;
}

function refreshClassLastMeta(entry: SessionQueue, originClass: SystemEventOriginClass): void {
  for (let i = entry.queue.length - 1; i >= 0; i -= 1) {
    const candidate = entry.queue[i];
    if (resolveSystemEventOriginClass(candidate.origin) === originClass) {
      entry.lastByClass[originClass] = {
        text: candidate.text,
        contextKey: candidate.contextKey ?? null,
        runAuthority: candidate.runAuthority ?? null,
      };
      return;
    }
  }
  entry.lastByClass[originClass] = emptyClassLastMeta();
}

export function isSystemEventContextChanged(
  sessionKey: string,
  contextKey?: string | null,
  options?: { originClass?: SystemEventOriginClass },
): boolean {
  const existing = getSessionQueue(sessionKey);
  const normalized = normalizeContextKey(contextKey);
  const originClass = options?.originClass ?? "inside";
  return normalized !== (existing?.lastByClass[originClass].contextKey ?? null);
}

export function enqueueSystemEvent(text: string, options: SystemEventOptions) {
  const key = requireSessionKey(options?.sessionKey);
  const entry = getOrCreateSessionQueue(key);
  const cleaned = text.trim();
  if (!cleaned) {
    return false;
  }
  const normalizedContextKey = normalizeContextKey(options?.contextKey);
  const runAuthority = options.runAuthority ?? null;
  const originClass = resolveSystemEventOriginClass(options.origin);
  const last = entry.lastByClass[originClass];
  if (
    !options.allowDuplicate &&
    last.text === cleaned &&
    last.contextKey === normalizedContextKey &&
    last.runAuthority === runAuthority
  ) {
    return false;
  } // skip consecutive duplicates within the same origin class
  last.text = cleaned;
  last.contextKey = normalizedContextKey;
  last.runAuthority = runAuthority;
  const ts = typeof options.ts === "number" && Number.isFinite(options.ts) ? options.ts : Date.now();
  entry.queue.push({
    text: cleaned,
    ts,
    contextKey: normalizedContextKey,
    ...(options.runAuthority ? { runAuthority: options.runAuthority } : {}),
    ...(options.origin ? { origin: options.origin } : {}),
    ...scheduledJobsStamp(options),
  });
  // Cap per origin class so outside bursts only evict older outside events, never inside events.
  let classCount = 0;
  let oldestClassIndex = -1;
  for (let i = 0; i < entry.queue.length; i += 1) {
    if (resolveSystemEventOriginClass(entry.queue[i].origin) === originClass) {
      if (oldestClassIndex === -1) {
        oldestClassIndex = i;
      }
      classCount += 1;
    }
  }
  if (classCount > MAX_EVENTS && oldestClassIndex !== -1) {
    entry.queue.splice(oldestClassIndex, 1);
  }
  return true;
}

export function drainSystemEventEntries(
  sessionKey: string,
  options?: {
    runAuthority?: SystemEventRunAuthority;
    originClass?: SystemEventOriginClass;
    /** Only the events this accepts, on top of the other filters. */
    where?: (event: SystemEvent) => boolean;
  },
): SystemEvent[] {
  const key = requireSessionKey(sessionKey);
  const entry = getSessionQueue(key);
  if (!entry || entry.queue.length === 0) {
    return [];
  }
  const runAuthority = options?.runAuthority;
  const originClass = options?.originClass;
  const where = options?.where;
  if (runAuthority || originClass || where) {
    const matches = (event: SystemEvent) =>
      (!runAuthority || event.runAuthority === runAuthority) &&
      (!originClass || resolveSystemEventOriginClass(event.origin) === originClass) &&
      (!where || where(event));
    const out = entry.queue.filter(matches);
    if (out.length === 0) {
      return [];
    }
    entry.queue = entry.queue.filter((event) => !matches(event));
    if (originClass) {
      refreshClassLastMeta(entry, originClass);
    } else {
      refreshClassLastMeta(entry, "inside");
      refreshClassLastMeta(entry, "outside");
    }
    if (entry.queue.length === 0) {
      queues.delete(key);
    }
    return out;
  }
  const out = entry.queue.slice();
  entry.queue.length = 0;
  entry.lastByClass.inside = emptyClassLastMeta();
  entry.lastByClass.outside = emptyClassLastMeta();
  queues.delete(key);
  return out;
}

export function drainSystemEvents(sessionKey: string): string[] {
  return drainSystemEventEntries(sessionKey).map((event) => event.text);
}

export function peekSystemEventEntries(
  sessionKey: string,
  options?: { originClass?: SystemEventOriginClass },
): SystemEvent[] {
  const queue = getSessionQueue(sessionKey)?.queue;
  if (!queue) {
    return [];
  }
  const originClass = options?.originClass;
  const filtered = originClass
    ? queue.filter((event) => resolveSystemEventOriginClass(event.origin) === originClass)
    : queue;
  return filtered.map((event) => ({ ...event }));
}

export function peekSystemEvents(sessionKey: string): string[] {
  return peekSystemEventEntries(sessionKey).map((event) => event.text);
}

export function hasSystemEvents(sessionKey: string, options?: { originClass?: SystemEventOriginClass }) {
  const queue = getSessionQueue(sessionKey)?.queue;
  if (!queue || queue.length === 0) {
    return false;
  }
  const originClass = options?.originClass;
  if (!originClass) {
    return true;
  }
  return queue.some((event) => resolveSystemEventOriginClass(event.origin) === originClass);
}

export function resetSystemEventsForTest() {
  queues.clear();
}
