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

import { randomBytes } from "node:crypto";
import { resolveConversationBindingRecord } from "../../../bindings/records.js";
import { getOperatorRequest } from "../../../channels/operator/registry.js";
import { findExpiredWebhooks, revokeWebhook } from "../../../flowdown/ingress/webhook-registry.js";
import { completeAskWithReply } from "../../../flowdown/runtime/ask-reply.js";
import {
  findChannelByAddress,
  getPrimaryContact,
  MAIN_LIST_ID,
  touchContactLastSeen,
} from "../../../flowdown/runtime/contacts.js";
import { type FlowRunOutsideSource, OUTSIDE_TEXT_INGESTED_EVENT } from "../../../flowdown/runtime/email-run.js";
import { getInternalBus, publishEvent } from "../../../flowdown/runtime/event-bus.js";
import { findWinningChildMatcher, matchEvent } from "../../../flowdown/runtime/matcher.js";
import {
  clearRetainedAskEventsOfEndedRuns,
  findDueTimeouts as findDueAskTimeouts,
  findOpenAskAwaitingInboundFrom,
  listOpenAsksForMediator,
  markAskOutcomeDelivered,
  markTimedOut as markAskTimedOut,
  retainAskEvent,
  touchIdleDeadline,
} from "../../../flowdown/runtime/pending-asks.js";
import { findDueWakes, listOpenWaits, markMatched, markTimedOut } from "../../../flowdown/runtime/run-waits.js";
import type { Contact } from "../../../flowdown/runtime/types.js";
import type { EventMatcher, FlowEvent, FlowRunWait } from "../../../flowdown/runtime/types.js";
import { appendRuntimeEvent } from "../../../flowdown/store/runs.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { wrapExternalContent } from "../../../security/external-content.js";
import { callAgent } from "../flowRuntimeGateway.js";
import { resumeArtifactRun } from "./resumeRunner.js";

let _api: PlayerOnePluginApi | null = null;
let _sweepTimer: NodeJS.Timeout | null = null;

const SWEEP_INTERVAL_MS = 10_000;

export function startDispatcher(api: PlayerOnePluginApi): void {
  _api = api;

  // The two hooks register on EVERY pass, never behind the one-shot guard
  // below: a hook lives in the registry that registered it, only the ACTIVE
  // registry's runner dispatches, and the loader registers once per process
  // now (2026-08-30) -- so there is no fan-out to guard against, and a guard
  // here is a silent loss instead: the one registry pass that skipped them
  // (a rebuild after a runtime plugin install, an activation after a
  // snapshot-first build) would drop ask completion and auto-touch with
  // nothing logged. The BUS subscription stays one-shot, because the bus is
  // process-shared and each extra listener really did fan out (the
  // MaxListenersExceededWarning freeze this guard was added for).
  // Flow Runtime v4 -- outbound auto-touch (SURFACE.md § 7). When the
  // assistant produces a non-empty outbound on a session that owns open
  // pending asks, reset their idle deadlines. The outbound counterpart to the
  // inbound auto-touch in the message_received handler below; without it an
  // ask whose host is doing all the talking would idle-time-out
  // mid-conversation. Best-effort only: it observes the write and returns
  // nothing, so its position in the before_message_write chain is
  // irrelevant, and a failure is logged but never blocks the write.
  (api as any).on?.("before_message_write", (event: any, ctx: any) => {
    const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";
    const msg = event?.message;
    if (!sessionKey || !msg || msg.role !== "assistant") {
      return;
    }
    const text =
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .filter((p: any) => p?.type === "text" && typeof p.text === "string")
              .map((p: any) => p.text)
              .join("\n")
          : "";
    if (!text.trim()) {
      return;
    }
    try {
      autoTouchForSession(sessionKey);
    } catch (err) {
      api.logger.warn(`[runtime auto-touch] outbound: ${(err as Error).message}`);
    }
  });

  (api as any).on?.("message_received", async (event: unknown, context: unknown) => {
    const e = normaliseChannelMessage(event, context);
    if (!e) {
      return;
    }
    // Inbound enrichment: attach contact info (if the sender's address
    // is in the contacts directory) so flows/agents see "from Alice
    // (customer)" rather than just an opaque channel address.
    enrichInboundWithContact(e);

    // FIRST: check whether this inbound is the reply to a pending ask.
    // Per private-repo/1p/plans/flowdown-v5/, `ask` is "send + await
    // matching inbound on the destination conversation". If there's an
    // open ask whose resolved destination matches this inbound's
    // (channel, accountId, senderAddress), the inbound IS the reply —
    // we complete the ask and DO NOT also fire normal channel.message
    // triggers on the same message (that would double-process).
    try {
      const completed = await tryCompletePendingAskFromInbound(api, e);
      if (completed) {
        api.logger?.info?.(
          `[runtime ask_human] inbound completed ask correlationId=${completed.correlationId} ` +
            `runId=${completed.ownerRunId} from=${(e.payload as { senderId?: string }).senderId}`,
        );
        // Publish ask.completed so the awaiting run's matcher fires.
        return; // skip channel.message dispatch — this message was a reply.
      }
    } catch (err) {
      api.logger?.warn?.(`[runtime ask-match] ${(err as Error).message}`);
    }

    // Auto-touch any open asks bound to the session that owns this
    // inbound conversation. The host LLM hasn't acted on the ask yet
    // (it'll see the inbound on its next turn), but the operator IS
    // engaging with the conversation — so idleDeadline should reset.
    // SURFACE.md § 7.
    try {
      autoTouchForInbound(e);
    } catch (err) {
      api.logger?.warn?.(`[runtime auto-touch] ${(err as Error).message}`);
    }
    void dispatch(e);
  });

  // Subscribe-once guard for the BUS only. The bus from getInternalBus() is
  // globalThis-shared, so before the loader registered once per process each
  // re-evaluation added another `runtime_v4.event` listener and every
  // published event fanned out to N listeners -- each running a full
  // listOpenWaits SQLite scan. Past ~50 listeners node fired
  // MaxListenersExceededWarning and the event loop stalled enough to freeze
  // chat by mid-session. The api hooks above are deliberately NOT in here.
  if (!(globalThis as any).__dispatcherV4Started) {
    (globalThis as any).__dispatcherV4Started = true;

    // Listen for INTERNAL events (mediator/agent/sub-flow/webhook/timer).
    // Internal providers publish via the in-process EventEmitter
    // exported by eventBus.ts (getInternalBus()). The Player One plugin
    // SDK does NOT expose an `api.emit` primitive, so an earlier
    // attempt to publish via api.emit("runtime_v4.event", ...) silently
    // failed and the dispatcher never woke. The shared EventEmitter is
    // process-local and stashed on globalThis so plugin double-eval
    // doesn't end up with two competing instances.
    getInternalBus().on("runtime_v4.event", (payload: unknown) => {
      const event = (payload as { event?: FlowEvent } | undefined)?.event;
      if (event) {
        void dispatch(event);
      }
    });

    // Listen for EXTERNAL events. Today only channel.message is in scope;
    // additional event types (channel.reaction, etc.) become matchable here
    // as their plugins surface them.
  }

  // Start the sweep tick for timer-based wakes and ask deadline timeouts.
  if (_sweepTimer) {
    clearInterval(_sweepTimer);
  }
  _sweepTimer = setInterval(() => {
    void sweep().catch((err) => api.logger?.warn?.(`[runtime sweep] ${(err as Error).message}`));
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
  let delivered = false;
  for (const wait of open) {
    if (!matchEvent(wait.matcher, event)) {
      continue;
    }

    if (!claimWait(wait, event)) {
      continue;
    } // someone beat us; skip
    if (!delivered) {
      delivered = true;
      noteAskOutcomeDelivered(event);
    }

    const winning = findWinningChildMatcher(wait.matcher, event);
    await safeResume(wait, event, matchedAwaitFor(wait, winning));

    // Most matchers consume the event entirely (single-shot, single-winner).
    // For correlation/webhook matches, an event has exactly one matching wait
    // because correlationIds are unique. For channel_message a single inbound
    // can in principle wake multiple waits (different runs listening for the
    // same conversation); the loop continues to give later waits their shot.
    if (winning?.kind === "correlation" || winning?.kind === "webhook") {
      return;
    }
  }
  // No wait took it. When it is a settled ask's outcome, the ask's parent has
  // not registered its wait yet (a fast ask settles before the ask call has
  // even returned), so the outcome is kept on the ask for that wait to take
  // (replayToWait). Nothing awaits before this point when no wait matched, so
  // it runs inside the publish, before anything else can register.
  if (!delivered) {
    keepAskOutcome(event);
  }
}

/**
 * Deliver an ask outcome that settled before its wait existed to the wait that
 * has just registered for it (`flow.runtime.awaitRegister`, which took the
 * outcome from the ask). Only that wait: the outcome belongs to the run that
 * made the ask. If the wait does not take it, the outcome is kept again.
 */
export function replayToWait(wait: FlowRunWait, event: FlowEvent): void {
  if (!matchEvent(wait.matcher, event) || !claimWait(wait, event)) {
    keepAskOutcome(event);
    return;
  }
  noteAskOutcomeDelivered(event);
  void safeResume(wait, event, matchedAwaitFor(wait, findWinningChildMatcher(wait.matcher, event)));
}

/**
 * Claim an open wait for this event. `markMatched` hands back a wait that is
 * no longer open unchanged, so a wait another event already claimed also reads
 * "matched": only this event's id on it makes the claim ours.
 */
function claimWait(wait: FlowRunWait, event: FlowEvent): boolean {
  const claimed = markMatched(wait.waitId, event.id);
  return claimed?.status === "matched" && claimed.matchedEventId === event.id;
}

function matchedAwaitFor(wait: FlowRunWait, winning: EventMatcher | null): { kind: EventMatcher["kind"]; id?: string } {
  if (!winning) {
    return { kind: wait.matcher.kind };
  }
  return winning.kind === "correlation" ? { kind: winning.kind, id: winning.id } : { kind: winning.kind };
}

function keepAskOutcome(event: FlowEvent): void {
  if (!event.correlationId) {
    return;
  }
  try {
    retainAskEvent(event);
  } catch (err) {
    _api?.logger?.warn?.(
      `[runtime dispatch] could not keep ${event.type} ${event.correlationId}: ${(err as Error).message}`,
    );
  }
}

function noteAskOutcomeDelivered(event: FlowEvent): void {
  if (!event.correlationId) {
    return;
  }
  try {
    markAskOutcomeDelivered(event.correlationId);
  } catch (err) {
    _api?.logger?.warn?.(
      `[runtime dispatch] could not record delivery of ${event.type} ${event.correlationId}: ${(err as Error).message}`,
    );
  }
}

async function safeResume(
  wait: FlowRunWait,
  event: FlowEvent,
  matchedAwait: { kind: EventMatcher["kind"]; id?: string },
): Promise<void> {
  noteOutsideWake(wait.runId, event);
  try {
    await resumeArtifactRun({ runId: wait.runId, matchedAwait, event });
  } catch (err) {
    _api?.logger?.warn?.(
      `[runtime dispatch] resume failed run=${wait.runId} wait=${wait.waitId}: ${(err as Error).message}`,
    );
  }
}

/**
 * A run woken by an email or a webhook now carries its text, as one resumed by an email reply to its ask does
 * (`ask-reply.ts`): recorded before it resumes, so what it passes on is fenced (`flowRunOutsideSources`).
 */
function noteOutsideWake(runId: string, event: FlowEvent): void {
  const source = outsideSourceOfEvent(event);
  if (!source) {
    return;
  }
  try {
    appendRuntimeEvent(
      runId,
      OUTSIDE_TEXT_INGESTED_EVENT[source],
      { source: "resume", channel: source, eventId: event.id },
      "runtime",
    );
  } catch (err) {
    // The run goes on unmarked, so what it passes on is not fenced: say so.
    _api?.logger?.warn?.(
      `[runtime dispatch] could not mark run=${runId} as carrying ${source} text: ${(err as Error).message}`,
    );
  }
}

function outsideSourceOfEvent(event: FlowEvent): FlowRunOutsideSource | undefined {
  if (event.type === "webhook.fired") {
    return "webhook";
  }
  const payload = event.payload ?? {};
  const message =
    payload.message && typeof payload.message === "object" ? (payload.message as Record<string, unknown>) : undefined;
  const channels = [payload.channel, message?.channel];
  const fromEmail = channels.some((value) => typeof value === "string" && value.trim().toLowerCase() === "email");
  return event.type === "channel.message" && fromEmail ? "email" : undefined;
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

  // 1b. Ask outcomes kept for a wait that can no longer come: the parent run
  // has ended. Awaited, because a competing writer is waited out off the loop;
  // a failure is logged and the rest of the sweep still runs.
  try {
    await clearRetainedAskEventsOfEndedRuns();
  } catch (err) {
    _api?.logger?.warn?.(`[runtime sweep] could not drop kept ask outcomes: ${(err as Error).message}`);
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
  if (m.kind === "timer") {
    return true;
  }
  if (m.kind === "any_of") {
    return m.matchers.some((child) => isTimerMatcher(child));
  }
  return false;
}

function timerAt(m: EventMatcher): string | null {
  if (m.kind === "timer") {
    return m.at;
  }
  if (m.kind === "any_of") {
    for (const child of m.matchers) {
      const at = timerAt(child);
      if (at) {
        return at;
      }
    }
  }
  return null;
}

function sourceForAskKind(kind: string): string {
  if (kind === "agent") {
    return "internal:agent-runner";
  }
  if (kind === "human") {
    return "internal:mediator";
  }
  if (kind === "flow") {
    return "internal:sub-flow-runner";
  }
  return "internal:unknown";
}

/**
 * Mutate the channel.message event's payload in-place to add a
 * `contact` field if the sender's (channel, address) tuple is in the
 * directory. Used by flows and agents to skip address→identity
 * derivation logic. Quiet no-op when no match. A match was just heard from:
 * its `lastSeenAt` moves, at most once a minute, from the contact this read
 * already returned, and never holds the event.
 */
function enrichInboundWithContact(event: FlowEvent): void {
  if (event.type !== "channel.message") {
    return;
  }
  const payload = event.payload;
  const channel = typeof payload.channel === "string" ? payload.channel : "";
  // The "from" of a channel.message is the sender's address on the
  // remote side. For email this is the sender email, for telegram a
  // user id, etc. Different channels surface it under different keys;
  // `senderId` is the canonical one set by normaliseChannelMessage.
  const senderId = typeof payload.senderId === "string" ? payload.senderId : "";
  const account = typeof payload.accountId === "string" ? payload.accountId : undefined;
  if (!channel || !senderId) {
    return;
  }

  let hit;
  try {
    hit = findChannelByAddress({ channel, address: senderId, account: account ?? null });
  } catch {
    hit = null;
  }
  if (!hit) {
    return;
  }
  void touchContactLastSeen(hit.contact.id, hit.contact.lastSeenAt).catch(() => undefined);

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
  if (!sessionKey) {
    return 0;
  }
  const asks = listOpenAsksForMediator(sessionKey);
  for (const ask of asks) {
    touchIdleDeadline(ask.correlationId);
  }
  return asks.length;
}

/**
 * If this inbound channel message is the reply to a pending ask, mark
 * the ask completed with the inbound text as the result payload and
 * publish `ask.completed` so the awaiting flow run resumes.
 *
 * Match shape: (channel, accountId, senderAddress) on the inbound must
 * equal the (channel, accountId, address) of the ask's RESOLVED
 * destination. The ask was sent TO that conversation; the next inbound
 * FROM that conversation is the reply.
 *
 * Returns the completed ask or null if no match.
 *
 * Why this lives in the runtime (not in the artifact or a mediator
 * subagent): the runtime owns the contract that "complete_ask only
 * fires for a real inbound on the asked-to conversation". Putting it
 * here means there is no code path that fabricates consent from
 * context — the only thing that can complete an ask is a message that
 * actually arrived on the channel.
 */
async function tryCompletePendingAskFromInbound(
  api: PlayerOnePluginApi,
  event: FlowEvent,
): Promise<{ correlationId: string; ownerRunId: string } | null> {
  if (event.type !== "channel.message") {
    return null;
  }
  const payload = event.payload ?? {};
  const channel = typeof payload.channel === "string" ? payload.channel : "";
  const senderId = typeof payload.senderId === "string" ? payload.senderId : "";
  const accountId = typeof payload.accountId === "string" ? payload.accountId : null;
  if (!channel || !senderId) {
    return null;
  }
  // A sender the channel could not verify is not the one the ask went to,
  // whatever address it claims: its message is not the answer, and goes on to
  // the conversation and to flows as an ordinary message.
  if (payload.senderIdentityUnverified === true) {
    return null;
  }

  // Resolve the inbound sender to a contactId so the matcher can also
  // accept replies that came from a DIFFERENT channel-address than the
  // one the ask was sent to — provided both addresses belong to the
  // same contact (multi-channel contacts).
  let contactId: string | null = null;
  try {
    const hit = findChannelByAddress({
      channel,
      address: senderId,
      account: accountId ?? undefined,
    });
    contactId = hit?.contact.id ?? null;
  } catch {
    contactId = null;
  }

  // Inbound email never counts as the operator (D-1211): an email from one of
  // the operator's own addresses cannot settle an ask by matching the primary
  // operator as a "contact", and an operator-addressed ask is never settled by
  // email. Non-operator contacts (customers, suppliers) can still answer asks
  // addressed to them by email.
  const isEmailChannel = channel.trim().toLowerCase() === "email";
  let primaryOperator: Contact | null = null;
  let primaryOperatorEmails: Set<string> | null = null;
  if (isEmailChannel) {
    try {
      primaryOperator = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
    } catch {
      primaryOperator = null;
    }
    primaryOperatorEmails = collectContactEmailAddresses(primaryOperator);
    const normalizedSender = senderId.trim().toLowerCase();
    if (
      (primaryOperator && contactId === primaryOperator.id) ||
      (normalizedSender &&
        (primaryOperatorEmails.has(normalizedSender) ||
          primaryOperatorEmails.has(normalizeEmailForOperatorMatch(normalizedSender))))
    ) {
      return null;
    }
  }

  // Prefer the RAW body (it keeps the quoted original a reply carries) over the
  // agent-facing text (which has the quote stripped), so a code tucked in the
  // original body survives the round-trip when the channel surfaces it.
  const rawBody = typeof payload.rawBody === "string" ? payload.rawBody : "";
  const plainText = typeof payload.text === "string" ? payload.text : "";
  const ask = findOpenAskAwaitingInboundFrom({
    channel,
    accountId,
    address: senderId,
    contactId,
    text: rawBody || plainText || null,
    subject: typeof payload.subject === "string" ? payload.subject : null,
  });
  if (!ask) {
    return null;
  }
  if (isEmailChannel && isOperatorAddressedFlowAsk(ask, primaryOperator, primaryOperatorEmails ?? new Set())) {
    return null;
  }

  // Reply payload: pass the inbound message through verbatim (text / subject /
  // raw) so the artifact and the agent shape always see the human's own words.
  const replyPayload: Record<string, unknown> = {
    text: typeof payload.text === "string" ? payload.text : "",
    subject: typeof payload.subject === "string" ? payload.subject : undefined,
    senderId,
    channel,
    accountId: accountId ?? undefined,
    receivedAt: typeof payload.ts === "number" ? new Date(payload.ts).toISOString() : new Date().toISOString(),
    raw: payload, // full inbound for advanced flows that want it
  };

  const replyText = (rawBody || plainText || "").trim();
  await completeAskWithReply(ask, replyText, replyPayload, "internal:channel-dispatcher");
  return { correlationId: ask.correlationId, ownerRunId: ask.ownerRunId };
}

function normalizeEmailForOperatorMatch(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const at = trimmed.indexOf("@");
  if (at <= 0) {
    return trimmed;
  }
  const local = trimmed.slice(0, at);
  const plus = local.indexOf("+");
  return plus > 0 ? `${local.slice(0, plus)}${trimmed.slice(at)}` : trimmed;
}

function collectContactEmailAddresses(contact: Contact | null): Set<string> {
  const out = new Set<string>();
  if (!contact?.channels) {
    return out;
  }
  for (const ch of contact.channels) {
    if (ch.channel?.trim().toLowerCase() === "email" && typeof ch.address === "string" && ch.address.trim()) {
      const lower = ch.address.trim().toLowerCase();
      out.add(lower);
      out.add(normalizeEmailForOperatorMatch(lower));
    }
  }
  return out;
}

function isOperatorAddressedFlowAsk(
  ask: { target?: unknown; metadata?: unknown },
  primaryOperator: Contact | null,
  primaryOperatorEmails: ReadonlySet<string>,
): boolean {
  const target = isPlainObject(ask.target) ? ask.target : null;
  const original = target && isPlainObject(target.original) ? target.original : null;
  if (original?.kind === "operator") {
    return true;
  }
  if (primaryOperator && original?.kind === "contact" && original.id === primaryOperator.id) {
    return true;
  }
  const destinations: Array<Record<string, unknown>> = [];
  if (target && isPlainObject(target.resolved)) {
    destinations.push(target.resolved);
  }
  if (target && Array.isArray(target.resolvedDestinations)) {
    for (const item of target.resolvedDestinations) {
      if (isPlainObject(item)) {
        destinations.push(item);
      }
    }
  }
  for (const dest of destinations) {
    if (primaryOperator && typeof dest.contactId === "string" && dest.contactId === primaryOperator.id) {
      return true;
    }
    if (
      typeof dest.channel === "string" &&
      dest.channel.trim().toLowerCase() === "email" &&
      typeof dest.address === "string" &&
      dest.address.trim()
    ) {
      const lower = dest.address.trim().toLowerCase();
      if (primaryOperatorEmails.has(lower) || primaryOperatorEmails.has(normalizeEmailForOperatorMatch(lower))) {
        return true;
      }
    }
  }
  const metadata = isPlainObject(ask.metadata) ? ask.metadata : null;
  const operatorRequestId = typeof metadata?.operatorRequestId === "string" ? metadata.operatorRequestId.trim() : "";
  if (operatorRequestId) {
    try {
      const req = getOperatorRequest(operatorRequestId);
      if (req) {
        if (req.tags?.includes("recipient:operator")) {
          return true;
        }
        if (primaryOperator && req.recipientContactId === primaryOperator.id) {
          return true;
        }
        if (!req.recipientContactId && !req.tags?.includes("recipient:other")) {
          return true;
        }
      }
    } catch {
      // Fall through if operator_requests table is unavailable in an isolated unit test.
    }
  }
  return false;
}

/**
 * Parse a human's prose reply into the ask's JSON schema via the runtime's agent
 * call (schema-validated). Returns the parsed object, or null on failure. Runs in
 * the owner run's context so it logs as a normal agent call. This is the job the
 * removed mediator subagent used to do: an ask that asked for {outcome} now gets
 * {outcome} even when the person answered in plain prose.
 */
export async function parseReplyAgainstSchema(
  api: PlayerOnePluginApi,
  ownerRunId: string,
  schema: unknown,
  replyText: string,
  ownerStep: string | null,
  channel?: string,
): Promise<Record<string, unknown> | null> {
  const fixtureMarker = ownerStep ? `call_agent:conversation=human-reply:step=${ownerStep}` : null;
  const isEmailReply = channel?.trim().toLowerCase() === "email";
  // When an ask reply arrived by email, fence ONLY the reply text while keeping
  // the schema-extraction instructions outside the fence (D-1211).
  const formattedReply = isEmailReply
    ? wrapExternalContent(replyText, { source: "email", includeWarning: true })
    : replyText;
  const res = await callAgent(
    api,
    {
      runId: ownerRunId,
      prompt:
        "A person replied to a question in their own words. Extract their answer as JSON matching the schema, " +
        'using ONLY what they actually said. If the schema offers an "unclear" option and they did not clearly ' +
        "answer, use it.\n\nTheir reply:\n" +
        formattedReply,
      responseFormat: { type: "json_schema", name: "replyParse", schema: flattenDecisionSchema(schema) },
      timeoutMs: 60_000,
      maxValidationAttempts: 2,
      metadata: fixtureMarker
        ? {
            __rt: { smokeKey: fixtureMarker },
            conversationId: "human-reply",
            step: ownerStep,
          }
        : null,
    },
    // The prompt is ours, whatever the run carries: only the reply in it is somebody else's.
    { skipFlowFence: true },
  );
  const data = (res as { data?: unknown })?.data ?? res;
  return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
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
  if (event.type !== "channel.message") {
    return;
  }
  const payload = event.payload ?? {};
  const channel = typeof payload.channel === "string" ? payload.channel : "";
  const accountId = typeof payload.accountId === "string" ? payload.accountId : "";
  const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : "";
  if (!channel || !conversationId) {
    return;
  }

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
  if (!binding || binding.status !== "active") {
    return;
  }

  const asks = listOpenAsksForMediator(binding.targetSessionKey);
  for (const ask of asks) {
    touchIdleDeadline(ask.correlationId);
  }
}

// ---------------------------------------------------------------------------
// Normalisation — convert Player One's message_received signal into a
// canonical channel.message FlowEvent so the matcher's channel_message
// case can apply uniformly.
// ---------------------------------------------------------------------------

function normaliseChannelMessage(rawEvent: unknown, rawContext: unknown): FlowEvent | null {
  const e = isPlainObject(rawEvent) ? rawEvent : {};
  const c = isPlainObject(rawContext) ? rawContext : {};
  const m = isPlainObject(e.metadata) ? e.metadata : {};

  const channel = firstString(e.channel, c.channelId, m.originatingChannel, m.provider, m.surface, m.channel);
  if (!channel) {
    return null;
  }

  const accountId = firstString(e.accountId, c.accountId, m.accountId);
  const conversationId = firstString(e.conversationId, c.conversationId, m.conversationId, m.chatId);
  const senderId = firstString(e.senderId, m.senderId, e.from, c.SenderId, c.From);
  const messageId = firstString(e.messageId, m.messageId, c.MessageSid, c.MessageSidFull);
  const text = firstString(e.content, e.text, e.body, e.transcript, c.BodyForAgent, c.Body, c.RawBody);

  // Structured envelope fields that Player One's dispatchReplyFromConfig
  // accepts on the MsgContext but doesn't currently project into the
  // top-level event payload. Email needs subject + from + auth at runtime;
  // telegram has reply-to and forwarded markers; web sessions carry user
  // metadata. Lift whatever the channel adapter put on the context so
  // flows can read structured fields rather than parsing them out of text.
  const subject = firstString(e.subject, m.subject, c.Subject);
  const fromName = firstString(c.SenderName);
  const fromAddress = firstString(c.From, c.SenderId);
  const inReplyTo = firstString(e.inReplyTo, m.inReplyTo, c.ReplyToId);
  const rawBody = firstString(c.RawBody);
  const ts = typeof c.Timestamp === "number" ? c.Timestamp : typeof e.ts === "number" ? e.ts : Date.now();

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
      ...(subject ? { subject } : {}),
      ...(fromAddress || fromName
        ? { from: { ...(fromAddress ? { address: fromAddress } : {}), ...(fromName ? { name: fromName } : {}) } }
        : {}),
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(rawBody && rawBody !== text ? { rawBody } : {}),
      ...(e.senderIdentityUnverified === true || m.senderIdentityUnverified === true
        ? { senderIdentityUnverified: true }
        : {}),
      ts,
    },
    when: new Date().toISOString(),
  };
}

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.length > 0) {
      return v;
    }
  }
  return undefined;
}

function randomEvtId(): string {
  // Lightweight; events.id is for correlation, not security -- but the id
  // still comes from crypto randomness (temp-path-guard's weak-randomness
  // ratchet caught the now+Math.random idiom when this module moved into the
  // runtime tree with the flip).
  return `${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

// `parseReplyAgainstSchema` stays here (it needs the plugin api for the LLM
// hop), so the two schema helpers it uses stay with it. `unionBranches` is a
// six-line reader of oneOf/anyOf that the moved half also uses; copied rather
// than exported across the seam.
/** The object variants of a oneOf/anyOf union (empty array if not a union). */
function unionBranches(s: Record<string, unknown>): Record<string, unknown>[] {
  const u = (Array.isArray(s.oneOf) ? s.oneOf : Array.isArray(s.anyOf) ? s.anyOf : []) as unknown[];
  return u.filter((b): b is Record<string, unknown> => !!b && typeof b === "object");
}

/**
 * Reduce a decision schema to a single flat object schema the agent's json_schema
 * response format always accepts. A oneOf/anyOf union of object variants is merged:
 * a field expressed as `const` across the branches becomes an `enum` of those
 * consts (the discriminant the model picks); other properties are unioned; a field
 * required in EVERY branch stays required, the rest become optional. A plain object
 * schema is returned unchanged. This is what lets a prose reply be parsed into
 * {outcome:"approved"} even though the source schema is a discriminated union a
 * provider would reject at the root.
 */
function flattenDecisionSchema(schema: unknown): Record<string, unknown> {
  const s = (schema && typeof schema === "object" ? schema : {}) as Record<string, unknown>;
  const branches = unionBranches(s);
  if (branches.length === 0) {
    return s;
  }
  const properties: Record<string, unknown> = {};
  const constsByProp: Record<string, unknown[]> = {};
  const requiredCounts: Record<string, number> = {};
  for (const b of branches) {
    const props = (b.properties && typeof b.properties === "object" ? b.properties : {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(props)) {
      const vv = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
      if ("const" in vv) {
        (constsByProp[k] ??= []).push(vv.const);
      } else if (!(k in properties)) {
        properties[k] = vv;
      }
    }
    const req = Array.isArray(b.required) ? b.required : [];
    for (const r of req) {
      if (typeof r === "string") {
        requiredCounts[r] = (requiredCounts[r] ?? 0) + 1;
      }
    }
  }
  for (const [k, consts] of Object.entries(constsByProp)) {
    properties[k] = { enum: Array.from(new Set(consts)) };
  }
  const required = Object.keys(requiredCounts).filter((k) => requiredCounts[k] === branches.length);
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}

/** Test seam: the inbound normaliser and the ask matcher, without the dispatcher's loops. */
export const __dispatcherTesting = { normaliseChannelMessage, tryCompletePendingAskFromInbound, safeResume };
