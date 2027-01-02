import type { PlayerOneConfig } from "../../config/config.js";
import { canonicalizeMainSessionAlias, resolveMainSessionKey } from "../../config/sessions/main-session.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { normalizeAgentId, normalizeMainKey, parseAgentSessionKey } from "../../routing/session-key.js";
import { ACP_ERROR_CODES, AcpRuntimeError } from "../runtime/errors.js";
import type { AcpSessionResolution } from "./manager.types.js";

export function resolveAcpAgentFromSessionKey(sessionKey: string, fallback = "main"): string {
  const parsed = parseAgentSessionKey(sessionKey);
  return normalizeAgentId(parsed?.agentId ?? fallback);
}

export function resolveMissingMetaError(sessionKey: string): AcpRuntimeError {
  return new AcpRuntimeError(
    "ACP_SESSION_INIT_FAILED",
    `ACP metadata is missing for ${sessionKey}. Open a new chat with the harness agent.`,
  );
}

export function resolveAcpSessionResolutionError(resolution: AcpSessionResolution): AcpRuntimeError | null {
  if (resolution.kind === "ready") {
    return null;
  }
  if (resolution.kind === "stale" || resolution.kind === "native") {
    return resolution.error;
  }
  return new AcpRuntimeError("ACP_SESSION_INIT_FAILED", `Session is not ACP-enabled: ${resolution.sessionKey}`);
}

export function requireReadySessionMeta(resolution: AcpSessionResolution): SessionAcpMeta {
  if (resolution.kind === "ready") {
    return resolution.meta;
  }
  throw resolveAcpSessionResolutionError(resolution);
}

export function normalizeSessionKey(sessionKey: string): string {
  return sessionKey.trim();
}

export function canonicalizeAcpSessionKey(params: { cfg: PlayerOneConfig; sessionKey: string }): string {
  const normalized = normalizeSessionKey(params.sessionKey);
  if (!normalized) {
    return "";
  }
  const lowered = normalized.toLowerCase();
  if (lowered === "global" || lowered === "unknown") {
    return lowered;
  }
  const parsed = parseAgentSessionKey(lowered);
  if (parsed) {
    return canonicalizeMainSessionAlias({
      cfg: params.cfg,
      agentId: parsed.agentId,
      sessionKey: lowered,
    });
  }
  const mainKey = normalizeMainKey(params.cfg.session?.mainKey);
  if (lowered === "main" || lowered === mainKey) {
    return resolveMainSessionKey(params.cfg);
  }
  return lowered;
}

export function normalizeActorKey(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

export function normalizeAcpErrorCode(code: string | undefined): AcpRuntimeError["code"] {
  if (!code) {
    return "ACP_TURN_FAILED";
  }
  const normalized = code.trim().toUpperCase();
  for (const allowed of ACP_ERROR_CODES) {
    if (allowed === normalized) {
      return allowed;
    }
  }
  return "ACP_TURN_FAILED";
}

/**
 * The error a runtime's `error` event fails its turn with: its code (normalised), its message, and a coding harness's
 * structured mid-turn `endReason`, which only the harness client sets and the lead's notice carries, and the limit
 * behind it (`limitText`), and that it is a refusal Arc understands (`knownRefusal`).
 */
export function acpErrorFromTurnEvent(event: {
  code?: string;
  message?: string;
  endReason?: string;
  limitText?: string;
  knownRefusal?: true;
  failoverReason?: string;
}): AcpRuntimeError {
  return new AcpRuntimeError(
    normalizeAcpErrorCode(event.code),
    event.message?.trim() || "ACP turn failed before completion.",
    {
      ...(typeof event.endReason === "string" ? { endReason: event.endReason } : {}),
      ...(typeof event.limitText === "string" ? { limitText: event.limitText } : {}),
      ...(event.knownRefusal === true ? { knownRefusal: true as const } : {}),
      ...(typeof event.failoverReason === "string" ? { failoverReason: event.failoverReason } : {}),
    },
  );
}

export function createUnsupportedControlError(params: { backend: string; control: string }): AcpRuntimeError {
  return new AcpRuntimeError(
    "ACP_BACKEND_UNSUPPORTED_CONTROL",
    `ACP backend "${params.backend}" does not support ${params.control}.`,
  );
}

export const DEFAULT_ACP_PROCESS_IDLE_MINUTES = 20;
export const DEFAULT_ACP_DONE_PROCESS_IDLE_SECONDS = 30;

export function resolveRuntimeIdleTtlMs(cfg: PlayerOneConfig): number {
  const ttlMinutes = cfg.acp?.runtime?.ttlMinutes;
  if (typeof ttlMinutes !== "number" || !Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
    return 0;
  }
  return Math.round(ttlMinutes * 60 * 1000);
}

/**
 * Idle timeout in ms before a per-session harness adapter process is ended while keeping the session resumable.
 * Defaults to 20 minutes when omitted; 0 disables idle reaping.
 */
export function resolveOwnProcessIdleMs(cfg: PlayerOneConfig): number {
  const minutes = cfg.acp?.runtime?.processIdleMinutes;
  if (minutes === undefined) {
    return DEFAULT_ACP_PROCESS_IDLE_MINUTES * 60 * 1000;
  }
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
    return 0;
  }
  return Math.round(minutes * 60 * 1000);
}

/**
 * Idle timeout in ms before a per-session harness adapter process whose turn ended with no open wait is ended while
 * keeping the session resumable. Defaults to 30 seconds when omitted; 0 disables done-session fast reaping.
 */
export function resolveDoneProcessIdleMs(cfg: PlayerOneConfig): number {
  const seconds = cfg.acp?.runtime?.doneProcessIdleSeconds;
  if (seconds === undefined) {
    return DEFAULT_ACP_DONE_PROCESS_IDLE_SECONDS * 1000;
  }
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return 0;
  }
  return Math.round(seconds * 1000);
}

export function hasLegacyAcpIdentityProjection(meta: SessionAcpMeta): boolean {
  const raw = meta as Record<string, unknown>;
  return (
    Object.hasOwn(raw, "backendSessionId") ||
    Object.hasOwn(raw, "agentSessionId") ||
    Object.hasOwn(raw, "sessionIdsProvisional")
  );
}
