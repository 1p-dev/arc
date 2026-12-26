/**
 * A chat whose stored row is there but can't be parsed. Ordinary reads answer it as a chat with no row, so a turn
 * would start it afresh without its account pool and its limits. Every door a turn comes through asks here first and
 * stops, with words that name the way out: a new chat where one can take its place, else the operator's reset.
 */
import { CHAT_CHANNEL_ALIASES, KNOWN_STATIC_CHANNEL_IDS, MCP_CHANNEL_ID } from "../canon/channel-ids.js";
import { DAMAGED_SESSION_ROW_CODE } from "../config/sessions/damaged-row.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { DEFAULT_MAIN_KEY, normalizeMainKey, parseAgentSessionKey } from "../routing/session-key.js";
import { chatKindOf, isCronRunSessionKey, isVoiceSessionKey, normalizeSessionKey } from "./session-key-utils.js";

/** `details.reason` of a refused message, read by the web app. */
export const CHAT_SETTINGS_DAMAGED_REASON = DAMAGED_SESSION_ROW_CODE;

export type DamagedChat = {
  /** A new chat can take this one's place. False for a chat with a fixed address: the main chat, a channel, a job. */
  replaceable: boolean;
};

const PASSTHROUGH_AGENT_ID = "passthrough";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PHONE_VOICE_BARE_RE = /^voice:\+?\d+$/;
const PHONE_VOICE_AGENT_REST_RE = /^voice:\+?\d{7,}$/;

function isFixedWebhookRest(rest: string): boolean {
  if (!rest.startsWith("hook:")) {
    return false;
  }
  const suffix = rest.slice("hook:".length);
  return Boolean(suffix) && !UUID_RE.test(suffix);
}

function isFixedHttpUserRest(rest: string): boolean {
  if (rest.startsWith("openai-user:")) {
    return rest.length > "openai-user:".length;
  }
  if (rest.startsWith("openresponses-user:")) {
    return rest.length > "openresponses-user:".length;
  }
  return false;
}

const KNOWN_CHANNEL_PREFIXES = new Set<string>([
  ...KNOWN_STATIC_CHANNEL_IDS,
  ...Object.keys(CHAT_CHANNEL_ALIASES),
  MCP_CHANNEL_ID,
  "email",
  "feishu",
  "mattermost",
  "nextcloud-talk",
  "nostr",
  "synology-chat",
  "tlon",
  "twitch",
  "dev-fake-channel",
]);

const NON_CHANNEL_NAMESPACES = new Set<string>([
  "aa",
  "dashboard",
  "software",
  "flow-runtime",
  "prepared-task",
  "subagent",
  "acp",
  "flowdown",
  "voice",
  "cron",
  "a2a",
  "hook",
  "openai",
  "openai-user",
  "openresponses",
  "openresponses-user",
  "auto-title",
  "summarise-file",
  "test",
]);

const CHANNEL_PEER_KINDS = new Set<string>(["direct", "dm", "group", "channel"]);

function isFixedAddressChannelRest(rest: string): boolean {
  const segments = rest.split(":");
  if (segments.length < 2 || segments.some((segment) => !segment)) {
    return false;
  }
  const first = segments[0] ?? "";
  if (NON_CHANNEL_NAMESPACES.has(first)) {
    return false;
  }
  if (KNOWN_CHANNEL_PREFIXES.has(first) || CHANNEL_PEER_KINDS.has(first)) {
    return true;
  }
  if (segments.length >= 3 && CHANNEL_PEER_KINDS.has(segments[1] ?? "")) {
    return true;
  }
  if (segments.length >= 4 && CHANNEL_PEER_KINDS.has(segments[2] ?? "")) {
    return true;
  }
  return false;
}

function isFixedAddressChat(sessionKey: string, mainKey?: string): boolean {
  const key = normalizeSessionKey(sessionKey);
  if (!key) {
    return false;
  }
  if (chatKindOf(key) === "helper" || isCronRunSessionKey(key)) {
    return false;
  }
  const configuredMain = mainKey ? normalizeMainKey(mainKey) : DEFAULT_MAIN_KEY;
  if (
    key === "global" ||
    key === "global:sentry" ||
    key === DEFAULT_MAIN_KEY ||
    key === `${DEFAULT_MAIN_KEY}:sentry` ||
    key === configuredMain ||
    key === `${configuredMain}:sentry`
  ) {
    return true;
  }
  if (
    /^cron:[^:]+$/.test(key) ||
    PHONE_VOICE_BARE_RE.test(key) ||
    isFixedHttpUserRest(key) ||
    isFixedWebhookRest(key)
  ) {
    return true;
  }
  const parsed = parseAgentSessionKey(key);
  if (!parsed) {
    return !isVoiceSessionKey(key) && isFixedAddressChannelRest(key);
  }
  if (parsed.agentId === PASSTHROUGH_AGENT_ID) {
    return false;
  }
  if (PHONE_VOICE_AGENT_REST_RE.test(parsed.rest)) {
    return true;
  }
  if (isVoiceSessionKey(key)) {
    return false;
  }
  if (
    parsed.rest === DEFAULT_MAIN_KEY ||
    parsed.rest === `${DEFAULT_MAIN_KEY}:sentry` ||
    parsed.rest === "global:sentry" ||
    parsed.rest === configuredMain ||
    parsed.rest === `${configuredMain}:sentry`
  ) {
    return true;
  }
  if (/^cron:[^:]+$/.test(parsed.rest) || isFixedHttpUserRest(parsed.rest) || isFixedWebhookRest(parsed.rest)) {
    return true;
  }
  return isFixedAddressChannelRest(parsed.rest);
}

/**
 * Only fixed-address chats (an agent's main chat and its isolated heartbeat, channel chats, fixed scheduled job chats,
 * fixed HTTP user keys, phone-by-number keys, and fixed webhooks) are eligible for an operator reset. Every other
 * namespace defaults to replaceable so a new chat takes over instead.
 */
export function isReplaceableChat(sessionKey: string, options?: { mainKey?: string }): boolean {
  return !isFixedAddressChat(sessionKey, options?.mainKey);
}

/**
 * Is the chat's stored row damaged? Checks the exact key first: a healthy row under the exact key is never shadowed by
 * a damaged leftover under another spelling, and a corrupt exact row stops immediately. Only when the exact key is
 * missing are case/alias variants checked. A store that can't be read is asked twice and never stops a chat.
 */
export function readDamagedChat(
  storePath: string | undefined,
  sessionKey: string | undefined,
  options?: { aliasKeys?: readonly string[]; mainKey?: string },
): DamagedChat | undefined {
  const key = sessionKey?.trim();
  if (!storePath || !key) {
    return undefined;
  }
  let exact = SessionStore.getStrict(storePath, key);
  if (exact.state === "unavailable") {
    exact = SessionStore.getStrict(storePath, key);
  }
  if (exact.state === "found" || exact.state === "unavailable") {
    return undefined;
  }
  if (exact.state === "corrupt") {
    return { replaceable: isReplaceableChat(key, { mainKey: options?.mainKey }) };
  }
  if (typeof SessionStore.findDamagedKeys !== "function") {
    return undefined;
  }
  const candidates = new Set<string>([key]);
  if (normalizeSessionKey(key) === "agent:main:main") {
    candidates.add("main");
  }
  for (const candidate of options?.aliasKeys ?? []) {
    const trimmed = candidate.trim();
    if (trimmed) {
      candidates.add(trimmed);
    }
  }
  const candidateList = [...candidates];
  let found = SessionStore.findDamagedKeys(storePath, candidateList);
  if (found.state === "unavailable") {
    found = SessionStore.findDamagedKeys(storePath, candidateList);
  }
  return found.state === "ok" && found.keys.length > 0
    ? { replaceable: isReplaceableChat(key, { mainKey: options?.mainKey }) }
    : undefined;
}

/** What the operator reads on the chat's page. */
export function damagedChatMessage(chat: DamagedChat): string {
  return chat.replaceable
    ? "Arc can't read this chat's settings, so it didn't run. Start a new chat to carry on."
    : "Arc can't read this chat's settings, so it didn't run. Resetting starts a new conversation here; the old messages stay on Arc's disk, but after that no page in Arc opens them. The chat's settings go back to their defaults, so another account pool may pay. It may also be allowed to run more commands than before.";
}
