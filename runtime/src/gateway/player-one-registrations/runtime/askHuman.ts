// ask_human + notify_human verbs.
//
// `rt.ask_human` is the "stop the flow until a human gives me a typed
// answer" primitive. SURFACE.md § 3.
//
// Every one-shot `rt.ask_human` question and `rt.notify_human` notice sent to
// any contact (primary operator, teammate, or customer) enters the unified
// inbox (`operator_requests`) via `askOperatorRegistry` / `notifyOperatorRegistry`
// and routes through the one notification router (`router.ts`, D1/D5/D10/D13/N-14).
// Inbound reply correlation (`onInbound`) settles the inbox item and triggers
// the `"flow"` source callback -> `completeAskWithReply` -> resumes the run.
//
// What stays in flows (explicit A1/D13 boundary):
//   - `deliver: "inject"` (agent-to-agent flow driver step injection)
//   - Multi-turn back-and-forth conversations (`pending_asks` / conversation locks)
//   - Build acceptance smoke runs (external sends suppressed)
//
// `rt.notify_human` is one-way: it records & delivers a notice and returns. No
// pending_asks row, no correlationId.

import { randomUUID } from "node:crypto";
import { resolveConversationBindingRecord } from "../../../bindings/records.js";
import { claimConversationForRun } from "../../../channels/flow-conversation-locks.js";
import {
  askOperator as askOperatorRegistry,
  cancelOperatorRequest,
  getOperatorRequest,
  listOperatorRequestDeliveries,
  notifyOperator as notifyOperatorRegistry,
  registerOperatorSourceCallback,
  respondToOperatorRequest,
  type AskOperatorParams,
  type NotifyOperatorParams,
  type OperatorRequest,
  type OperatorRequestSource,
} from "../../../channels/operator/registry.js";
import { sendRuntimeChannelMessage } from "../../../channels/runtime-channel-send.js";
import { completeAskWithReply } from "../../../flowdown/runtime/ask-reply.js";
import {
  DEFAULT_CONTACTS_WORKSPACE_ID,
  getContact,
  getPrimaryContact,
  MAIN_LIST_ID,
} from "../../../flowdown/runtime/contacts.js";
import {
  createAsk,
  getAskByCorrelationId,
  isTerminalAskStatus,
  registerPendingAskCompletedHook,
  registerPendingAskTerminalHook,
} from "../../../flowdown/runtime/pending-asks.js";
import type { AskHumanTarget, Contact, PendingAsk } from "../../../flowdown/runtime/types.js";
import { appendRuntimeEvent, getRun } from "../../../flowdown/store/runs.js";
import {
  formatTextWithUrgentReason,
  normalizeNotificationChannelId,
  normalizeNotificationLevel,
  planNotificationRoute,
  resolveContactRouteRows,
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

type DeliveredDestination = {
  channel: string;
  accountId?: string;
  address: string;
  contactId?: string;
  displayName?: string;
};

export function flowReplyFrom(
  from: OperatorRequest["answeredFrom"],
): Omit<NonNullable<OperatorRequest["answeredFrom"]>, "person"> | undefined {
  if (!from) {
    return undefined;
  }
  const { person: _ignored, ...rest } = from;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

async function handleFlowOperatorAnswer(
  source: OperatorRequestSource,
  request: OperatorRequest,
): Promise<{ handled: boolean; error?: string }> {
  if (source.kind !== "flow") {
    return { handled: false };
  }
  const ask = getAskByCorrelationId(source.dispatchId);
  if (!ask || isTerminalAskStatus(ask.status)) {
    return { handled: false };
  }
  const via = request.answeredVia ?? WEB_UI_NOTIFICATION_CHANNEL_ID;
  const from = flowReplyFrom(request.answeredFrom);
  await completeAskWithReply(
    ask,
    request.answer ?? "",
    {
      via,
      channel: via,
      requestId: request.id,
      ...(from ? { from } : {}),
      ...(from?.senderId ? { senderId: from.senderId } : {}),
      ...(request.answeredAt ? { receivedAt: request.answeredAt } : {}),
    },
    `operator:${via}`,
  );
  return { handled: true };
}

function readLinkedOperatorRequestId(ask: PendingAsk): string {
  return typeof (ask.metadata as { operatorRequestId?: unknown } | null)?.operatorRequestId === "string"
    ? (ask.metadata as { operatorRequestId: string }).operatorRequestId.trim()
    : "";
}

function handleFlowAskTerminal(ask: PendingAsk): void {
  if (ask.status !== "cancelled" && ask.status !== "failed" && ask.status !== "timed_out") {
    return;
  }
  const operatorRequestId = readLinkedOperatorRequestId(ask);
  if (!operatorRequestId) {
    return;
  }
  const reason = ask.failureReason ? `flow_ask_${ask.status}:${ask.failureReason}` : `flow_ask_${ask.status}`;
  void cancelOperatorRequest({ requestId: operatorRequestId, reason }).catch(() => {
    // Best-effort cleanup: the linked inbox row may already be answered, cancelled, or timed out.
  });
}

/**
 * When a flow ask is completed from outside the inbox path (e.g. a non-threaded
 * email reply matched by the flow dispatcher via `findOpenAskAwaitingInboundFrom`),
 * settle the linked `operator_requests` row so it never stays orphaned as pending.
 * When completed from `handleFlowOperatorAnswer`, the inbox row is already
 * `answered` and this hook exits immediately.
 */
async function handleFlowAskCompleted(ask: PendingAsk): Promise<void> {
  if (ask.status !== "completed") {
    return;
  }
  const operatorRequestId = readLinkedOperatorRequestId(ask);
  if (!operatorRequestId) {
    return;
  }
  const existing = getOperatorRequest(operatorRequestId);
  if (!existing || existing.status !== "pending") {
    return;
  }
  const payload = isPlainObject(ask.resultPayload) ? ask.resultPayload : null;
  const resolved = (ask.target as { resolved?: { channel?: string; address?: string } } | null | undefined)?.resolved;
  const answer = typeof payload?.text === "string" ? payload.text : payload ? JSON.stringify(payload) : "";
  const via =
    (typeof payload?.channel === "string" && payload.channel.trim()) ||
    (typeof payload?.via === "string" && payload.via.trim()) ||
    resolved?.channel ||
    WEB_UI_NOTIFICATION_CHANNEL_ID;
  const senderId =
    typeof payload?.senderId === "string" && payload.senderId.trim() ? payload.senderId.trim() : undefined;
  const conversationId =
    (typeof payload?.conversationId === "string" && payload.conversationId.trim()) ||
    senderId ||
    resolved?.address ||
    undefined;

  try {
    await respondToOperatorRequest({
      requestId: operatorRequestId,
      answer,
      via,
      ...(senderId || conversationId
        ? { from: { ...(senderId ? { senderId } : {}), ...(conversationId ? { conversationId } : {}) } }
        : {}),
    });
  } catch {
    // Best-effort sync: never fail ask completion if the inbox row raced to terminal.
  }
}

function ensureFlowOperatorCallbackRegistered(): void {
  registerOperatorSourceCallback("flow", handleFlowOperatorAnswer);
  registerPendingAskTerminalHook("operator-inbox-floor", handleFlowAskTerminal);
  registerPendingAskCompletedHook("operator-inbox-sync", handleFlowAskCompleted);
}

type ContactTargetResolution =
  | { ok: true; kind: "operator"; contact: Contact | null; isOperator: true }
  | { ok: true; kind: "contact"; contact: Contact; isOperator: boolean }
  | { ok: true; kind: "direct" }
  | { ok: false; error: string; message: string };

function resolveContactTarget(target: AskHumanTarget): ContactTargetResolution {
  if (target.kind === "operator") {
    const primary = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
    return { ok: true, kind: "operator", contact: primary, isOperator: true };
  }
  if (target.kind === "contact") {
    const id = target.id?.trim();
    if (!id) {
      return { ok: false, error: "missing_field", message: "target.id is required when kind='contact'" };
    }
    const contact = getContact(id);
    if (!contact) {
      return {
        ok: false,
        error: "invalid_target",
        message: `Contact ${id} not found in the directory.`,
      };
    }
    const primary = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
    const isOperator = Boolean(primary && primary.id === contact.id);
    return { ok: true, kind: "contact", contact, isOperator };
  }
  return { ok: true, kind: "direct" };
}

function resolveDeliveredPhysicalDestinations(params: {
  requestId: string;
  notifiedChannels: readonly string[];
  contact: Contact | null;
  level: NotificationLevel;
}): DeliveredDestination[] {
  const { requestId, notifiedChannels, contact, level } = params;
  const out: DeliveredDestination[] = [];
  const seen = new Set<string>();
  const addDest = (entry: DeliveredDestination): void => {
    const ch = normalizeNotificationChannelId(entry.channel);
    const addr = entry.address.trim();
    if (!ch || !addr || ch === "session" || ch === WEB_UI_NOTIFICATION_CHANNEL_ID) {
      return;
    }
    const key = `${ch}|${(entry.accountId ?? "").trim().toLowerCase()}|${addr.toLowerCase()}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    out.push({
      channel: ch,
      ...(entry.accountId?.trim() ? { accountId: entry.accountId.trim() } : {}),
      address: addr,
      ...(contact ? { contactId: contact.id, displayName: contact.displayName } : {}),
    });
  };

  const deliveries = listOperatorRequestDeliveries(requestId);
  for (const d of deliveries) {
    addDest({
      channel: d.channel,
      ...(d.accountId ? { accountId: d.accountId } : {}),
      address: d.conversationId,
    });
  }

  const notifiedSet = new Set(notifiedChannels.map((ch) => normalizeNotificationChannelId(ch)).filter(Boolean));
  if (notifiedSet.size > 0) {
    const coveredChannels = new Set(out.map((entry) => entry.channel));
    const missingPhysical = [...notifiedSet].filter((ch) => !coveredChannels.has(ch));
    if (missingPhysical.length > 0) {
      try {
        const plan = planNotificationRoute({
          ...(contact ? { recipientContactId: contact.id } : {}),
          level,
        });
        for (const step of plan.steps) {
          if (!notifiedSet.has(step.channelId)) {
            continue;
          }
          for (const row of step.rows) {
            if (row.selfRegistered) {
              continue;
            }
            addDest({
              channel: row.channel,
              ...(row.account ? { accountId: row.account } : {}),
              address: row.address,
            });
          }
        }
      } catch {
        // Advisory lookup only; `deliveries` already captured provider-tracked sends.
      }
    }
  }

  return out;
}

function findActiveSessionForDestination(dest: DeliveredDestination | null): string | null {
  if (!dest || dest.address === "new") {
    return null;
  }
  try {
    const binding = resolveConversationBindingRecord({
      channel: dest.channel,
      accountId: dest.accountId ?? "",
      conversationId: dest.address,
    });
    if (binding && binding.status === "active") {
      return binding.targetSessionKey;
    }
  } catch {
    // Binding lookup is best-effort for Pattern A prompt hints.
  }
  return null;
}

function warnEmailAllowFromIfNeeded(
  api: PlayerOnePluginApi,
  ownerRunId: string,
  dest: Pick<DeliveredDestination, "channel" | "accountId" | "address">,
): void {
  if (dest.channel !== "email" || isEmailSenderAllowed(dest.accountId, dest.address)) {
    return;
  }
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
  // skills: optional list of skill names. Parsed for API compatibility; not applied to human sends.
  const skillNames = parseSkillNames(params.skills);
  const schema = requireObject(params.schema, "schema");
  const target = requireTarget(params.target);
  const ownerStep = typeof params.ownerStep === "string" ? params.ownerStep : null;
  const hasExplicitIdleTimeout = params.idleTimeoutMs != null;
  const idleTimeoutMs = numberOrDefault(params.idleTimeoutMs, DEFAULT_IDLE_MS);
  const hardTimeoutMs = numberOrDefault(params.hardTimeoutMs, DEFAULT_HARD_MS);
  const metadata = isPlainObject(params.metadata) ? params.metadata : null;
  const greeting = typeof params.greeting === "string" && params.greeting.trim() ? params.greeting.trim() : null;
  const idempotencyKey =
    typeof params.idempotencyKey === "string" && params.idempotencyKey ? params.idempotencyKey : undefined;
  // Opt-in muzzle: when the caller passes `lock: true`, hold the chat for this
  // run so the main agent stays silent while we await the reply.
  const lock = params.lock === true;
  // Delivery mode. "inject" delivers straight into a driving AGENT session's
  // transcript (stays in flows — never creates a human inbox item).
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
  const tb = run.triggeredBy as { kind?: string; ref?: string } | undefined;
  const smoke = tb?.kind === "validation" || /acceptance_smoke|flow\.build/.test(tb?.ref ?? "");

  void skillNames;
  const goal = goalText;

  // INJECT delivery: stays internal to flow runs (A1/D13). Never creates an inbox item.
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

  const askMetadata = {
    ...metadata,
    urgency,
    ...(urgentReason ? { reason: urgentReason } : {}),
  };
  const correlationId = idempotencyKey ?? `cor_${randomUUID().replace(/-/g, "")}`;
  const rawSubject = (askMetadata as { subject?: unknown }).subject;
  const subject = typeof rawSubject === "string" && rawSubject.trim() ? rawSubject.trim() : undefined;

  // Unified inbox path (N-14, D1/D5/D10/D13): every one-shot flow ask addressed
  // to any contact (primary operator, teammate, or customer) enters the one inbox
  // (`operator_requests`) and delivers through the unified router (`router.ts`).
  const contactTarget = resolveContactTarget(target);
  if (!contactTarget.ok) {
    return { error: contactTarget.error, message: contactTarget.message };
  }

  if (!smoke && contactTarget.kind !== "direct") {
    const { contact, isOperator } = contactTarget;

    // Non-operator contacts have no Arc inbox login (A6/P3-10): if their card
    // has no reachable channel row for this level, refuse cleanly with
    // `no_destination` without creating an orphaned inbox item.
    if (!isOperator && contact) {
      const routePreview = resolveContactRouteRows({
        contactId: contact.id,
        level: urgency,
      });
      if (routePreview.rows.length === 0) {
        return {
          error: "no_destination",
          message:
            `Cannot ask: no reachable channel for this target. Contact ${contact.id} (${contact.displayName}) has no reachable channel for level='${urgency}' (no_route). ` +
            `Add a verified channel to the contact (see contacts-manage) or use target.kind='channel' with explicit channel + to.`,
        };
      }
    }

    ensureFlowOperatorCallbackRegistered();
    const plainQuestion = renderQuestionMessage({ goal, schema });
    let posted: Awaited<ReturnType<typeof askOperatorRegistry>>;
    const rawOwnerAgent =
      typeof params.ownerAgentId === "string"
        ? params.ownerAgentId.trim().toLowerCase()
        : typeof (metadata as { ownerAgentId?: unknown } | null)?.ownerAgentId === "string"
          ? (metadata as { ownerAgentId: string }).ownerAgentId.trim().toLowerCase()
          : "";
    const declaredOwnerAgentId =
      rawOwnerAgent &&
      rawOwnerAgent !== "passthrough" &&
      rawOwnerAgent !== "engram" &&
      /^[a-z0-9][a-z0-9_-]{0,63}$/.test(rawOwnerAgent)
        ? rawOwnerAgent
        : undefined;
    try {
      const registryParams: AskOperatorParams = {
        question: plainQuestion,
        source: {
          kind: "flow",
          runId: ownerRunId,
          dispatchId: correlationId,
          stepName: ownerStep ?? "ask_human",
          ...(declaredOwnerAgentId ? { ownerAgentId: declaredOwnerAgentId } : {}),
        },
        urgency,
        ...(urgentReason ? { reason: urgentReason } : {}),
        timeoutMs: hardTimeoutMs,
        ...(contact ? { recipientContactId: contact.id, recipientDisplayName: contact.displayName } : {}),
        ...(run.flowName ? { flowName: run.flowName } : {}),
        ...(subject ? { subject } : {}),
      };
      posted = await askOperatorRegistry(registryParams);
    } catch (err) {
      return {
        error: "send_failed",
        message: `Failed to post flow inbox question: ${(err as Error).message}`,
      };
    }

    // For a non-operator contact, if every attempted channel failed to deliver,
    // cancel the newly created inbox item so no undelivered pending item lingers.
    if (!isOperator && posted.notifiedChannels.length === 0) {
      await cancelOperatorRequest({
        requestId: posted.requestId,
        reason: "flow_ask_send_failed",
      }).catch(() => {});
      const detail =
        posted.failedChannels.map((entry) => `${entry.channel}: ${entry.error}`).join(", ") || "no channel delivered";
      return {
        error: "send_failed",
        message: `Failed to send question to ${contact?.displayName ?? "contact"}: ${detail}`,
      };
    }

    const deliveredDestinations = resolveDeliveredPhysicalDestinations({
      requestId: posted.requestId,
      notifiedChannels: posted.notifiedChannels,
      contact,
      level: urgency,
    });
    const dest = deliveredDestinations[0] ?? null;

    for (const delivered of deliveredDestinations) {
      warnEmailAllowFromIfNeeded(api, ownerRunId, delivered);
    }

    if (lock && dest) {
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

    // When no physical external channel was delivered yet (e.g. operator under
    // Sleep/Home/Work-Low, or Work Normal starting at in-app before escalating),
    // keep `idleTimeoutMs: 0` unless the caller passed one explicitly (P3-9).
    const effectiveIdleTimeoutMs = hasExplicitIdleTimeout ? idleTimeoutMs : dest ? DEFAULT_IDLE_MS : 0;
    const mediatorSessionKey = findActiveSessionForDestination(dest);

    const ask = createAsk({
      correlationId,
      kind: "human",
      ownerRunId,
      ownerStep,
      mediatorSessionKey,
      target: {
        original: target,
        resolved: dest
          ? { ...dest }
          : {
              channel: WEB_UI_NOTIFICATION_CHANNEL_ID,
              address: WEB_UI_NOTIFICATION_CHANNEL_ID,
              ...(contact ? { contactId: contact.id, displayName: contact.displayName } : {}),
            },
        ...(deliveredDestinations.length > 1 ? { resolvedDestinations: deliveredDestinations } : {}),
        pattern: mediatorSessionKey ? "A" : "channel_send",
      },
      goal,
      schema,
      idleTimeoutMs: effectiveIdleTimeoutMs,
      hardTimeoutMs,
      metadata: { ...askMetadata, operatorRequestId: posted.requestId },
    });

    api.logger?.info?.(
      `[runtime ask_human] posted flow inbox question requestId=${posted.requestId}` +
        (contact ? ` recipient=${contact.id}` : "") +
        ` channels=${posted.notifiedChannels.join(",") || "inbox"}` +
        ` correlationId=${correlationId}`,
    );
    void greeting;
    return { correlationId: ask.correlationId };
  }

  // Direct channel / session targets and build acceptance smoke runs stay on
  // the direct path (no contact card or external sends suppressed for smoke).
  const resolution = await resolveAskTarget(api, target, {
    workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
    urgency,
  });
  if (!resolution.ok) {
    return { error: resolution.code, message: resolution.message };
  }

  let resolvedPattern: "A" | "channel_send" = "channel_send";
  let dest: { channel: string; accountId?: string; address: string; contactId?: string } | null = null;
  if (resolution.pattern === "A") {
    resolvedPattern = "A";
    dest = pickDest(resolution.resolved);
  } else if (resolution.resolved) {
    resolvedPattern = "channel_send";
    dest = pickDest(resolution.resolved);
  }
  if (!dest) {
    if (smoke) {
      resolvedPattern = "channel_send";
      dest = { channel: "email", address: "smoke@acceptance.local" };
    } else {
      return {
        error: "no_destination",
        message:
          `Cannot ask: no reachable channel for this target. ${"reason" in resolution ? resolution.reason : "the resolved destination has no channel/address"}. ` +
          `Add a verified channel to the contact (see contacts-manage) or use target.kind='channel' with explicit channel + to.`,
      };
    }
  }

  if (!smoke) {
    warnEmailAllowFromIfNeeded(api, ownerRunId, dest);
  }

  const renderedQuestion = formatTextWithUrgentReason(renderQuestionMessage({ goal, schema }), urgency, urgentReason);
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
        ...(subject ? { subject } : {}),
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
  const subject = typeof params.subject === "string" && params.subject.trim() ? params.subject.trim() : undefined;

  const contactTarget = resolveContactTarget(target);
  if (!contactTarget.ok) {
    return { error: contactTarget.error, message: contactTarget.message };
  }

  // Unified inbox path (N-14, D1/D5/D10/D13): every one-shot flow notice to
  // any contact enters `operator_requests` and routes through `router.ts`.
  if (contactTarget.kind !== "direct") {
    const { contact, isOperator } = contactTarget;
    if (!isOperator && contact) {
      const routePreview = resolveContactRouteRows({
        contactId: contact.id,
        level: urgency,
      });
      if (routePreview.rows.length === 0) {
        return {
          error: "notify_no_destination",
          message:
            "notify_human requires a concrete (channel, address) destination — kind='session' targets and " +
            "contacts with no eligible channel row cannot be notified. Pass target.kind='channel' or wire a " +
            "channel row on the contact.",
        };
      }
    }

    const rawRunId = typeof params.runId === "string" && params.runId.trim() ? params.runId.trim() : "";
    const run = rawRunId ? getRun(rawRunId) : null;
    const runId = run?.id ?? (rawRunId || "flow");
    const stepName =
      typeof params.ownerStep === "string" && params.ownerStep.trim() ? params.ownerStep.trim() : "notify_human";
    const dispatchId =
      typeof params.idempotencyKey === "string" && params.idempotencyKey.trim()
        ? params.idempotencyKey.trim()
        : `notify_${randomUUID().replace(/-/g, "")}`;

    try {
      const registryParams: NotifyOperatorParams = {
        message,
        source: { kind: "flow", runId, dispatchId, stepName },
        urgency,
        ...(urgentReason ? { reason: urgentReason } : {}),
        ...(contact ? { recipientContactId: contact.id, recipientDisplayName: contact.displayName } : {}),
        ...(run?.flowName ? { flowName: run.flowName } : {}),
        ...(subject ? { subject } : {}),
        // Only notices addressed to the operator light up the operator's unread bell badge.
        showInBell: isOperator,
      };
      const posted = await notifyOperatorRegistry(registryParams);
      const delivered: Array<{ channel: string; ok: boolean; error?: string }> = [
        ...posted.notifiedChannels.map((channel) => ({ channel, ok: true })),
        ...posted.failedChannels.map((entry) => ({
          channel: entry.channel,
          ok: false,
          error: entry.error,
        })),
      ];
      if (isOperator && !delivered.some((entry) => entry.ok)) {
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

  // Direct channel / session targets stay on the direct path.
  const resolution = await resolveAskTarget(api, target, {
    workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
    urgency,
  });
  if (!resolution.ok) {
    return { error: resolution.code, message: resolution.message };
  }

  const dest = resolution.pattern === "A" ? resolution.resolved : resolution.resolved;
  if (!dest || dest.channel === "session") {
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
