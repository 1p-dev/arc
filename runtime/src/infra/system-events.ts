// Lightweight in-memory queue for human-readable system events that should be
// prefixed to the next prompt. We intentionally avoid persistence to keep
// events ephemeral. Events are session-scoped and require an explicit key.

import type { MessageOrigin } from "../sessions/message-origin.js";
import { type ScheduledJobMakers, scheduledJobsStamp } from "../sessions/turn-scheduled-jobs.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";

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

type SessionQueue = {
  queue: SystemEvent[];
  lastText: string | null;
  lastContextKey: string | null;
  lastRunAuthority: SystemEventRunAuthority | null;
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
    lastText: null,
    lastContextKey: null,
    lastRunAuthority: null,
  };
  queues.set(key, created);
  return created;
}

export function isSystemEventContextChanged(sessionKey: string, contextKey?: string | null): boolean {
  const existing = getSessionQueue(sessionKey);
  const normalized = normalizeContextKey(contextKey);
  return normalized !== (existing?.lastContextKey ?? null);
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
  if (
    entry.lastText === cleaned &&
    entry.lastContextKey === normalizedContextKey &&
    entry.lastRunAuthority === runAuthority
  ) {
    return false;
  } // skip consecutive duplicates
  entry.lastText = cleaned;
  entry.lastContextKey = normalizedContextKey;
  entry.lastRunAuthority = runAuthority;
  entry.queue.push({
    text: cleaned,
    ts: Date.now(),
    contextKey: normalizedContextKey,
    ...(options.runAuthority ? { runAuthority: options.runAuthority } : {}),
    ...(options.origin ? { origin: options.origin } : {}),
    ...scheduledJobsStamp(options),
  });
  if (entry.queue.length > MAX_EVENTS) {
    entry.queue.shift();
  }
  return true;
}

export function drainSystemEventEntries(
  sessionKey: string,
  options?: { runAuthority?: SystemEventRunAuthority },
): SystemEvent[] {
  const key = requireSessionKey(sessionKey);
  const entry = getSessionQueue(key);
  if (!entry || entry.queue.length === 0) {
    return [];
  }
  const runAuthority = options?.runAuthority;
  if (runAuthority) {
    const out = entry.queue.filter((event) => event.runAuthority === runAuthority);
    if (out.length === 0) {
      return [];
    }
    entry.queue = entry.queue.filter((event) => event.runAuthority !== runAuthority);
    const last = entry.queue.at(-1);
    entry.lastText = last?.text ?? null;
    entry.lastContextKey = last?.contextKey ?? null;
    entry.lastRunAuthority = last?.runAuthority ?? null;
    if (entry.queue.length === 0) {
      queues.delete(key);
    }
    return out;
  }
  const out = entry.queue.slice();
  entry.queue.length = 0;
  entry.lastText = null;
  entry.lastContextKey = null;
  entry.lastRunAuthority = null;
  queues.delete(key);
  return out;
}

export function drainSystemEvents(sessionKey: string): string[] {
  return drainSystemEventEntries(sessionKey).map((event) => event.text);
}

export function peekSystemEventEntries(sessionKey: string): SystemEvent[] {
  return getSessionQueue(sessionKey)?.queue.map((event) => ({ ...event })) ?? [];
}

export function peekSystemEvents(sessionKey: string): string[] {
  return peekSystemEventEntries(sessionKey).map((event) => event.text);
}

export function hasSystemEvents(sessionKey: string) {
  return (getSessionQueue(sessionKey)?.queue.length ?? 0) > 0;
}

export function resetSystemEventsForTest() {
  queues.clear();
}
