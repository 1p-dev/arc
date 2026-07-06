import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { computeFlowSourceHash, getLatestSuccessfulFlowBuild } from "./flowBuildRegistry.js";
import { startArtifactRun } from "./flowArtifactRunner.js";
import { listFlows } from "./flowList.js";
import {
  deleteFlowTriggerStateForFlow,
  disableFlowTriggers,
  recordFlowTriggerFire,
  setFlowTriggerState,
  type FlowTriggerRuntimeState,
  type FlowTriggerSubscription,
} from "./flowTriggerRegistry.js";
import { requestFlowRunHealing } from "./flowRuntimeHealing.js";
import { releaseConversationLock } from "./flowConversationLocks.js";
import { publishEvent } from "./runtime/eventBus.js";
import { findChannelByAddress } from "./runtime/contacts.js";

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

export function registerFlowTriggerGateway(api: OpenClawPluginApi): void {
  registerFlowChannelMessageHook(api);

  api.registerGatewayMethod("flowdown.triggers.list", withResponse(async () => ({
    subscriptions: await getAllFlowTriggerSubscriptions(),
  })));

  api.registerGatewayMethod("flowdown.triggers.setState", withResponse(async (params) => {
    const id = requiredString(params.id, "id");
    const state = parseState(params.state);
    const subscription = await requireSubscription(id);
    setFlowTriggerState({ subscription, state });
    return { subscription: { ...subscription, state } };
  }));

  api.registerGatewayMethod("flowdown.triggers.killAll", withResponse(async () => {
    const subscriptions = await getAllFlowTriggerSubscriptions();
    return { disabled: disableFlowTriggers(subscriptions) };
  }));

  api.registerGatewayMethod("flowdown.triggers.testFire", withResponse(async (params) => {
    const subscription = await requireSubscription(requiredString(params.id, "id"));
    // For channel triggers, pass `message: <raw inbound>` — the runtime
    // canonicalises via buildChannelMessageTriggerInput so the artifact
    // sees the same shape it sees on real inbound. For other trigger
    // types (cron, webhook), pass `payload` directly.
    let payload: Record<string, unknown> = {};
    if (isPlainObject(params.message)) {
      payload = buildChannelMessageTriggerInput(params.message);
    } else if (isPlainObject(params.payload)) {
      payload = params.payload;
    }
    const outcome = await fireCompiledTrigger(api, subscription, {
      reason: "test_fire",
      payload,
      agentId: typeof params.agentId === "string" ? params.agentId : undefined,
    });
    return { outcome };
  }));

  api.registerGatewayMethod("flowdown.triggers.reregisterFlow", withResponse(async (params) => {
    const workspaceId = requiredString(params.workspaceId, "workspaceId");
    const flowName = requiredString(params.flowName, "flowName");
    const state = params.state == null ? "active" : parseState(params.state);
    const flows = await listFlows({ workspaceId });
    const flow = flows.find((entry) => entry.name === flowName);
    const subscriptions = (flow?.triggers ?? []).map((subscription) => setFlowTriggerState({
      subscription,
      state,
    }));
    return {
      flowName,
      registered: subscriptions.length,
      subscriptions,
      errors: flow?.parseError ? [flow.parseError] : [],
    };
  }));

  api.registerGatewayMethod("flowdown.triggers.unregisterFlow", withResponse(async (params) => {
    const flowName = requiredString(params.flowName, "flowName");
    const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
    return {
      flowName,
      removed: deleteFlowTriggerStateForFlow({ workspaceId, flowName }),
    };
  }));

  api.registerGatewayMethod("flowdown.dispatch_channel_event", withResponse(async (params) => {
    const message = isPlainObject(params.message) ? params.message : {};
    // Real inbound paths fire BOTH dispatchers via the message_received hook
    // (v3 trigger subscriptions + v4 open waits). The plugin SDK has no emit
    // primitive, so we fan out manually here so synthetic dispatch reaches v4.
    const v3Result = await dispatchChannelEvent(api, message, "channel_event");
    const v4Event = publishChannelMessageToV4(message);
    return { ...v3Result, v4Event: v4Event ? { id: v4Event.id, type: v4Event.type } : null };
  }));
}

function publishChannelMessageToV4(message: Record<string, unknown>) {
  const channel = typeof message.channel === "string" ? message.channel : undefined;
  if (!channel) return null;
  const chatId = typeof message.chatId === "string" ? message.chatId
    : typeof message.conversationId === "string" ? message.conversationId
    : undefined;
  return publishEvent({
    type: "channel.message",
    source: `channel:${channel}`,
    payload: {
      channel,
      accountId: typeof message.accountId === "string" ? message.accountId : undefined,
      conversationId: chatId,
      chatId,
      senderId: typeof message.senderId === "string" ? message.senderId
        : typeof message.from === "string" ? message.from : undefined,
      messageId: typeof message.messageId === "string" ? message.messageId : undefined,
      messageType: typeof message.messageType === "string" ? message.messageType : (message.text ? "text" : "unknown"),
      text: typeof message.text === "string" ? message.text
        : typeof message.body === "string" ? message.body
        : typeof message.content === "string" ? message.content : undefined,
    },
  });
}

function registerFlowChannelMessageHook(api: OpenClawPluginApi): void {
  api.on(
    "message_received",
    async (event: unknown, context: unknown) => {
      try {
        const message = normaliseMessageReceivedEvent(event, context);
        if (!message) return;
        if (!claimLiveMessage(message)) return;
        const result = await dispatchChannelEvent(api, message, "message_received");
        const report = isPlainObject(result.report) ? result.report : {};
        if (Number(report.matched ?? 0) > 0 || Number(report.fired ?? 0) > 0) {
          api.logger.info(
            `[flowdown] message_received channel=${message.channel ?? "?"} matched=${report.matched ?? 0} fired=${report.fired ?? 0}`,
          );
        }
      } catch (err) {
        api.logger.warn(`[flowdown] message_received dispatch failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    { priority: 80 },
  );
}

async function dispatchChannelEvent(
  api: OpenClawPluginApi,
  message: Record<string, unknown>,
  reason: string,
): Promise<{ report: Record<string, unknown> }> {
  // Build the canonical trigger input. buildChannelMessageTriggerInput
  // is the single source of truth — also used by testFire and
  // dispatch_channel_event — so the artifact sees the same shape
  // regardless of which path fired the trigger.
  const triggerInput = buildChannelMessageTriggerInput(message);
  const enrichedMessage = triggerInput.message;

  const subscriptions = (await getAllFlowTriggerSubscriptions())
    .filter((subscription) => subscription.state === "active" && subscription.type === "event");
  const outcomes = [];
  for (const subscription of subscriptions) {
    const matched = channelEventMatches(subscription, enrichedMessage);
    if (!matched) {
      outcomes.push({
        subscriptionId: subscription.id,
        flowName: subscription.flowName,
        matched: false,
        fired: false,
      });
      continue;
    }
    const outcome = await fireCompiledTrigger(api, subscription, {
      reason,
      payload: triggerInput,
    });
    outcomes.push({
      subscriptionId: subscription.id,
      flowName: subscription.flowName,
      matched: true,
      fired: outcome.ok,
      runId: outcome.runId,
      error: outcome.error,
    });
  }
  // If an inbound matched at least one flow subscription, the flow has
  // now consumed the operator's reply -- the conversation is handed
  // back to the agent. Release any lock on this chat so the agent is
  // reachable again without waiting for the 4h TTL. If the flow wants
  // another turn of dialogue, its artifact has to call channel_send
  // with awaitReply: true again, which re-acquires a fresh lock.
  const matchedSomething = outcomes.some((outcome) => outcome.matched);
  if (matchedSomething) {
    const channel = typeof message.channel === "string" ? message.channel : "";
    const accountId = typeof message.accountId === "string" ? message.accountId : null;
    const conversationId = typeof message.chatId === "string"
      ? message.chatId
      : typeof message.conversationId === "string"
        ? message.conversationId
        : "";
    if (channel && conversationId) {
      try {
        const released = await releaseConversationLock(
          { channel, accountId, conversationId },
          "flow_consumed_inbound",
        );
        if (released) {
          api.logger?.info?.(
            `[flow-conversation-lock] released after inbound match channel=${channel} accountId=${accountId ?? "*"} conversationId=${conversationId}`,
          );
        }
      } catch (err) {
        api.logger?.warn?.(`[flow-conversation-lock] release-after-match failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return {
    report: {
      total: outcomes.length,
      matched: outcomes.filter((outcome) => outcome.matched).length,
      fired: outcomes.filter((outcome) => outcome.fired).length,
      outcomes,
    },
  };
}

export function normaliseMessageReceivedEvent(event: unknown, context: unknown): Record<string, unknown> | null {
  const eventObject = isPlainObject(event) ? event : {};
  const contextObject = isPlainObject(context) ? context : {};
  const metadata = isPlainObject(eventObject.metadata) ? eventObject.metadata : {};

  const channel = firstString(
    eventObject.channel,
    contextObject.channelId,
    metadata.originatingChannel,
    metadata.provider,
    metadata.surface,
    metadata.channel,
  );
  if (!channel) return null;

  const text = firstString(eventObject.content, eventObject.text, eventObject.body, eventObject.transcript);
  const conversationId = firstString(
    eventObject.conversationId,
    contextObject.conversationId,
    metadata.conversationId,
    metadata.chatId,
    metadata.originatingTo,
    metadata.to,
  );
  const senderId = firstString(eventObject.senderId, metadata.senderId, eventObject.from);
  const messageId = firstString(eventObject.messageId, metadata.messageId);
  const accountId = firstString(eventObject.accountId, contextObject.accountId, metadata.accountId);
  const threadId = firstString(eventObject.threadId, metadata.threadId);
  const isGroup = asBoolean(eventObject.isGroup) ?? asBoolean(metadata.isGroup);
  const timestamp = firstFiniteNumber(eventObject.timestamp, metadata.timestamp);

  return {
    channel,
    accountId,
    chatId: conversationId,
    conversationId,
    senderId,
    messageId,
    messageType: text ? "text" : "unknown",
    text,
    threadId,
    isGroup,
    timestamp,
    raw: eventObject,
  };
}

export async function fireCompiledTrigger(
  api: OpenClawPluginApi,
  subscription: FlowTriggerSubscription,
  params: {
    reason: string;
    payload: Record<string, unknown>;
    trigger?: Record<string, unknown>;
    agentId?: string;
  },
): Promise<{
  ok: boolean;
  runId?: string;
  error?: string;
  buildId?: string;
  /** Set on failures that can NEVER succeed until a new build is accepted --
   *  callers with a schedule (the cron ticker) use it to stop re-firing into
   *  the void. Absent on transient/run-time failures. */
  code?: "no_build" | "artifact_missing";
}> {
  const build = getLatestSuccessfulFlowBuild({
    workspaceId: subscription.workspaceId,
    flowName: subscription.flowName,
  });
  if (!build) {
    const error = "No accepted compiled build exists for this flow. Compile and accept the flow before enabling trigger execution.";
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, code: "no_build" };
  }
  if (!build.artifactAvailable) {
    const error = `Accepted build ${build.id} no longer has available artifact files. Recompile the flow.`;
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, code: "artifact_missing", buildId: build.id };
  }

  const currentHash = computeFlowSourceHash(subscription.flowPath);
  if (build.sourceHash && currentHash && build.sourceHash !== currentHash) {
    const error = "The flow source has changed since the accepted build. Recompile and accept the latest source before running this trigger.";
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, buildId: build.id };
  }
  if (build.sourceHash && !currentHash) {
    const error = "The flow source file could not be read. Trigger execution was not started.";
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, buildId: build.id };
  }

  try {
    const run = await startArtifactRun({
      workspaceId: subscription.workspaceId,
      flowName: subscription.flowName,
      flowPath: subscription.flowPath,
      artifact: build.artifact,
      shape: build.shape,
      input: {
        trigger: {
          id: subscription.id,
          type: subscription.type,
          reason: params.reason,
          declaration: subscription.declaration,
          ...(params.trigger ?? {}),
        },
        payload: params.payload,
      },
      agentId: params.agentId ?? "main",
      triggeredBy: { kind: "trigger", ref: subscription.id },
      buildId: build.id,
      sourceHash: build.sourceHash,
      onRuntimeError: (failure) => requestFlowRunHealing(api, failure),
    });
    recordFlowTriggerFire({ subscription, runId: run.id });
    return { ok: true, runId: run.id, buildId: build.id };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, buildId: build.id };
  }
}

export async function getAllFlowTriggerSubscriptions(params: { workspaceId?: string } = {}): Promise<FlowTriggerSubscription[]> {
  const flows = await listFlows({ workspaceId: params.workspaceId });
  return flows.flatMap((flow) => flow.triggers);
}

async function requireSubscription(id: string): Promise<FlowTriggerSubscription> {
  const subscription = (await getAllFlowTriggerSubscriptions()).find((entry) => entry.id === id || entry.subscriptionId === id);
  if (!subscription) throw new Error(`trigger subscription not found: ${id}`);
  return subscription;
}

function channelEventMatches(subscription: FlowTriggerSubscription, message: Record<string, unknown>): boolean {
  const filter = isPlainObject(subscription.declaration.filter)
    ? subscription.declaration.filter
    : inferChannelFilterFromTriggerText(subscription.declaration);
  if (!hasUsableChannelFilter(filter)) return false;
  const source = typeof filter.source === "string" ? filter.source.trim().toLowerCase() : "";
  if (source && source !== "channel") return false;
  const expectedChannel = typeof filter.channel === "string" ? filter.channel : null;
  const expectedAccountId = typeof filter.accountId === "string" ? filter.accountId : null;
  const expectedChatId = typeof filter.chatId === "string" ? filter.chatId : null;
  const expectedType = typeof filter.messageType === "string" ? filter.messageType : null;
  if (expectedChannel && expectedChannel !== "*" && message.channel !== expectedChannel) return false;
  if (expectedAccountId && expectedAccountId !== "*" && message.accountId !== expectedAccountId) return false;
  if (expectedChatId && expectedChatId !== "*" && !chatIdMatches(expectedChatId, message)) return false;
  if (expectedType && expectedType !== "*" && message.messageType !== expectedType) return false;
  if (Array.isArray(filter.from) && filter.from.length > 0) {
    const allowed = new Set(filter.from.filter((entry): entry is string => typeof entry === "string"));
    if (!allowed.has(String(message.senderId ?? ""))) return false;
  }
  const text = typeof message.text === "string" ? message.text : "";
  const exactText = typeof filter.text === "string" ? filter.text : null;
  if (exactText && !matchesTextFilter(exactText, text)) return false;
  const regex = typeof filter.textRegex === "string" ? filter.textRegex : null;
  if (regex) {
    try {
      if (!new RegExp(regex, "i").test(text)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function inferChannelFilterFromTriggerText(declaration: Record<string, unknown>): Record<string, unknown> {
  const text = firstString(declaration.eventText, declaration.description, declaration.triggerText) ?? "";
  const lower = text.toLowerCase();
  const channel = inferChannelName(lower);
  if (channel) {
    return {
      source: "channel",
      channel,
      messageType: lower.includes("message") || lower.includes("text") ? "text" : undefined,
    };
  }
  if (/\b(any|all)\s+(inbound\s+)?(channel|conversation|chat)\s+messages?\b/.test(lower)) {
    return { source: "channel", channel: "*" };
  }
  const mentionsMessageReceipt = /\b(incoming|inbound|new|received|receive[sd]?)\b/.test(lower)
    && /\b(messages?|texts?|chat|conversation)\b/.test(lower);
  const mentionsExternalChannel = /\b(external\s+channel|channel|chat|conversation|person|people|user|customer|sender)\b/.test(lower);
  if (mentionsMessageReceipt && mentionsExternalChannel) {
    return { source: "channel", channel: "*", messageType: "text" };
  }
  return {};
}

function inferChannelName(text: string): string | undefined {
  if (/\btelegram\b/.test(text)) return "telegram";
  if (/\bslack\b/.test(text)) return "slack";
  if (/\bwhats\s*app\b|\bwhatsapp\b/.test(text)) return "whatsapp";
  if (/\bweb\s*chat\b|\bwebchat\b/.test(text)) return "webchat";
  if (/\bemail\b|\be-mail\b/.test(text)) return "email";
  return undefined;
}

/**
 * Match an expected chatId against a normalised inbound message.
 *
 * Channel adapters deliver `chatId`/`conversationId` as `<channel>:<id>`
 * (e.g. `telegram:555000123`), but flow manifest filters often store the
 * bare id (`555000123`). Accept any of: exact match, prefix-stripped
 * match, or expected-prefix-added match — so the dispatcher matches in
 * either direction regardless of which form the compiler wrote.
 */
function chatIdMatches(expected: string, message: Record<string, unknown>): boolean {
  const candidates = [message.chatId, message.conversationId]
    .map((v) => typeof v === "string" ? v : "")
    .filter(Boolean);
  if (candidates.length === 0) return false;

  const channelPrefix = typeof message.channel === "string" && message.channel
    ? `${message.channel}:`
    : null;
  const expectedBare = expected.includes(":") ? expected.slice(expected.indexOf(":") + 1) : expected;
  const expectedWithPrefix = channelPrefix ? `${channelPrefix}${expectedBare}` : expected;

  for (const candidate of candidates) {
    if (candidate === expected) return true;
    if (candidate === expectedBare) return true;
    if (candidate === expectedWithPrefix) return true;
    const candidateBare = candidate.includes(":") ? candidate.slice(candidate.indexOf(":") + 1) : candidate;
    if (candidateBare === expectedBare) return true;
  }
  return false;
}

function hasUsableChannelFilter(filter: Record<string, unknown>): boolean {
  if (typeof filter.channel === "string" && filter.channel.trim()) return true;
  if (typeof filter.accountId === "string" && filter.accountId.trim()) return true;
  if (typeof filter.chatId === "string" && filter.chatId.trim()) return true;
  if (Array.isArray(filter.from) && filter.from.some((entry) => typeof entry === "string" && entry.trim())) return true;
  if (typeof filter.text === "string" && filter.text.trim()) return true;
  if (typeof filter.textRegex === "string" && filter.textRegex.trim()) return true;
  return false;
}

function matchesTextFilter(filterText: string, text: string): boolean {
  if (!filterText.includes("*") && !filterText.includes("?")) return text === filterText;
  const escaped = filterText
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(text);
}

function withResponse(fn: (params: Record<string, unknown>) => Promise<unknown>): GatewayHandler {
  return async ({ params, respond }) => {
    try {
      respond(true, await fn((params ?? {}) as Record<string, unknown>));
    } catch (err) {
      respond(false, {
        error: "flow_trigger_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

function parseState(value: unknown): FlowTriggerRuntimeState {
  if (value === "active" || value === "draft" || value === "disabled") return value;
  throw new Error("state must be active, draft, or disabled");
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

/**
 * Lift email-style header lines out of the inbound message text into
 * structured envelope fields. The email channel adapter prepends a
 * "Subject: ... / From: ... / Auth: ..." block to the body so chat-
 * style consumers can see those fields; flow triggers want them as
 * structured payload.message.{subject,from,auth} instead of having
 * to parse text. Idempotent and harmless for channels that don't use
 * the convention — non-matching messages pass through unchanged.
 */
function enrichInboundEnvelope(message: Record<string, unknown>): Record<string, unknown> {
  const text = typeof message.text === "string" ? message.text : null;
  if (!text) return message;

  // Match leading "Header: value\n" lines until a blank line. Only the
  // three canonical email headers (Subject, From, Auth) are recognised;
  // anything else stays in the body so we don't silently drop content.
  const HEADER_RE = /^(Subject|From|Auth):\s*(.+)$/;
  const lines = text.split("\n");
  const headers: Record<string, string> = {};
  let bodyStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === "") {
      // Blank line: end of header block IF we saw at least one header.
      if (Object.keys(headers).length > 0) {
        bodyStart = i + 1;
      }
      break;
    }
    const m = line.match(HEADER_RE);
    if (!m) break; // First non-blank, non-header line ends parsing — no enrichment for this message.
    headers[m[1].toLowerCase()] = m[2].trim();
  }
  if (Object.keys(headers).length === 0) return message;

  const cleanText = lines.slice(bodyStart).join("\n");
  const enriched: Record<string, unknown> = { ...message, text: cleanText, rawText: text };

  if (headers.subject) enriched.subject = headers.subject;
  if (headers.from) {
    // "Jane <jane@example.com>" or "jane@example.com"
    const nameAddr = headers.from.match(/^(.+?)\s*<([^>]+)>$/);
    if (nameAddr) {
      enriched.from = { name: nameAddr[1].trim(), address: nameAddr[2].trim() };
    } else {
      enriched.from = { address: headers.from };
    }
  }
  if (headers.auth) {
    // "dmarc=none spf=none dkim=none"
    const auth: Record<string, string> = {};
    for (const part of headers.auth.split(/\s+/)) {
      const eq = part.indexOf("=");
      if (eq > 0) auth[part.slice(0, eq).toLowerCase()] = part.slice(eq + 1);
    }
    if (Object.keys(auth).length > 0) enriched.auth = auth;
  }
  return enriched;
}

/**
 * Single source of truth for building the trigger input payload from a
 * raw channel-message inbound. Used by:
 *   1. dispatchChannelEvent (real inbound via message_received hook)
 *   2. flowdown.dispatch_channel_event RPC (synthetic dispatch)
 *   3. flowdown.triggers.testFire RPC (agent-fired trigger)
 *   4. flow_triggers_fire tool (agent-fired trigger via tool)
 *
 * Returns the canonical trigger payload: `{message, contactId}` where
 * `message` carries the channel envelope + enriched headers, and
 * `contactId` is the resolved contact for the sender (null if no
 * registered contact matches).
 */
export function buildChannelMessageTriggerInput(
  rawMessage: Record<string, unknown>,
): { message: Record<string, unknown>; contactId: string | null } {
  const message = enrichInboundEnvelope(rawMessage);
  return { message, contactId: resolveContactId(message) };
}

function resolveContactId(message: Record<string, unknown>): string | null {
  const channel = typeof message.channel === "string" ? message.channel : null;
  const senderId = typeof message.senderId === "string" ? message.senderId : null;
  if (!channel || !senderId) return null;
  const account = typeof message.accountId === "string" ? message.accountId : undefined;
  try {
    const hit = findChannelByAddress({ channel, address: senderId, account });
    return hit?.contact.id ?? null;
  } catch {
    return null;
  }
}

function firstFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  return undefined;
}

function claimLiveMessage(message: Record<string, unknown>): boolean {
  const seen = getLiveMessageDedupe();
  const now = Date.now();
  for (const [key, expiresAt] of seen) {
    if (expiresAt <= now) seen.delete(key);
  }
  const channel = typeof message.channel === "string" ? message.channel : "";
  const accountId = typeof message.accountId === "string" ? message.accountId : "";
  const chatId = typeof message.chatId === "string" ? message.chatId : "";
  const messageId = typeof message.messageId === "string" ? message.messageId : "";
  const text = typeof message.text === "string" ? message.text : "";
  const timestamp = typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
    ? String(message.timestamp)
    : "";
  const key = [channel, accountId, chatId, messageId || `${timestamp}:${text}`].join(":");
  if (!channel || !key.trim()) return false;
  if (seen.has(key)) return false;
  seen.set(key, now + 60_000);
  return true;
}

function getLiveMessageDedupe(): Map<string, number> {
  const root = globalThis as typeof globalThis & { __flowdownLiveMessageDedupe?: Map<string, number> };
  if (!root.__flowdownLiveMessageDedupe) root.__flowdownLiveMessageDedupe = new Map();
  return root.__flowdownLiveMessageDedupe;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
