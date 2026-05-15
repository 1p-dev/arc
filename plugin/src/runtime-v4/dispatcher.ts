// v4 dispatcher.
//
// Subscribes to events from internal providers (via bindEventBus +
// `runtime_v4.event`) and from external channel plugins (via api.on
// "message_received"), matches them against open flow_run_waits, and
// resumes the awaiting run.
//
// Runs alongside the existing v3 flowTriggerRuntime — does not replace
// it. The v3 runtime continues to dispatch channel.message events to
// flow trigger SUBSCRIPTIONS (spawning new runs); v4 dispatches the
// same events (plus internal ones) to AWAITS (resuming runs).

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { resumeArtifactRun } from "./resumeRunner.js";
import { listOpenWaits, markMatched, markTimedOut, findDueWakes } from "./runWaits.js";
import {
  findDueTimeouts as findDueAskTimeouts,
  listOpenAsksForMediator,
  markTimedOut as markAskTimedOut,
  touchIdleDeadline,
} from "./pendingAsks.js";
import { resolveConversationBindingRecord } from "openclaw/plugin-sdk/conversation-runtime";
import { findChannelByAddress } from "./contacts.js";
import { publishEvent, getInternalBus } from "./eventBus.js";
import { matchEvent, findWinningChildMatcher } from "./matcher.js";
import { findExpiredWebhooks, revokeWebhook } from "../webhooks/webhook.js";
import type { EventMatcher, FlowEvent, FlowRunWait } from "./types.js";

let _api: OpenClawPluginApi | null = null;
let _sweepTimer: NodeJS.Timeout | null = null;

const SWEEP_INTERVAL_MS = 10_000;

export function startDispatcher(api: OpenClawPluginApi): void {
  _api = api;

  // Listen for INTERNAL events (mediator/agent/sub-flow/webhook/timer).
  // Internal providers publish via the in-process EventEmitter
  // exported by eventBus.ts (getInternalBus()). The OpenClaw plugin
  // SDK does NOT expose an `api.emit` primitive, so an earlier
  // attempt to publish via api.emit("runtime_v4.event", ...) silently
  // failed and the dispatcher never woke. The shared EventEmitter is
  // process-local and stashed on globalThis so plugin double-eval
  // doesn't end up with two competing instances.
  getInternalBus().on("runtime_v4.event", (payload: unknown) => {
    const event = (payload as { event?: FlowEvent } | undefined)?.event;
    if (event) void dispatch(event);
  });

  // Listen for EXTERNAL events. Today only channel.message is in scope;
  // additional event types (channel.reaction, etc.) become matchable here
  // as their plugins surface them.
  (api as any).on?.("message_received", (event: unknown, context: unknown) => {
    const e = normaliseChannelMessage(event, context);
    if (!e) return;
    // Inbound enrichment: attach contact info (if the sender's address
    // is in the contacts directory) so flows/agents see "from Alice
    // (customer)" rather than just an opaque channel address.
    enrichInboundWithContact(e);
    // Auto-touch any open asks bound to the session that owns this
    // inbound conversation. The host LLM hasn't acted on the ask yet
    // (it'll see the inbound on its next turn), but the operator IS
    // engaging with the conversation — so idleDeadline should reset.
    // SURFACE.md § 7.
    try {
      autoTouchForInbound(e);
    } catch (err) {
      api.logger?.warn?.(`[runtime-v4 auto-touch] ${(err as Error).message}`);
    }
    void dispatch(e);
  });

  // Start the sweep tick for timer-based wakes and ask deadline timeouts.
  if (_sweepTimer) clearInterval(_sweepTimer);
  _sweepTimer = setInterval(() => {
    void sweep().catch((err) => api.logger?.warn?.(`[runtime-v4 sweep] ${(err as Error).message}`));
  }, SWEEP_INTERVAL_MS);
}

export function stopDispatcher(): void {
  if (_sweepTimer) {
    clearInterval(_sweepTimer);
    _sweepTimer = null;
  }
  _api = null;
}

// ---------------------------------------------------------------------------
// Event dispatch — match against open waits and resume the winning one.
// ---------------------------------------------------------------------------

async function dispatch(event: FlowEvent): Promise<void> {
  const open = listOpenWaits({ limit: 5000 });
  for (const wait of open) {
    if (!matchEvent(wait.matcher, event)) continue;

    const claimed = markMatched(wait.waitId, event.id);
    if (!claimed || claimed.status !== "matched") continue; // someone beat us; skip

    const winning = findWinningChildMatcher(wait.matcher, event);
    const matchedAwait = winning
      ? winning.kind === "correlation"
        ? { kind: winning.kind as EventMatcher["kind"], id: winning.id }
        : { kind: winning.kind as EventMatcher["kind"] }
      : { kind: wait.matcher.kind as EventMatcher["kind"] };

    await safeResume(wait, event, matchedAwait);

    // Most matchers consume the event entirely (single-shot, single-winner).
    // For correlation/webhook matches, an event has exactly one matching wait
    // because correlationIds are unique. For channel_message a single inbound
    // can in principle wake multiple waits (different runs listening for the
    // same conversation); the loop continues to give later waits their shot.
    if (winning?.kind === "correlation" || winning?.kind === "webhook") {
      return;
    }
  }
}

async function safeResume(
  wait: FlowRunWait,
  event: FlowEvent,
  matchedAwait: { kind: EventMatcher["kind"]; id?: string },
): Promise<void> {
  try {
    await resumeArtifactRun({ runId: wait.runId, matchedAwait, event });
  } catch (err) {
    _api?.logger?.warn?.(
      `[runtime-v4 dispatch] resume failed run=${wait.runId} wait=${wait.waitId}: ${(err as Error).message}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Sweep — find timed-out asks and waits, publish synthetic events.
// ---------------------------------------------------------------------------

async function sweep(): Promise<void> {
  // 1. Asks whose idle or hard deadline has elapsed.
  for (const { ask, reason } of findDueAskTimeouts()) {
    markAskTimedOut(ask.correlationId, reason);
    publishEvent({
      type: "ask.timeout",
      source: sourceForAskKind(ask.kind),
      correlationId: ask.correlationId,
      payload: { reason },
    });
  }

  // 2. Webhook registrations whose expiresAt has passed. Revoking now
  // means the next inbound POST gets a clean 404 rather than firing a
  // stale wait. The corresponding flow_run_waits row, if still open,
  // will time out separately via its own timeoutMs (handled below).
  for (const expired of findExpiredWebhooks()) {
    revokeWebhook(expired.name, "expired");
  }

  // 3. Waits whose own timeoutMs OR timer.at has fired.
  for (const wait of findDueWakes()) {
    // Distinguish: timer matcher (or any_of-with-timer) vs an own-timeoutMs
    // on a non-timer matcher. Either way the dispatcher publishes a synthetic
    // event for THIS wait id.
    const isTimerMatch = isTimerMatcher(wait.matcher);
    if (isTimerMatch) {
      const at = timerAt(wait.matcher);
      publishEvent({
        type: "timer.fired",
        source: "internal:timer",
        correlationId: wait.waitId,
        payload: { at },
      });
      // We don't markMatched here directly — dispatcher will pick up the
      // event we just published on the next tick. (But for safety, also
      // mark the row matched so we don't refire.)
      markMatched(wait.waitId, `synthetic_${wait.waitId}`);
    } else {
      // Own timeoutMs elapsed on a non-timer matcher: synthesise an
      // await.timeout event and resume the run directly.
      markTimedOut(wait.waitId);
      const event: FlowEvent = {
        id: `evt_${wait.waitId}_timeout`,
        type: "await.timeout",
        source: "internal:dispatcher",
        correlationId: wait.waitId,
        payload: { reason: "await_timeout" },
        when: new Date().toISOString(),
      };
      await safeResume(wait, event, { kind: wait.matcher.kind });
    }
  }
}

function isTimerMatcher(m: EventMatcher): boolean {
  if (m.kind === "timer") return true;
  if (m.kind === "any_of") return m.matchers.some((child) => isTimerMatcher(child));
  return false;
}

function timerAt(m: EventMatcher): string | null {
  if (m.kind === "timer") return m.at;
  if (m.kind === "any_of") {
    for (const child of m.matchers) {
      const at = timerAt(child);
      if (at) return at;
    }
  }
  return null;
}

function sourceForAskKind(kind: string): string {
  if (kind === "agent") return "internal:agent-runner";
  if (kind === "human") return "internal:mediator";
  if (kind === "flow") return "internal:sub-flow-runner";
  return "internal:unknown";
}

/**
 * Mutate the channel.message event's payload in-place to add a
 * `contact` field if the sender's (channel, address) tuple is in the
 * directory. Used by flows and agents to skip address→identity
 * derivation logic. Quiet no-op when no match.
 */
function enrichInboundWithContact(event: FlowEvent): void {
  if (event.type !== "channel.message") return;
  const payload = event.payload as Record<string, unknown>;
  const channel = typeof payload.channel === "string" ? payload.channel : "";
  // The "from" of a channel.message is the sender's address on the
  // remote side. For email this is the sender email, for telegram a
  // user id, etc. Different channels surface it under different keys;
  // `senderId` is the canonical one set by normaliseChannelMessage.
  const senderId = typeof payload.senderId === "string" ? payload.senderId : "";
  const account = typeof payload.accountId === "string" ? payload.accountId : undefined;
  if (!channel || !senderId) return;

  let hit;
  try {
    hit = findChannelByAddress({ channel, address: senderId, account: account ?? null });
  } catch {
    hit = null;
  }
  if (!hit) return;

  payload.contact = {
    id: hit.contact.id,
    displayName: hit.contact.displayName,
    kind: hit.contact.kind,
  };
}

/**
 * Reset the idle timer on every open ask bound to the given session.
 * Used by the `before_message_write` hook when the assistant writes
 * an outbound on the host conversation — SURFACE.md § 7 includes
 * "mediator's outbound through channel_send on the bound channel" in
 * the auto-touch list, and the host LLM IS the mediator under Pattern
 * A. This is the outbound counterpart to autoTouchForInbound.
 */
export function autoTouchForSession(sessionKey: string): number {
  if (!sessionKey) return 0;
  const asks = listOpenAsksForMediator(sessionKey);
  for (const ask of asks) {
    touchIdleDeadline(ask.correlationId);
  }
  return asks.length;
}

/**
 * Reset the idle timer on every open ask whose mediatorSessionKey
 * matches the session that owns this inbound channel message.
 *
 * Why: idleDeadline reflects "how long has the conversation been
 * silent?" — an inbound from the operator/customer IS conversation
 * activity even before the host LLM has had a turn to read the new
 * PENDING_FLOW_ASKS block. Without auto-touch, asks that fire near
 * the idle window would time out mid-conversation while the operator
 * is mid-sentence. SURFACE.md § 7.
 */
function autoTouchForInbound(event: FlowEvent): void {
  if (event.type !== "channel.message") return;
  const payload = event.payload ?? {};
  const channel = typeof payload.channel === "string" ? payload.channel : "";
  const accountId = typeof payload.accountId === "string" ? payload.accountId : "";
  const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : "";
  if (!channel || !conversationId) return;

  let binding;
  try {
    binding = resolveConversationBindingRecord({
      channel,
      accountId,
      conversationId,
    });
  } catch {
    binding = null;
  }
  if (!binding || binding.status !== "active") return;

  const asks = listOpenAsksForMediator(binding.targetSessionKey);
  for (const ask of asks) {
    touchIdleDeadline(ask.correlationId);
  }
}

// ---------------------------------------------------------------------------
// Normalisation — convert OpenClaw's message_received signal into a
// canonical channel.message FlowEvent so the matcher's channel_message
// case can apply uniformly.
// ---------------------------------------------------------------------------

function normaliseChannelMessage(rawEvent: unknown, rawContext: unknown): FlowEvent | null {
  const e = isPlainObject(rawEvent) ? rawEvent : {};
  const c = isPlainObject(rawContext) ? rawContext : {};
  const m = isPlainObject(e.metadata) ? e.metadata : {};

  const channel = firstString(
    e.channel,
    c.channelId,
    m.originatingChannel,
    m.provider,
    m.surface,
    m.channel,
  );
  if (!channel) return null;

  const accountId = firstString(e.accountId, c.accountId, m.accountId);
  const conversationId = firstString(e.conversationId, c.conversationId, m.conversationId, m.chatId);
  const senderId = firstString(e.senderId, m.senderId, e.from);
  const messageId = firstString(e.messageId, m.messageId);
  const text = firstString(e.content, e.text, e.body, e.transcript);

  return {
    id: `evt_${randomEvtId()}`,
    type: "channel.message",
    source: `channel:${channel}`,
    payload: {
      channel,
      accountId,
      conversationId,
      chatId: conversationId,
      senderId,
      messageId,
      messageType: text ? "text" : "unknown",
      text,
    },
    when: new Date().toISOString(),
  };
}

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function randomEvtId(): string {
  // Lightweight; events.id is for correlation, not security.
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}
