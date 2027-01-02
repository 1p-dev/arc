import { resolveA2aHostedTurn } from "../../a2a/conversation/hosted-turn.js";
import { listAgentEntries } from "../../agents/agent-scope.js";
import { isAgentJailed, resolveAgentLocalResourcePrincipal } from "../../agents/policy/local-resource-principal.js";
import {
  resolveAgentLocalResourcePrincipalFromEntry,
  resolveEffectiveSandboxBlock,
} from "../../canon/agent-local-resource-principal.js";
import {
  CHAT_CHANNEL_ALIASES,
  isReservedChannelConfigKey,
  KNOWN_STATIC_CHANNEL_IDS,
  MCP_CHANNEL_ID,
} from "../../canon/channel-ids.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { normalizeAgentId, normalizeMainKey } from "../../routing/session-key.js";
import { externalDirectChatOf } from "../../sessions/external-direct-chat.js";
import {
  deriveSessionChatType,
  getSubagentDepth,
  isA2aSessionKeyShape,
  isAcpSessionKey,
  isCronSessionKey,
  isFlowdownSessionKey,
  isSubagentSessionKey,
  isVoiceCallExtensionSessionKey,
  isVoiceSessionKey,
  isWellFormedSessionKey,
  parseAgentSessionKey,
} from "../../sessions/session-key-utils.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../../utils/message-channel.js";
import { FALLBACK_AGENT_ID } from "../http-utils.js";
import { isPlatformCallerSessionKeyNamespace } from "../platform-caller.js";

/**
 * First-segment namespaces under `agent:<id>:<first>[:...]` that are never treated as
 * custom operator webchat keys. Includes built-in/extension channel ids (even before
 * channel plugins load), dashboard webchat namespaces (which stay unrecorded), and
 * runtime/protocol namespaces.
 */
const EXCLUDED_CUSTOM_CHAT_FIRST_SEGMENTS: ReadonlySet<string> = new Set([
  "main",
  "aa",
  "dashboard",
  "webchat",
  "a2a",
  "subagent",
  "acp",
  "acp-bridge",
  "software",
  "cron",
  "hook",
  "flowdown",
  "voice",
  "voice-call",
  "sentry",
  "openai",
  "openai-user",
  "share",
  "widget",
  "public",
  "contact",
  "contacts",
  MCP_CHANNEL_ID,
  "email",
  "feishu",
  "feishu-lark",
  "lark",
  "mattermost",
  "teams",
  "nextcloud-talk",
  "nc-talk",
  "nc",
  "nostr",
  "synology-chat",
  "tlon",
  "urbit",
  "twitch",
  "twitch-chat",
  "zl",
  "zlu",
  "dev-fake-channel",
  ...KNOWN_STATIC_CHANNEL_IDS,
  ...Object.keys(CHAT_CHANNEL_ALIASES),
]);

/**
 * Reserved tokens rejected anywhere in `rest` (not only as the first segment), so nested
 * helper, cron, harness, voice, hosted, or public-surface keys can never be stamped.
 */
const EXCLUDED_CUSTOM_CHAT_NESTED_SEGMENTS: ReadonlySet<string> = new Set([
  "a2a",
  "subagent",
  "acp",
  "acp-bridge",
  "software",
  "cron",
  "hook",
  "flowdown",
  "voice",
  "voice-call",
  "sentry",
  "share",
  "widget",
  "public",
]);

function isConfiguredChannelNamespace(cfg: PlayerOneConfig, firstSegment: string): boolean {
  const channels = cfg.channels as Record<string, unknown> | undefined;
  if (!channels || typeof channels !== "object") {
    return false;
  }
  for (const key of Object.keys(channels)) {
    const normalized = key.trim().toLowerCase();
    if (!normalized || isReservedChannelConfigKey(normalized)) {
      continue;
    }
    if (normalized === firstSegment) {
      return true;
    }
  }
  return false;
}

function isLocalPrincipalForCustomChat(cfg: PlayerOneConfig, agentId: string, sessionKey: string): boolean {
  if (agentId === FALLBACK_AGENT_ID || isEngramAgentId(agentId)) {
    return false;
  }
  const agentEntry = listAgentEntries(cfg).find((entry) => normalizeAgentId(entry.id) === agentId);
  const effectiveSandbox = resolveEffectiveSandboxBlock(agentEntry?.sandbox, cfg.agents?.defaults?.sandbox);
  // A custom chat key is never the agent's canonical main session, so `sandbox.mode: "non-main"`
  // resolves to `"sandboxed"` here and is excluded alongside `"all"` and remote principals.
  const principalFromCfg = resolveAgentLocalResourcePrincipalFromEntry({
    runtime: agentEntry?.runtime,
    sandbox: effectiveSandbox,
  });
  if (principalFromCfg !== "local") {
    return false;
  }
  if (isAgentJailed(agentId, { sessionKey })) {
    return false;
  }
  return resolveAgentLocalResourcePrincipal(agentId, { sessionKey }) === "local";
}

/**
 * Pure/fail-closed predicate: whether a brand-new `chat.send` session key created by
 * the operator's own connection is a custom non-dashboard chat key eligible to receive
 * an initial `messageOrigin: "operator"` row stamp.
 *
 * Hard-excludes standard dashboard keys (`main`, `mainKey`, `aa:*`, `dashboard:*`, `webchat:*`),
 * channel DMs (both registered and statically known/configured channels), groups, channels,
 * voice, a2a/hosted, subagent, acp, software, cron, hook, flowdown, sentry, openai, share,
 * widget, public, email, and any jailed, sandboxed (including `non-main`), or non-local agent.
 */
export function isCustomOperatorChatKeyEligibleForOriginStamp(sessionKey: string, cfg: PlayerOneConfig): boolean {
  try {
    const key = sessionKey.trim();
    if (!isWellFormedSessionKey(key)) {
      return false;
    }
    const parsed = parseAgentSessionKey(key);
    if (!parsed?.agentId) {
      return false;
    }
    const rest = parsed.rest.toLowerCase();
    const mainKey = normalizeMainKey(cfg.session?.mainKey);
    if (rest === mainKey || rest === "main") {
      return false;
    }
    if (rest.endsWith(":sentry")) {
      return false;
    }
    const segments = rest.split(":");
    const firstSegment = segments[0] ?? "";
    if (!firstSegment || firstSegment === mainKey || EXCLUDED_CUSTOM_CHAT_FIRST_SEGMENTS.has(firstSegment)) {
      return false;
    }
    if (segments.some((segment) => EXCLUDED_CUSTOM_CHAT_NESTED_SEGMENTS.has(segment))) {
      return false;
    }
    const normalizedChannel = normalizeMessageChannel(firstSegment);
    if (
      isDeliverableMessageChannel(firstSegment) ||
      (normalizedChannel !== undefined && isDeliverableMessageChannel(normalizedChannel)) ||
      isConfiguredChannelNamespace(cfg, firstSegment)
    ) {
      return false;
    }
    if (externalDirectChatOf(key) !== undefined || deriveSessionChatType(key) !== "unknown") {
      return false;
    }
    if (
      isA2aSessionKeyShape(key) ||
      Boolean(resolveA2aHostedTurn(key)) ||
      isSubagentSessionKey(key) ||
      getSubagentDepth(key) > 0 ||
      isAcpSessionKey(key) ||
      isCronSessionKey(key) ||
      isVoiceSessionKey(key) ||
      isVoiceCallExtensionSessionKey(key) ||
      isFlowdownSessionKey(key) ||
      isPlatformCallerSessionKeyNamespace(key)
    ) {
      return false;
    }
    const agentId = normalizeAgentId(parsed.agentId);
    return isLocalPrincipalForCustomChat(cfg, agentId, key);
  } catch {
    return false;
  }
}
