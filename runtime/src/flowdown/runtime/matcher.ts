// Pure event-matching logic.
//
// Given an EventMatcher and a FlowEvent, return true iff the event
// satisfies the matcher. No I/O, no side effects — just the rules.

import type { EventMatcher, FlowEvent } from "./types.js";

export function matchEvent(matcher: EventMatcher, event: FlowEvent): boolean {
  switch (matcher.kind) {
    case "correlation":
      return event.correlationId === matcher.id;

    case "channel_message":
      return matchChannelMessage(matcher, event);

    case "webhook":
      return event.type === "webhook.fired" && event.correlationId === matcher.correlationId;

    case "timer":
      // Timer matches fire when the dispatcher publishes a timer.fired event
      // keyed to the originating wait's id. The matcher carries the wallclock
      // wake time only — the dispatcher's sweep produces the event when now
      // crosses that wake. So `match` for timer is on the timer.fired event
      // that the dispatcher fans out per-wait.
      return event.type === "timer.fired" && (event.payload as { at?: string }).at === matcher.at;

    case "any_of":
      return matcher.matchers.some((m) => matchEvent(m, event));
  }
}

function matchChannelMessage(matcher: Extract<EventMatcher, { kind: "channel_message" }>, event: FlowEvent): boolean {
  if (event.type !== "channel.message") {
    return false;
  }
  const p = event.payload;

  if (matcher.channel && p.channel !== matcher.channel) {
    return false;
  }
  if (matcher.accountId && p.accountId !== matcher.accountId) {
    return false;
  }
  if (matcher.conversationId && p.conversationId !== matcher.conversationId) {
    return false;
  }
  if (matcher.from && p.senderId !== matcher.from) {
    return false;
  }

  if (matcher.text) {
    if (typeof p.text !== "string" || p.text !== matcher.text) {
      return false;
    }
  }
  if (matcher.textRegex) {
    if (typeof p.text !== "string") {
      return false;
    }
    try {
      const re = new RegExp(matcher.textRegex, "i");
      if (!re.test(p.text)) {
        return false;
      }
    } catch {
      return false; // invalid regex never matches
    }
  }

  return true;
}

/**
 * For any_of matchers, identify which child matcher won. Returns the
 * winning child or null if none matches.
 */
export function findWinningChildMatcher(matcher: EventMatcher, event: FlowEvent): EventMatcher | null {
  if (matcher.kind !== "any_of") {
    return matchEvent(matcher, event) ? matcher : null;
  }
  for (const child of matcher.matchers) {
    if (matchEvent(child, event)) {
      return child;
    }
  }
  return null;
}

/** Every correlation id a matcher waits on, including inside any_of. */
export function correlationIdsIn(matcher: EventMatcher): string[] {
  if (matcher.kind === "correlation") {
    return [matcher.id];
  }
  if (matcher.kind === "any_of") {
    return matcher.matchers.flatMap((child) => correlationIdsIn(child));
  }
  return [];
}
