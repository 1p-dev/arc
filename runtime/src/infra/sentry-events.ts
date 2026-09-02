import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";

export type SentryIndicatorType = "ok" | "alert" | "error";

export type SentryEventPayload = {
  ts: number;
  status: "sent" | "ok-empty" | "ok-token" | "skipped" | "failed";
  to?: string;
  accountId?: string;
  preview?: string;
  durationMs?: number;
  hasMedia?: boolean;
  reason?: string;
  /** The channel this sentry was sent to. */
  channel?: string;
  /** Whether the message was silently suppressed (showOk: false). */
  silent?: boolean;
  /** Indicator type for UI status display. */
  indicatorType?: SentryIndicatorType;
};

export function resolveIndicatorType(
  status: SentryEventPayload["status"],
): SentryIndicatorType | undefined {
  switch (status) {
    case "ok-empty":
    case "ok-token":
      return "ok";
    case "sent":
      return "alert";
    case "failed":
      return "error";
    case "skipped":
      return undefined;
  }
}

type SentryEventState = {
  lastSentry: SentryEventPayload | null;
  listeners: Set<(evt: SentryEventPayload) => void>;
};

const SENTRY_EVENT_STATE_KEY = Symbol.for("openclaw.sentryEvents.state");

const state = resolveGlobalSingleton<SentryEventState>(SENTRY_EVENT_STATE_KEY, () => ({
  lastSentry: null,
  listeners: new Set<(evt: SentryEventPayload) => void>(),
}));

export function emitSentryEvent(evt: Omit<SentryEventPayload, "ts">) {
  const enriched: SentryEventPayload = { ts: Date.now(), ...evt };
  state.lastSentry = enriched;
  notifyListeners(state.listeners, enriched);
}

export function onSentryEvent(listener: (evt: SentryEventPayload) => void): () => void {
  return registerListener(state.listeners, listener);
}

export function getLastSentryEvent(): SentryEventPayload | null {
  return state.lastSentry;
}

export function resetSentryEventsForTest(): void {
  state.lastSentry = null;
  state.listeners.clear();
}
