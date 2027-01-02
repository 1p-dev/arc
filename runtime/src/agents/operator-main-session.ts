import { resolveA2aHostedTurn } from "../a2a/conversation/hosted-turn.js";
import {
  resolveAgentLocalResourcePrincipalFromEntry,
  resolveEffectiveSandboxBlock,
} from "../canon/agent-local-resource-principal.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { normalizeAgentId, normalizeMainKey } from "../routing/session-key.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import {
  deriveSessionChatType,
  isA2aSessionKeyShape,
  isAcpSessionKey,
  isCronSessionKey,
  isFlowdownSessionKey,
  isSubagentSessionKey,
  isVoiceCallExtensionSessionKey,
  isVoiceSessionKey,
  parseAgentSessionKey,
} from "../sessions/session-key-utils.js";
import { agentCreatedSessionRow, originOfSessionRow } from "../sessions/session-origin.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { listAgentEntries } from "./agent-scope.js";
import { isAgentJailed, resolveAgentLocalResourcePrincipal } from "./policy/local-resource-principal.js";
import { isContactsChat } from "./tools/policy/inside-session.js";
import { narrowTurnByScheduledJobMakers, RESERVED_NON_MAIN_SESSION_PREFIXES } from "./turn-origin.js";

const PASSTHROUGH_AGENT_ID = "passthrough";

const JOB_CALLBACK_SOURCE_TOOLS: ReadonlySet<string> = new Set([
  "job-completion",
  "job-cancelled",
  "job-cancelled-stop",
  "job-notice",
]);

const JOB_CALLBACK_SYSTEM_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "job-completion",
  "job-cancelled",
  "job-cancelled-stop",
]);

function isSharedChatEntry(entry: SessionEntry | undefined): boolean {
  const rowOrigin = entry?.origin as { chatType?: unknown } | undefined;
  return (
    entry?.chatType === "group" ||
    entry?.chatType === "channel" ||
    rowOrigin?.chatType === "group" ||
    rowOrigin?.chatType === "channel"
  );
}

function hasExternalStarter(entry: SessionEntry | undefined): boolean {
  return typeof entry?.startedBy === "string" && entry.startedBy.trim().length > 0;
}

function isLocalPrincipalForSession(params: {
  cfg: PlayerOneConfig;
  agentId: string;
  sessionKey: string;
  isCanonicalMainSession: boolean;
}): boolean {
  const { cfg, agentId, sessionKey, isCanonicalMainSession } = params;
  if (agentId === PASSTHROUGH_AGENT_ID || isEngramAgentId(agentId)) {
    return false;
  }
  const agentEntry = listAgentEntries(cfg).find((entry) => normalizeAgentId(entry.id) === agentId);
  const effectiveSandbox = resolveEffectiveSandboxBlock(agentEntry?.sandbox, cfg.agents?.defaults?.sandbox);
  const effectiveMode =
    effectiveSandbox &&
    typeof effectiveSandbox === "object" &&
    typeof (effectiveSandbox as { mode?: unknown }).mode === "string"
      ? (effectiveSandbox as { mode: string }).mode.trim()
      : undefined;
  const principalFromCfg = resolveAgentLocalResourcePrincipalFromEntry({
    runtime: agentEntry?.runtime,
    sandbox: effectiveSandbox,
  });
  const cfgAllowsLocal =
    principalFromCfg === "local" ||
    (principalFromCfg === "sandboxed" && effectiveMode === "non-main" && isCanonicalMainSession);
  if (!cfgAllowsLocal) {
    return false;
  }
  if (isAgentJailed(agentId, { sessionKey })) {
    return false;
  }
  return resolveAgentLocalResourcePrincipal(agentId, { sessionKey }) === "local";
}

function isCleanOperatorMainRow(sessionKey: string, rest: string, entry: SessionEntry | undefined): boolean {
  if (isA2aSessionKeyShape(sessionKey) || Boolean(resolveA2aHostedTurn(sessionKey))) {
    return false;
  }
  if (deriveSessionChatType(sessionKey) !== "unknown" || isContactsChat(sessionKey)) {
    return false;
  }
  if (
    isSubagentSessionKey(sessionKey) ||
    isAcpSessionKey(sessionKey) ||
    isCronSessionKey(sessionKey) ||
    isVoiceSessionKey(sessionKey) ||
    isVoiceCallExtensionSessionKey(sessionKey) ||
    isFlowdownSessionKey(sessionKey)
  ) {
    return false;
  }
  if (RESERVED_NON_MAIN_SESSION_PREFIXES.some((prefix) => rest.startsWith(prefix))) {
    return false;
  }
  if (isSharedChatEntry(entry) || hasExternalStarter(entry)) {
    return false;
  }
  if (agentCreatedSessionRow(sessionKey, entry as Record<string, unknown> | undefined)) {
    return false;
  }
  const rowOrigin = originOfSessionRow(sessionKey, entry);
  return rowOrigin === undefined || rowOrigin === "operator";
}

/**
 * Pure/fail-closed predicate: whether `sessionKey` is a local, non-jailed, non-hosted,
 * non-shared operator main session eligible to carry session-level owner authority on
 * plain inside heartbeats and runtime-vouched operator inter-session or job-callback turns.
 *
 * Fails closed on `session.dmScope === "main"`, outside row origins, external starters,
 * agent-created rows, sandboxed/remote principals, isolated sentry sessions under
 * `sandbox.mode: "non-main"`, or any unreadable store/principal error.
 */
export function isOperatorMainSessionForOwnerAuthority(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  entry?: SessionEntry;
  isolatedSessionKey?: string;
  isolatedEntry?: SessionEntry;
}): boolean {
  try {
    const key = params.sessionKey.trim();
    const parsed = parseAgentSessionKey(key);
    if (!parsed?.agentId) {
      return false;
    }
    const rest = parsed.rest.toLowerCase();
    const mainKey = normalizeMainKey(params.cfg.session?.mainKey);
    if (rest !== mainKey) {
      return false;
    }
    if (params.cfg.session?.dmScope === "main") {
      return false;
    }
    if (!isCleanOperatorMainRow(key, rest, params.entry)) {
      return false;
    }
    const agentId = normalizeAgentId(parsed.agentId);
    if (
      !isLocalPrincipalForSession({
        cfg: params.cfg,
        agentId,
        sessionKey: key,
        isCanonicalMainSession: true,
      })
    ) {
      return false;
    }
    const isolatedKey = params.isolatedSessionKey?.trim();
    if (isolatedKey) {
      const isolatedParsed = parseAgentSessionKey(isolatedKey);
      if (!isolatedParsed || normalizeAgentId(isolatedParsed.agentId) !== agentId) {
        return false;
      }
      if (isolatedKey.toLowerCase() !== `${key.toLowerCase()}:sentry`) {
        return false;
      }
      if (isA2aSessionKeyShape(isolatedKey) || Boolean(resolveA2aHostedTurn(isolatedKey))) {
        return false;
      }
      if (isSharedChatEntry(params.isolatedEntry) || hasExternalStarter(params.isolatedEntry)) {
        return false;
      }
      if (agentCreatedSessionRow(isolatedKey, params.isolatedEntry as Record<string, unknown> | undefined)) {
        return false;
      }
      const isolatedOrigin = originOfSessionRow(isolatedKey, params.isolatedEntry);
      if (isolatedOrigin !== undefined && isolatedOrigin !== "operator") {
        return false;
      }
      if (
        !isLocalPrincipalForSession({
          cfg: params.cfg,
          agentId,
          sessionKey: isolatedKey,
          isCanonicalMainSession: false,
        })
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function hasOutsideScheduledJobMaker(makers: InputProvenance["scheduledJobMakers"]): boolean {
  if (!makers) {
    return false;
  }
  try {
    if (narrowTurnByScheduledJobMakers({ origin: "operator", passedOn: true }, makers).origin !== "operator") {
      return true;
    }
    for (const stamp of Object.values(makers)) {
      const makerSession = stamp?.makerSessionKey?.trim();
      if (!makerSession) {
        continue;
      }
      if (Boolean(resolveA2aHostedTurn(makerSession)) || isContactsChat(makerSession)) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Pure/fail-closed. Whether a runtime-vouched `agent` RPC turn is an operator-originated
 * inter-session teammate message or job callback (`job-completion`, `job-cancelled`,
 * `job-cancelled-stop`, `job-notice`) eligible to inherit session-level owner authority on
 * an unstamped operator main session. Refuses external user, remote peer, withheld-authority,
 * outside-scheduled-job-maker, and non-job system turns.
 */
export function isInsideRuntimeMainSessionTrigger(params: {
  declaredInputProvenance?: InputProvenance;
  inputSystemEntry?: InputSystemEntry;
  inputSystemEntries?: readonly InputSystemEntry[];
}): boolean {
  const provenance = params.declaredInputProvenance;
  if (!provenance || provenance.origin !== "operator" || provenance.ownerAuthorityWithheld === true) {
    return false;
  }
  if (hasOutsideScheduledJobMaker(provenance.scheduledJobMakers)) {
    return false;
  }
  const systemEntries = [
    ...(params.inputSystemEntry !== undefined ? [params.inputSystemEntry] : []),
    ...(params.inputSystemEntries ?? []),
  ];
  if (provenance.kind === "inter_session") {
    return systemEntries.length === 0;
  }
  if (provenance.kind !== "internal_system") {
    return false;
  }
  const sourceTool = provenance.sourceTool?.trim();
  if (!sourceTool || !JOB_CALLBACK_SOURCE_TOOLS.has(sourceTool)) {
    return false;
  }
  if (sourceTool === "job-notice") {
    return systemEntries.length === 0;
  }
  return systemEntries.length > 0 && systemEntries.every((entry) => JOB_CALLBACK_SYSTEM_ENTRY_TYPES.has(entry.type));
}
