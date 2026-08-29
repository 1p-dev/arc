/**
 * Unit tests — runtime matcher.
 *
 * Pure-function tests for the five EventMatcher kinds + any_of
 * nesting. matchEvent has zero side effects, so no DB setup; we
 * just construct events + matchers and check the boolean. Also
 * covers findWinningChildMatcher used by the dispatcher when an
 * any_of fires so the resume invocation knows which child won.
 */

import { describe, it, expect } from "vitest";
import { matchEvent, findWinningChildMatcher } from "../../easyclaw/src/flowdown/runtime/matcher.js";
import type { EventMatcher, FlowEvent } from "../../easyclaw/src/flowdown/runtime/types.js";

function evt(overrides: Partial<FlowEvent> & Pick<FlowEvent, "type" | "payload">): FlowEvent {
  return {
    id: overrides.id ?? "evt_x",
    type: overrides.type,
    source: overrides.source ?? "test",
    correlationId: overrides.correlationId,
    payload: overrides.payload,
    when: overrides.when ?? "2026-05-14T00:00:00.000Z",
  };
}

describe("runtime matcher", () => {
  describe("kind: correlation", () => {
    it("matches when the event's correlationId equals the matcher id", () => {
      const m: EventMatcher = { kind: "correlation", id: "cor_abc" };
      expect(matchEvent(m, evt({ type: "ask.completed", correlationId: "cor_abc", payload: {} }))).toBe(true);
    });

    it("rejects when correlationId differs", () => {
      const m: EventMatcher = { kind: "correlation", id: "cor_abc" };
      expect(matchEvent(m, evt({ type: "ask.completed", correlationId: "cor_xyz", payload: {} }))).toBe(false);
    });

    it("rejects when the event has no correlationId", () => {
      const m: EventMatcher = { kind: "correlation", id: "cor_abc" };
      expect(matchEvent(m, evt({ type: "ask.completed", payload: {} }))).toBe(false);
    });
  });

  describe("kind: webhook", () => {
    it("requires event.type === webhook.fired AND correlationId match", () => {
      const m: EventMatcher = { kind: "webhook", correlationId: "wh_42" };
      expect(matchEvent(m, evt({ type: "webhook.fired", correlationId: "wh_42", payload: {} }))).toBe(true);
      expect(matchEvent(m, evt({ type: "ask.completed", correlationId: "wh_42", payload: {} }))).toBe(false);
      expect(matchEvent(m, evt({ type: "webhook.fired", correlationId: "wh_other", payload: {} }))).toBe(false);
    });
  });

  describe("kind: timer", () => {
    it("matches timer.fired events with the same `at`", () => {
      const m: EventMatcher = { kind: "timer", at: "2026-05-14T10:00:00.000Z" };
      const hit = evt({ type: "timer.fired", payload: { at: "2026-05-14T10:00:00.000Z" } });
      expect(matchEvent(m, hit)).toBe(true);
      const wrong = evt({ type: "timer.fired", payload: { at: "2026-05-14T11:00:00.000Z" } });
      expect(matchEvent(m, wrong)).toBe(false);
    });

    it("rejects non-timer events even with matching at field", () => {
      const m: EventMatcher = { kind: "timer", at: "2026-05-14T10:00:00.000Z" };
      const wrongType = evt({ type: "ask.completed", payload: { at: "2026-05-14T10:00:00.000Z" } });
      expect(matchEvent(m, wrongType)).toBe(false);
    });
  });

  describe("kind: channel_message", () => {
    const inbound = evt({
      type: "channel.message",
      payload: {
        channel: "telegram",
        accountId: "bot_1",
        conversationId: "1234",
        senderId: "5678",
        text: "yes please approve",
      },
    });

    it("matches when all supplied fields match", () => {
      expect(matchEvent({
        kind: "channel_message",
        channel: "telegram",
        conversationId: "1234",
      }, inbound)).toBe(true);
    });

    it("rejects on channel mismatch", () => {
      expect(matchEvent({ kind: "channel_message", channel: "email" }, inbound)).toBe(false);
    });

    it("rejects when event.type isn't channel.message", () => {
      const m: EventMatcher = { kind: "channel_message", channel: "telegram" };
      expect(matchEvent(m, evt({ type: "ask.completed", payload: { channel: "telegram" } }))).toBe(false);
    });

    it("text-equality matching is exact", () => {
      expect(matchEvent({ kind: "channel_message", text: "yes please approve" }, inbound)).toBe(true);
      expect(matchEvent({ kind: "channel_message", text: "yes" }, inbound)).toBe(false);
    });

    it("textRegex matches case-insensitively", () => {
      expect(matchEvent({ kind: "channel_message", textRegex: "^YES" }, inbound)).toBe(true);
      expect(matchEvent({ kind: "channel_message", textRegex: "decline" }, inbound)).toBe(false);
    });

    it("invalid regex never matches", () => {
      expect(matchEvent({ kind: "channel_message", textRegex: "[" }, inbound)).toBe(false);
    });

    it("`from` matches against senderId", () => {
      expect(matchEvent({ kind: "channel_message", from: "5678" }, inbound)).toBe(true);
      expect(matchEvent({ kind: "channel_message", from: "9999" }, inbound)).toBe(false);
    });

    it("empty matcher matches any channel.message", () => {
      expect(matchEvent({ kind: "channel_message" }, inbound)).toBe(true);
    });
  });

  describe("kind: any_of", () => {
    it("matches if any child matches", () => {
      const m: EventMatcher = {
        kind: "any_of",
        matchers: [
          { kind: "correlation", id: "cor_x" },
          { kind: "timer", at: "2026-05-14T10:00:00.000Z" },
        ],
      };
      const timer = evt({ type: "timer.fired", payload: { at: "2026-05-14T10:00:00.000Z" } });
      const correlation = evt({ type: "ask.completed", correlationId: "cor_x", payload: {} });
      const irrelevant = evt({ type: "channel.message", payload: { channel: "telegram" } });

      expect(matchEvent(m, timer)).toBe(true);
      expect(matchEvent(m, correlation)).toBe(true);
      expect(matchEvent(m, irrelevant)).toBe(false);
    });

    it("nests recursively (any_of inside any_of)", () => {
      const m: EventMatcher = {
        kind: "any_of",
        matchers: [
          {
            kind: "any_of",
            matchers: [
              { kind: "correlation", id: "cor_inner_a" },
              { kind: "correlation", id: "cor_inner_b" },
            ],
          },
          { kind: "timer", at: "2026-05-14T11:00:00.000Z" },
        ],
      };
      const innerHit = evt({ type: "ask.completed", correlationId: "cor_inner_b", payload: {} });
      expect(matchEvent(m, innerHit)).toBe(true);
    });
  });

  describe("findWinningChildMatcher", () => {
    it("returns the matching child for an any_of", () => {
      const m: EventMatcher = {
        kind: "any_of",
        matchers: [
          { kind: "correlation", id: "cor_a" },
          { kind: "correlation", id: "cor_b" },
        ],
      };
      const event = evt({ type: "ask.completed", correlationId: "cor_b", payload: {} });
      const winner = findWinningChildMatcher(m, event);
      expect(winner).toEqual({ kind: "correlation", id: "cor_b" });
    });

    it("returns the matcher itself if it's not any_of and it matches", () => {
      const m: EventMatcher = { kind: "correlation", id: "cor_a" };
      const event = evt({ type: "ask.completed", correlationId: "cor_a", payload: {} });
      expect(findWinningChildMatcher(m, event)).toEqual(m);
    });

    it("returns null when nothing matches", () => {
      const m: EventMatcher = {
        kind: "any_of",
        matchers: [{ kind: "correlation", id: "cor_a" }],
      };
      const event = evt({ type: "ask.completed", correlationId: "cor_b", payload: {} });
      expect(findWinningChildMatcher(m, event)).toBeNull();
    });

    it("returns first match for ambiguous any_of (children evaluated in order)", () => {
      const a: EventMatcher = { kind: "channel_message", channel: "telegram" };
      const b: EventMatcher = { kind: "channel_message", conversationId: "1234" };
      const m: EventMatcher = { kind: "any_of", matchers: [a, b] };
      const event = evt({
        type: "channel.message",
        payload: { channel: "telegram", conversationId: "1234" },
      });
      // Both `a` and `b` match; the implementation returns the first one.
      expect(findWinningChildMatcher(m, event)).toBe(a);
    });
  });
});
