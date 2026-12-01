// ask_human + notify_human verbs.
//
// `rt.ask_human` is the "stop the flow until a human gives me a typed
// answer" primitive. SURFACE.md § 3. The runtime:
//
//   1. Resolves the target via targetResolver — either Pattern A
//      (sessionKey already exists, inject) or spawn_fresh (no live
//      session, mediator subagent must be spawned).
//   2. For spawn_fresh: calls spawnFreshMediator to mint a sessionKey
//      and spawn the mediator subagent (system `mediator` agent for
//      Pattern B, named agent for Pattern C).
//   3. Creates the pending_asks row with mediatorSessionKey bound; the
//      before_prompt_build hook renders it as PENDING_FLOW_ASKS for
//      that session (whether pre-existing or freshly spawned).
//   4. Optionally sends a greeting on the resolved destination (for
//      Pattern A on a real channel — spawn-fresh sends its own brief
//      via subagent.run, no extra greeting needed).
//   5. Returns { correlationId } immediately. The owning artifact
//      consumes ask.completed / ask.timeout / ask.failed via rt.await.
//
// `rt.notify_human` is one-way: it sends a message and returns. No
// pending_asks row, no correlationId.

import { randomUUID } from "node:crypto";
import { claimConversationForRun } from "../../../channels/flow-conversation-locks.js";
import {
  askOperator as askOperatorRegistry,
  cancelOperatorRequest,
  notifyOperator as notifyOperatorRegistry,
  registerOperatorSourceCallback,
  type OperatorRequest,
  type OperatorRequestSource,
} from "../../../channels/operator/registry.js";
import { sendRuntimeChannelMessage } from "../../../channels/runtime-channel-send.js";
import { completeAskWithReply } from "../../../flowdown/runtime/ask-reply.js";
import { DEFAULT_CONTACTS_WORKSPACE_ID, getPrimaryContact, MAIN_LIST_ID } from "../../../flowdown/runtime/contacts.js";
import {
  createAsk,
  getAskByCorrelationId,
  registerPendingAskTerminalHook,
} from "../../../flowdown/runtime/pending-asks.js";
import type { AskHumanTarget, PendingAsk } from "../../../flowdown/runtime/types.js";
import { appendRuntimeEvent, getRun } from "../../../flowdown/store/runs.js";
import {
  formatTextWithUrgentReason,
  normalizeNotificationLevel,
  validateUrgentReason,
  WEB_UI_NOTIFICATION_CHANNEL_ID,
  type NotificationLevel,
} from "../../../notifications/index.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { isEmailSenderAllowed, injectMessageIntoSession } from "../flowRuntimeGateway.js";
import { registerRuntimeMethod } from "./registerRuntimeMethod.js";
import { parseSkillNames } from "./skills-injection.js";
import { resolveAskTarget } from "./targetResolver.js";

const DEFAULT_IDLE_MS = 5 * 60_000;
const DEFAULT_HARD_MS = 24 * 3600_000;

async function handleFlowOperatorAnswer(
  source: OperatorRequestSource,
  request: OperatorRequest,
): Promise<{ handled: boolean; error?: string }> {
  if (source.kind !== "flow") {
    return { handled: false };
  }
  const ask = getAskByCorrelationId(source.dispatchId);
  if (!ask || ask.status !== "open") {
    return { handled: false };
  }
  const via = request.answeredVia ?? WEB_UI_NOTIFICATION_CHANNEL_ID;
  await completeAskWithReply(
    ask,
    request.answer ?? "",
    {
      via,
      requestId: request.id,
      ...(request.answeredFrom ? { from: request.answeredFrom } : {}),
    },
    `operator:${via}`,
  );
  return { handled: true };
}

function handleFlowAskTerminal(ask: PendingAsk): void {
  if (ask.status !== "cancelled" && ask.status !== "failed" && ask.status !== "timed_out") {
    return;
  }
  const operatorRequestId =
    typeof (ask.metadata as { operatorRequestId?: unknown } | null)?.operatorRequestId === "string"
      ? (ask.metadata as { operatorRequestId: string }).operatorRequestId.trim()
      : "";
  if (!operatorRequestId) {
    return;
  }
  const reason = ask.failureReason ? `flow_ask_${ask.status}:${ask.failureReason}` : `flow_ask_${ask.status}`;
  void cancelOperatorRequest({ requestId: operatorRequestId, reason }).catch(() => {
    // Best-effort cleanup: the linked inbox row may already be answered, cancelled, or timed out.
  });
}

function ensureFlowOperatorCallbackRegistered(): void {
  registerOperatorSourceCallback("flow", handleFlowOperatorAnswer);
  registerPendingAskTerminalHook("operator-inbox-floor", handleFlowAskTerminal);
}

/**
 * True when a flow target addresses the primary operator — either explicitly
 * (`kind: "operator"`) or by their primary operator contact card (`kind: "contact"`).
 * Only the operator has an inbox floor (D5); non-operator contacts without a
 * reachable channel still surface `no_destination` / `notify_no_destination`.
 */
function isPrimaryOperatorTarget(target: AskHumanTarget): boolean {
  if (target.kind === "operator") {
    return true;
  }
  if (target.kind === "contact") {
    const id = target.id?.trim();
    if (!id) {
      return false;
    }
    const primary = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
    return Boolean(primary && (primary.id === id || primary.handle === id));
  }
  return false;
}

export function registerAskHumanVerbs(api: PlayerOnePluginApi): void {
  ensureFlowOperatorCallbackRegistered();

  registerRuntimeMethod(api, "flow.runtime.askHuman", async (params) => {
    return askHuman(api, params);
  });

  registerRuntimeMethod(api, "flow.runtime.notifyHuman", async (params) => {
    return notifyHuman(api, params);
  });
}

// ---------------------------------------------------------------------------
// ask_human
// ---------------------------------------------------------------------------

async function askHuman(
  api: PlayerOnePluginApi,
  params: Record<string, unknown>,
): Promise<{ correlationId: string } | { error: string; message: string }> {
  const ownerRunId = requiredString(params.runId, "runId");
  const goalText = requiredString(params.goal, "goal");
  // skills: optional list of skill names. We resolve bodies and prepend
  // them under an instructional preamble so the mediator (or any agent
  // the ask binds to) reads them BEFORE the goal. Replaces the v3
  // skillPreamble shape. See engram/2026-05-18-skills-as-runtime-injection.md.
  const skillNames = parseSkillNames(params.skills);
  const schema = requireObject(params.schema, "schema");
  const target = requireTarget(params.target);
  const ownerStep = typeof params.ownerStep === "string" ? params.ownerStep : null;
  // Absent: the human default. 0 turns the idle timer off, so only the hard
  // timeout ends the ask (pending-asks `hasIdleTimer`).
  const idleTimeoutMs = numberOrDefault(params.idleTimeoutMs, DEFAULT_IDLE_MS);
  const hardTimeoutMs = numberOrDefault(params.hardTimeoutMs, DEFAULT_HARD_MS);
  const metadata = isPlainObject(params.metadata) ? params.metadata : null;
  const greeting = typeof params.greeting === "string" && params.greeting.trim() ? params.greeting.trim() : null;
  const idempotencyKey =
    typeof params.idempotencyKey === "string" && params.idempotencyKey ? params.idempotencyKey : undefined;
  // Opt-in muzzle: when the caller passes `lock: true` (the agent shape's
  // non-email asks — telegram etc.), hold the chat for this run so the main
  // agent stays silent while we await the reply. Email needs no lock (its
  // inbound runs through a NOOP dispatcher). Default false → existing askHuman
  // callers are unaffected.
  const lock = params.lock === true;
  // Delivery mode. Default: resolve a channel and send (the human ask). "inject":
  // deliver the question straight into a target SESSION's transcript (no channel),
  // for asking a driving AGENT session — the conductor backbone injecting a step
  // into the driver's session (Option A). The reply arrives via flow_step /
  // flow_response completing this ask, not via a channel inbound.
  const deliverMode = params.deliver === "inject" ? "inject" : null;
  const urgency = parseUrgency(params.urgency ?? (metadata as { urgency?: unknown } | null)?.urgency);
  const reasonCheck = validateUrgentReason(urgency, params.reason ?? (metadata as { reason?: unknown } | null)?.reason);
  if (!reasonCheck.ok) {
    return { error: reasonCheck.error, message: reasonCheck.message };
  }
  const urgentReason = reasonCheck.reason;

  // Sanity check: ask_human is always called from inside a run.
  const run = getRun(ownerRunId);
  if (!run) {
    return { error: "run_not_found", message: `Owner run ${ownerRunId} not found` };
  }
  // Is this the flow_build acceptance smoke? Detected from the RUN (these runtime
  // verbs execute in the runtime, NOT the artifact child, so the artifact's
  // FLOWDOWN_ACCEPTANCE_SMOKE env is not visible here). runAcceptanceSmoke starts
  // the run with triggeredBy {kind:"validation", ref:"flow.build.acceptance_smoke"}.
  const tb = run.triggeredBy as { kind?: string; ref?: string } | undefined;
  const smoke = tb?.kind === "validation" || /acceptance_smoke|flow\.build/.test(tb?.ref ?? "");

  // A human ask sends its goal STRAIGHT to a person's channel, so it must not
  // carry the agent skills preamble. That preamble existed for a mediator
  // subagent that read the goal and drafted the operator's reply; the mediator
  // was removed (asks now send-and-await on the channel, see below), so
  // prepending skill bodies just dumped the whole skill into the operator's
  // email -- as both the body and, via subject derivation, the subject line.
  // Skills are a no-op for a human ask: a person does not follow
  // british-writing-style. Agent prompts still inject skills via callAgent.
  // `skills` is still parsed for API compatibility but intentionally not applied.
  void skillNames;
  const goal = goalText;

  // INJECT delivery: ask a driving AGENT session by injecting the question into
  // its transcript (no channel resolution). The conductor backbone uses this to
  // put a step in front of the driver session; the driver reports via flow_step
  // (which completes this ask). We register the pending ask exactly like a channel
  // ask so flow_step / flow_response / the await all work unchanged.
  if (deliverMode === "inject") {
    const sessionKey =
      typeof (target as { sessionKey?: unknown }).sessionKey === "string"
        ? (target as { sessionKey: string }).sessionKey
        : null;
    if (!sessionKey) {
      return { error: "no_destination", message: "deliver:'inject' requires target.kind='session' with a sessionKey." };
    }
    const correlationId = idempotencyKey ?? `cor_${randomUUID().replace(/-/g, "")}`;
    const renderedQuestion = renderQuestionMessage({ goal, schema });
    try {
      await injectMessageIntoSession(api, {
        runId: ownerRunId,
        flowName: run.flowName,
        sessionKey,
        message: renderedQuestion,
        idempotencyKey: `ask_inject_${correlationId}`,
      });
    } catch (err) {
      return {
        error: "inject_failed",
        message: `Failed to inject the question into session ${sessionKey}: ${(err as Error).message}`,
      };
    }
    createAsk({
      correlationId,
      kind: "human",
      ownerRunId,
      ownerStep,
      // Bind the ask to the driver session so its PENDING_FLOW_ASKS hint shows the
      // step is awaiting a flow_step report.
      mediatorSessionKey: sessionKey,
      target: {
        original: target,
        resolved: { channel: "session", address: sessionKey },
        pattern: "inject",
      } as unknown as Record<string, unknown>,
      goal,
      schema,
      idleTimeoutMs,
      hardTimeoutMs,
      metadata: { ...metadata, urgency, ...(urgentReason ? { reason: urgentReason } : {}), delivery: "inject" },
    });
    api.logger?.info?.(
      `[runtime ask_human] injected question into session ${sessionKey} correlationId=${correlationId}`,
    );
    return { correlationId };
  }

  // Contacts directory is single-tenant in v1 (see
  // DEFAULT_CONTACTS_WORKSPACE_ID). The run's workspaceId carries the
  // flow's own scoping, not the contacts partition — until multi-
  // tenancy ships, we look up against the constant.
  const resolution = await resolveAskTarget(api, target, {
    workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
    urgency,
  });
  if (!resolution.ok) {
    return { error: resolution.code, message: resolution.message };
  }

  // Carry urgency and Urgent reason into metadata so the prompt renderer can sort/style.
  const askMetadata = {
    ...metadata,
    urgency,
    ...(urgentReason ? { reason: urgentReason } : {}),
  };

  const correlationId = idempotencyKey ?? `cor_${randomUUID().replace(/-/g, "")}`;

  // Per private-repo/1p/plans/flowdown-v5/: ask is "send a message on the
  // resolved channel + register a pending await on (conversation,
  // correlationId)". The dispatcher matches the next inbound on that
  // conversation to the pending ask and fires `ask.completed`. No LLM-in-
  // the-middle deciding for the operator; no mediator subagent that can
  // self-answer from context alone. The only way to complete is a real
  // inbound from the addressed human, or a timeout/cancel.
  //
  // Three resolved-destination cases:
  //   1. Real channel destination (telegram/email/etc.) — Pattern A or
  //      spawn_fresh-with-resolved. We just SEND + AWAIT. No subagent.
  //   2. kind:"session" target — message goes into that session's
  //      channel adapter; same shape.
  //   3. spawn_fresh with NO resolved destination — contact has no
  //      reachable channel. We can't fire and forget; surface as an
  //      error so the flow can ask the operator to fix the contact.
  let resolvedPattern: "A" | "channel_send" = "channel_send";
  let dest: { channel: string; accountId?: string; address: string; contactId?: string } | null = null;
  if (resolution.pattern === "A") {
    // Pre-existing live session bound to a channel destination. Send via
    // that channel (the existing session may also see the message via its
    // own host-LLM hook, which is fine; the runtime owns ask matching).
    resolvedPattern = "A";
    dest = pickDest(resolution.resolved);
  } else if (resolution.resolved) {
    // spawn_fresh from the resolver — we no longer spawn a mediator subagent.
    // A destination resolved → treat it like Pattern A (send-and-wait).
    resolvedPattern = "channel_send";
    dest = pickDest(resolution.resolved);
  }
  if (!dest) {
    // Build acceptance smoke: there's no real human/contact to deliver to (and
    // the send is suppressed anyway). Use a placeholder destination so the ask
    // still REGISTERS with its schema and the run suspends — the live-resume build
    // check then drives the scripted reply through. Live runs still fail cleanly.
    if (smoke) {
      resolvedPattern = "channel_send";
      dest = { channel: "email", address: "smoke@acceptance.local" };
    } else if (isPrimaryOperatorTarget(target)) {
      // D5 inbox floor: when the operator's active mode lists only self-registered
      // channels (in-app/push) or nothing (e.g. Sleep/Home Normal+Low, Work Low,
      // or Current without a named external channel), record the question in the
      // operator inbox and route per the active mode instead of failing with
      // `no_destination`. Answering in the inbox completes the pending flow ask
      // via the registered `"flow"` source callback.
      ensureFlowOperatorCallbackRegistered();
      const plainQuestion = renderQuestionMessage({ goal, schema });
      let operatorRequestId: string;
      try {
        const posted = await askOperatorRegistry({
          question: plainQuestion,
          source: {
            kind: "flow",
            runId: ownerRunId,
            dispatchId: correlationId,
            stepName: ownerStep ?? "ask_human",
          },
          urgency,
          ...(urgentReason ? { reason: urgentReason } : {}),
          timeoutMs: hardTimeoutMs,
        });
        operatorRequestId = posted.requestId;
      } catch (err) {
        return {
          error: "send_failed",
          message: `Failed to post operator inbox question: ${(err as Error).message}`,
        };
      }
      // Inbox-floor asks share the inbox question's full `hardTimeoutMs` lifetime
      // with no 5-minute idle timer (P3-9), so an overnight answer under Sleep
      // still completes the flow instead of being dropped after 5 minutes.
      const ask = createAsk({
        correlationId,
        kind: "human",
        ownerRunId,
        ownerStep,
        mediatorSessionKey: null,
        target: {
          original: target,
          resolved: {
            channel: WEB_UI_NOTIFICATION_CHANNEL_ID,
            address: WEB_UI_NOTIFICATION_CHANNEL_ID,
          },
          pattern: "channel_send",
        },
        goal,
        schema,
        idleTimeoutMs: 0,
        hardTimeoutMs,
        metadata: { ...askMetadata, operatorRequestId },
      });
      api.logger?.info?.(
        `[runtime ask_human] posted operator inbox question requestId=${operatorRequestId} correlationId=${correlationId}`,
      );
      void greeting;
      return { correlationId: ask.correlationId };
    } else {
      return {
        error: "no_destination",
        message:
          `Cannot ask: no reachable channel for this target. ${"reason" in resolution ? resolution.reason : "the resolved destination has no channel/address"}. ` +
          `Add a verified channel to the contact (see contacts-manage) or use target.kind='channel' with explicit channel + to.`,
      };
    }
  }

  // allowFrom guard. A human ask emails the contact and then awaits their REPLY.
  // If that address is not on the email account's allowFrom list, the reply is
  // dropped at the spam gate before this flow ever sees it, so the ask can only
  // time out — looking like the human simply never answered. We can't (and must
  // not) widen the operator's allowFrom from here, so we make the dead-end loud:
  // log it and record a runtime_log event on the run. The fix is to add the
  // specific address — never a wildcard, which would let anyone drive the flow.
  if (!smoke && dest.channel === "email" && !isEmailSenderAllowed(dest.accountId, dest.address)) {
    const acct = dest.accountId ?? "<account>";
    const warning =
      `Asked ${dest.address} by email, but that address is not on this email account's ` +
      `allowFrom list, so their reply will be dropped before it reaches the flow and the ask ` +
      `will only time out. Add ${dest.address} to ` +
      `channels.email.accounts.${acct}.filters.allowFrom (the exact address — do not use a ` +
      `wildcard) so the answer can land.`;
    api.logger?.warn?.(`[runtime ask_human] allowFrom gap: ${warning}`);
    try {
      appendRuntimeEvent(ownerRunId, "runtime_log", {
        level: "warn",
        event: "allowfrom_not_permitted",
        channel: "email",
        account: dest.accountId ?? null,
        address: dest.address,
        message: warning,
      });
    } catch {
      /* advisory only — never block the ask */
    }
  }

  // SEND the question on the resolved channel. We render the question as
  // a structured plain-text message: goal as the body, with an envelope
  // marker line so reply matching can recognise it. For email the subject
  // is set to "Question from <agent>"; channel adapters render plain
  // text for other channels.
  const subject = (askMetadata as { subject?: unknown }).subject;
  const renderedQuestion = formatTextWithUrgentReason(renderQuestionMessage({ goal, schema }), urgency, urgentReason);
  // In the build acceptance smoke, do NOT actually send (no real human, and the
  // box must not email anyone during a build) — just register the ask below so the
  // run suspends and the live-resume check can drive the scripted reply.
  if (smoke) {
    api.logger?.info?.(
      `[runtime ask_human] smoke: send suppressed for ${dest.channel}:${dest.address} correlationId=${correlationId}`,
    );
  } else {
    try {
      const send = await sendRuntimeChannelMessage(api, {
        channel: dest.channel,
        to: dest.address,
        text: renderedQuestion,
        accountId: dest.accountId,
        ...(typeof subject === "string" ? { subject } : {}),
        idempotencyKey: `ask_send_${correlationId}`,
      });
      if (!send.ok) {
        return {
          error: "send_failed",
          message: `Failed to send question on ${dest.channel}:${dest.address}: ${send.error}`,
        };
      }
      api.logger?.info?.(
        `[runtime ask_human] sent question on ${dest.channel}:${dest.address}` +
          (dest.accountId ? ` (account=${dest.accountId})` : "") +
          ` correlationId=${correlationId}`,
      );
      // Muzzle: hold this chat for the run so the main agent does not also reply
      // to the partner's inbound while we await it. Opt-in (lock:true) and
      // best-effort — claimConversationForRun never throws.
      if (lock) {
        await claimConversationForRun({
          channel: dest.channel,
          accountId: dest.accountId ?? null,
          conversationId: dest.address,
          flowName: run.flowName,
          runId: ownerRunId,
          workspaceId: run.workspaceId,
          reason: "ask_human_lock",
          logger: api.logger,
        });
      }
    } catch (err) {
      return {
        error: "send_failed",
        message: `Send threw: ${(err as Error).message}`,
      };
    }
  }

  const ask = createAsk({
    correlationId,
    kind: "human",
    ownerRunId,
    ownerStep,
    // mediatorSessionKey: only set for Pattern A so the existing host LLM
    // sees PENDING_FLOW_ASKS as a hint that an ask is in flight. The
    // ask still completes via inbound match in the dispatcher, NOT via
    // the host LLM calling complete_ask.
    mediatorSessionKey: resolution.pattern === "A" ? resolution.mediatorSessionKey : null,
    target: {
      original: target,
      resolved: { ...dest } as Record<string, unknown>,
      pattern: resolvedPattern,
    },
    goal,
    schema,
    idleTimeoutMs,
    hardTimeoutMs,
    metadata: askMetadata,
  });

  // Greeting is now redundant — the question itself is the first message
  // on the channel. Kept the param for backwards-compat with callers that
  // still pass it; ignored.
  void greeting;

  return { correlationId: ask.correlationId };
}

/**
 * Pick the (channel, accountId, address) tuple to send the question to.
 * Skips pseudo-channels like "session" that aren't routable on their own.
 */
function pickDest(
  resolved: { channel?: string; accountId?: string; address?: string; contactId?: string } | undefined | null,
): { channel: string; accountId?: string; address: string; contactId?: string } | null {
  if (!resolved || !resolved.channel || !resolved.address) {
    return null;
  }
  if (resolved.channel === "session") {
    return null;
  } // pseudo; not sendable
  return {
    channel: resolved.channel,
    accountId: resolved.accountId,
    address: resolved.address,
    contactId: resolved.contactId,
  };
}

/**
 * Format the question for outbound delivery. Plain-text rendering works
 * across channels (email body, telegram message, web chat). The schema
 * is omitted from the visible message — the runtime parses the reply
 * against it server-side when the inbound arrives.
 */
function renderQuestionMessage(params: { goal: string; schema: Record<string, unknown> }): string {
  // For now: send goal as-is. The schema is server-side metadata used to
  // shape the parsed reply, not something the human needs to see. A future
  // version may render channel-specific structured controls (Yes/No
  // buttons for telegram, form for web) when the schema is a known shape.
  void params.schema;
  return params.goal;
}

// ---------------------------------------------------------------------------
// notify_human
// ---------------------------------------------------------------------------

/**
 * Tell the operator something, through the same path a flow's own
 * `notify_human` takes (#599). Exported so the runtime can notify on a
 * caller-input refusal without an agent call and without a second delivery
 * route: `{kind:"operator"}` is a target this already resolves.
 */
export async function notifyOperator(api: PlayerOnePluginApi, message: string): Promise<void> {
  try {
    await notifyHuman(api, { target: { kind: "operator" }, message });
  } catch {
    // A notice must not turn a refusal into a second failure. The trail
    // already carries `runtime_refused`, which is the durable record.
  }
}

async function notifyHuman(
  api: PlayerOnePluginApi,
  params: Record<string, unknown>,
): Promise<
  | {
      delivered: { channel: string; ok: boolean; error?: string }[];
    }
  | { error: string; message: string }
> {
  const message = requiredString(params.message, "message");
  const target = requireTarget(params.target);
  const urgency = parseUrgency(params.urgency);
  const reasonCheck = validateUrgentReason(urgency, params.reason);
  if (!reasonCheck.ok) {
    return { error: reasonCheck.error, message: reasonCheck.message };
  }
  const urgentReason = reasonCheck.reason;
  // Email subject line (ignored by non-email channels). Flows pass this via
  // notify_human({subject}); without it the email send falls back to a
  // body-derived subject rather than an empty one.
  const subject = typeof params.subject === "string" && params.subject.trim() ? params.subject.trim() : undefined;

  // Single-tenant v1: use the shared contacts partition.
  // (params.workspaceId / params.runId are accepted by callers for
  // API forward-compatibility but are currently ignored — multi-tenant
  // routing lands later.)
  const resolution = await resolveAskTarget(api, target, {
    workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
    urgency,
  });
  if (!resolution.ok) {
    return { error: resolution.code, message: resolution.message };
  }

  // notify_human is one-shot, no pending ask row, no mediator spawn.
  // It needs a concrete (channel, address) to push to. The
  // pseudo-channel "session" marker (from kind="session" targets) is
  // not pushable; spawn_fresh resolutions without a destination are
  // also not pushable.
  const dest = resolution.pattern === "A" ? resolution.resolved : resolution.resolved;
  if (!dest || dest.channel === "session") {
    if (isPrimaryOperatorTarget(target)) {
      // D5 inbox floor: an operator notice never fails with `notify_no_destination`
      // when the active mode lists only in-app/push or nothing (Sleep, Home,
      // Travelling, Work Low, or Current without a named external channel).
      // Record in the operator inbox and route per the active mode.
      const runId = typeof params.runId === "string" && params.runId.trim() ? params.runId.trim() : "flow";
      const stepName =
        typeof params.ownerStep === "string" && params.ownerStep.trim() ? params.ownerStep.trim() : "notify_human";
      const dispatchId =
        typeof params.idempotencyKey === "string" && params.idempotencyKey.trim()
          ? params.idempotencyKey.trim()
          : `notify_${randomUUID().replace(/-/g, "")}`;
      try {
        const posted = await notifyOperatorRegistry({
          message,
          source: { kind: "flow", runId, dispatchId, stepName },
          urgency,
          ...(urgentReason ? { reason: urgentReason } : {}),
        });
        const delivered = posted.notifiedChannels.map((channel) => ({ channel, ok: true }));
        if (!delivered.some((entry) => entry.channel === WEB_UI_NOTIFICATION_CHANNEL_ID)) {
          delivered.unshift({ channel: WEB_UI_NOTIFICATION_CHANNEL_ID, ok: true });
        }
        return { delivered };
      } catch (err) {
        return {
          delivered: [
            {
              channel: WEB_UI_NOTIFICATION_CHANNEL_ID,
              ok: false,
              error: (err as Error).message,
            },
          ],
        };
      }
    }
    return {
      error: "notify_no_destination",
      message:
        "notify_human requires a concrete (channel, address) destination — kind='session' targets and " +
        "contacts with no eligible channel row cannot be notified. Pass target.kind='channel' or wire a " +
        "channel row on the contact.",
    };
  }

  try {
    const send = await sendRuntimeChannelMessage(api, {
      channel: dest.channel,
      to: dest.address,
      text: formatTextWithUrgentReason(message, urgency, urgentReason),
      accountId: dest.accountId,
      ...(subject ? { subject } : {}),
      idempotencyKey:
        typeof params.idempotencyKey === "string" && params.idempotencyKey
          ? params.idempotencyKey
          : `notify_${randomUUID().replace(/-/g, "")}`,
    });
    if (!send.ok) {
      return { delivered: [{ channel: dest.channel, ok: false, error: send.error }] };
    }
    return { delivered: [{ channel: dest.channel, ok: true }] };
  } catch (err) {
    return {
      delivered: [
        {
          channel: dest.channel,
          ok: false,
          error: (err as Error).message,
        },
      ],
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required (string)`);
  }
  return value.trim();
}

function requireObject(value: unknown, name: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`${name} is required (object)`);
  }
  return value;
}

function requireTarget(value: unknown): AskHumanTarget {
  if (!isPlainObject(value)) {
    throw new Error("target is required (object with `kind`)");
  }
  const kind = (value as { kind?: unknown }).kind;
  if (typeof kind !== "string") {
    throw new Error("target.kind is required");
  }
  if (kind === "operator") {
    return { kind: "operator" };
  }
  if (kind === "contact") {
    const id = (value as { id?: unknown }).id;
    if (typeof id !== "string" || !id.trim()) {
      throw new Error("target.id is required when kind='contact'");
    }
    return { kind: "contact", id: id.trim() };
  }
  if (kind === "channel") {
    const channel = (value as { channel?: unknown }).channel;
    const to = (value as { to?: unknown }).to;
    const account = (value as { account?: unknown }).account;
    if (typeof channel !== "string" || !channel.trim()) {
      throw new Error("target.channel is required when kind='channel'");
    }
    if (typeof to !== "string" || !to.trim()) {
      throw new Error("target.to is required when kind='channel'");
    }
    return {
      kind: "channel",
      channel: channel.trim(),
      to: to.trim(),
      ...(typeof account === "string" && account.trim() ? { account: account.trim() } : {}),
    };
  }
  if (kind === "session") {
    const sessionKey = (value as { sessionKey?: unknown }).sessionKey;
    if (typeof sessionKey !== "string" || !sessionKey.trim()) {
      throw new Error("target.sessionKey is required when kind='session'");
    }
    return { kind: "session", sessionKey: sessionKey.trim() };
  }
  throw new Error(`unknown target.kind: ${kind}`);
}

function numberOrDefault(value: unknown, fallback: number): number {
  if (value == null) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("timeout must be a finite number");
  }
  return value;
}

function parseUrgency(value: unknown): NotificationLevel {
  return normalizeNotificationLevel(typeof value === "string" ? value : undefined);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
