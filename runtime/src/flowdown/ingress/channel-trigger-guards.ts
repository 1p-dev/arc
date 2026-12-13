// Self-echo suppression, bot-sender filtering, and operator-configurable
// per-conversation / per-subscription fire-rate caps for `channel.message` flow
// triggers. Reuses the shared fixed-window rate limiter (`plugin-sdk/webhook-memory-guards.ts`).

import type { PlayerOneConfig } from "../../config/config.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import {
  createFixedWindowRateLimiter,
  type FixedWindowRateLimiter,
} from "../../plugin-sdk/webhook-memory-guards.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export type ChannelTriggerRateLimits = {
  maxPerConversation: number;
  maxPerSubscription: number;
  windowMs: number;
};

export const DEFAULT_CHANNEL_TRIGGER_RATE_LIMITS: Readonly<ChannelTriggerRateLimits> = Object.freeze({
  maxPerConversation: 10,
  maxPerSubscription: 30,
  windowMs: 60_000,
});

const OUTBOUND_ID_TTL_MS = 120_000;
const OUTBOUND_TEXT_TTL_MS = 30_000;
const MAX_OUTBOUND_TRACKED = 2_048;
const MAX_RATE_LIMITER_CONFIGS = 32;
const MAX_RATE_LIMIT_TRACKED_KEYS = 4_096;

const MESSAGING_ADDRESS_DOMAINS = new Set(["s.whatsapp.net", "g.us", "c.us", "lid", "broadcast", "newsletter"]);

type ChannelTriggerGuardState = {
  /** Outbound messageId -> expiry ms (from flow `channel_send`). */
  outboundMessageIds: Map<string, number>;
  /** Fallback echo fingerprint when an outbound send had no messageId -> expiry ms. */
  outboundTextEchoes: Map<string, number>;
  /** Fixed-window limiter pairs keyed by `maxConv:maxSub:windowMs`. */
  limiters: Map<string, { conversation: FixedWindowRateLimiter; subscription: FixedWindowRateLimiter }>;
};

const GUARD_STATE_KEY = Symbol.for("player-one.flowdown.channel-trigger-guards");

function getGuardState(): ChannelTriggerGuardState {
  return resolveGlobalSingleton(GUARD_STATE_KEY, () => ({
    outboundMessageIds: new Map<string, number>(),
    outboundTextEchoes: new Map<string, number>(),
    limiters: new Map(),
  }));
}

export function resetChannelTriggerGuardsForTests(): void {
  const state = getGuardState();
  state.outboundMessageIds.clear();
  state.outboundTextEchoes.clear();
  for (const pair of state.limiters.values()) {
    pair.conversation.clear();
    pair.subscription.clear();
  }
  state.limiters.clear();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        return parsed;
      }
    }
  }
  return undefined;
}

function canonicalChatToken(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  let addr = raw.trim().toLowerCase();
  if (!addr) {
    return "";
  }
  const colon = addr.indexOf(":");
  if (colon > 0 && /^[a-z0-9_-]+$/i.test(addr.slice(0, colon))) {
    addr = addr.slice(colon + 1);
  }
  const at = addr.lastIndexOf("@");
  if (at > 0 && MESSAGING_ADDRESS_DOMAINS.has(addr.slice(at + 1))) {
    addr = addr.slice(0, at);
  }
  if (addr.startsWith("+")) {
    addr = addr.slice(1);
  }
  return addr;
}

function normalizeTextForEcho(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

function outboundMessageKey(channel: string, accountId: string, messageId: string): string {
  return `${channel.trim().toLowerCase()}:${accountId.trim().toLowerCase()}:${messageId.trim()}`;
}

function outboundTextKey(channel: string, accountId: string, chatId: string, text: string): string {
  return `${channel.trim().toLowerCase()}:${accountId.trim().toLowerCase()}:${canonicalChatToken(chatId)}:${text}`;
}

function pruneExpired(map: Map<string, number>, nowMs: number): void {
  for (const [key, expiresAt] of map) {
    if (expiresAt <= nowMs) {
      map.delete(key);
    }
  }
}

/**
 * Record a message sent by a flow (`channel_send`) so an immediate inbound echo
 * of that same message cannot re-trigger a `channel.message` flow loop.
 */
export function recordFlowChannelOutbound(params: {
  channel: string;
  accountId?: string | null;
  chatId?: string | null;
  text?: string | null;
  messageId?: string | null;
  nowMs?: number;
}): void {
  const channel = params.channel.trim().toLowerCase();
  if (!channel) {
    return;
  }
  const nowMs = params.nowMs ?? Date.now();
  const state = getGuardState();
  const accountId = (params.accountId ?? "").trim().toLowerCase();
  const messageId = (params.messageId ?? "").trim();

  if (messageId) {
    pruneExpired(state.outboundMessageIds, nowMs);
    state.outboundMessageIds.set(outboundMessageKey(channel, accountId, messageId), nowMs + OUTBOUND_ID_TTL_MS);
    if (accountId) {
      state.outboundMessageIds.set(outboundMessageKey(channel, "", messageId), nowMs + OUTBOUND_ID_TTL_MS);
    }
    pruneMapToMaxSize(state.outboundMessageIds, MAX_OUTBOUND_TRACKED);
    return;
  }

  const chat = canonicalChatToken(params.chatId);
  const text = normalizeTextForEcho(params.text);
  if (!chat || !text) {
    return;
  }
  pruneExpired(state.outboundTextEchoes, nowMs);
  state.outboundTextEchoes.set(outboundTextKey(channel, accountId, chat, text), nowMs + OUTBOUND_TEXT_TTL_MS);
  if (accountId) {
    state.outboundTextEchoes.set(outboundTextKey(channel, "", chat, text), nowMs + OUTBOUND_TEXT_TTL_MS);
  }
  pruneMapToMaxSize(state.outboundTextEchoes, MAX_OUTBOUND_TRACKED);
}

/**
 * Remove a provisional text-echo entry once the channel transport returns a
 * concrete outbound messageId (so later human replies with a distinct messageId
 * cannot be mistaken for an echo).
 */
export function clearProvisionalFlowChannelOutboundText(params: {
  channel: string;
  accountId?: string | null;
  chatId?: string | null;
  text?: string | null;
}): void {
  const channel = params.channel.trim().toLowerCase();
  const chat = canonicalChatToken(params.chatId);
  const text = normalizeTextForEcho(params.text);
  if (!channel || !chat || !text) {
    return;
  }
  const state = getGuardState();
  const accountId = (params.accountId ?? "").trim().toLowerCase();
  state.outboundTextEchoes.delete(outboundTextKey(channel, accountId, chat, text));
  if (accountId) {
    state.outboundTextEchoes.delete(outboundTextKey(channel, "", chat, text));
  }
}

export function isSelfEchoChannelMessage(message: Record<string, unknown>, nowMs = Date.now()): boolean {
  const raw = isPlainObject(message.raw) ? message.raw : {};
  const rawMeta = isPlainObject(raw.metadata) ? raw.metadata : {};
  if (message.fromMe === true || raw.fromMe === true || rawMeta.fromMe === true) {
    return true;
  }

  const channel = typeof message.channel === "string" ? message.channel.trim().toLowerCase() : "";
  if (!channel) {
    return false;
  }
  const accountId = typeof message.accountId === "string" ? message.accountId.trim().toLowerCase() : "";
  const messageId = typeof message.messageId === "string" ? message.messageId.trim() : "";
  const state = getGuardState();

  if (messageId) {
    pruneExpired(state.outboundMessageIds, nowMs);
    if (
      state.outboundMessageIds.has(outboundMessageKey(channel, accountId, messageId)) ||
      state.outboundMessageIds.has(outboundMessageKey(channel, "", messageId))
    ) {
      return true;
    }
  }

  const chat = canonicalChatToken(message.chatId ?? message.conversationId);
  const text = normalizeTextForEcho(message.text);
  if (!chat || !text) {
    return false;
  }
  pruneExpired(state.outboundTextEchoes, nowMs);
  return (
    state.outboundTextEchoes.has(outboundTextKey(channel, accountId, chat, text)) ||
    state.outboundTextEchoes.has(outboundTextKey(channel, "", chat, text))
  );
}

export function isBotChannelMessage(message: Record<string, unknown>): boolean {
  const raw = isPlainObject(message.raw) ? message.raw : {};
  const rawMeta = isPlainObject(raw.metadata) ? raw.metadata : {};
  return (
    message.isFromBot === true ||
    message.senderIsBot === true ||
    raw.isFromBot === true ||
    raw.senderIsBot === true ||
    rawMeta.isFromBot === true ||
    rawMeta.senderIsBot === true
  );
}

export function subscriptionAllowsBotMessages(declaration: Record<string, unknown> | undefined): boolean {
  if (!isPlainObject(declaration)) {
    return false;
  }
  if (declaration.allowBots === true) {
    return true;
  }
  const filter = isPlainObject(declaration.filter) ? declaration.filter : undefined;
  return filter?.allowBots === true;
}

export function resolveChannelTriggerRateLimits(params: {
  cfg?: PlayerOneConfig;
  declaration?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
}): ChannelTriggerRateLimits {
  const env = params.env ?? process.env;
  const configured = params.cfg?.channels?.defaults?.triggerRateLimit;
  const decl = isPlainObject(params.declaration) ? params.declaration : undefined;
  const declRate = isPlainObject(decl?.rateLimit)
    ? decl.rateLimit
    : isPlainObject(decl?.filter) && isPlainObject(decl.filter.rateLimit)
      ? decl.filter.rateLimit
      : undefined;

  return {
    maxPerConversation:
      parsePositiveInt(declRate?.maxPerConversation) ??
      parsePositiveInt(env.PLAYER_ONE_CHANNEL_TRIGGER_MAX_PER_CONVERSATION) ??
      parsePositiveInt(configured?.maxPerConversation) ??
      DEFAULT_CHANNEL_TRIGGER_RATE_LIMITS.maxPerConversation,
    maxPerSubscription:
      parsePositiveInt(declRate?.maxPerSubscription) ??
      parsePositiveInt(env.PLAYER_ONE_CHANNEL_TRIGGER_MAX_PER_SUBSCRIPTION) ??
      parsePositiveInt(configured?.maxPerSubscription) ??
      DEFAULT_CHANNEL_TRIGGER_RATE_LIMITS.maxPerSubscription,
    windowMs:
      parsePositiveInt(declRate?.windowMs) ??
      parsePositiveInt(env.PLAYER_ONE_CHANNEL_TRIGGER_WINDOW_MS) ??
      parsePositiveInt(configured?.windowMs) ??
      DEFAULT_CHANNEL_TRIGGER_RATE_LIMITS.windowMs,
  };
}

export function checkChannelTriggerFireRate(params: {
  subscriptionId: string;
  channel: string;
  accountId?: string | null;
  conversationId?: string | null;
  limits: ChannelTriggerRateLimits;
  nowMs?: number;
}): { allowed: true } | { allowed: false; reason: "conversation_rate_limited" | "subscription_rate_limited" } {
  const state = getGuardState();
  const { limits } = params;
  const cfgKey = `${limits.maxPerConversation}:${limits.maxPerSubscription}:${limits.windowMs}`;
  let pair = state.limiters.get(cfgKey);
  if (!pair) {
    pair = {
      conversation: createFixedWindowRateLimiter({
        maxRequests: limits.maxPerConversation,
        windowMs: limits.windowMs,
        maxTrackedKeys: MAX_RATE_LIMIT_TRACKED_KEYS,
      }),
      subscription: createFixedWindowRateLimiter({
        maxRequests: limits.maxPerSubscription,
        windowMs: limits.windowMs,
        maxTrackedKeys: MAX_RATE_LIMIT_TRACKED_KEYS,
      }),
    };
    state.limiters.set(cfgKey, pair);
    pruneMapToMaxSize(state.limiters, MAX_RATE_LIMITER_CONFIGS);
  }

  const nowMs = params.nowMs ?? Date.now();
  const channel = params.channel.trim().toLowerCase() || "unknown";
  const accountId = (params.accountId ?? "").trim().toLowerCase();
  const chat = canonicalChatToken(params.conversationId) || "unknown";
  const convKey = `conv:${params.subscriptionId}:${channel}:${accountId}:${chat}`;
  if (pair.conversation.isRateLimited(convKey, nowMs)) {
    return { allowed: false, reason: "conversation_rate_limited" };
  }
  const subKey = `sub:${params.subscriptionId}`;
  if (pair.subscription.isRateLimited(subKey, nowMs)) {
    return { allowed: false, reason: "subscription_rate_limited" };
  }
  return { allowed: true };
}
