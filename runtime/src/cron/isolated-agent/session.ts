import crypto from "node:crypto";
import { sessionAccountSource } from "../../agents/auth-profiles/place-session-account.js";
import { clearBootstrapSnapshotOnSessionRollover } from "../../agents/bootstrap-cache.js";
import { bindPayingSessionRowKey } from "../../agents/routing/session-pool-rule.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  CURRENT_PLAYER_ONE_SESSION_VERSION,
  evaluateSessionFreshness,
  getSessionEntry,
  resolveSessionResetPolicy,
  resolveStorePath,
  resetSessionConversationAccounting,
  type SessionEntry,
} from "../../config/sessions.js";
import { noteFastModeAccount } from "../../config/sessions/fast-mode-account.js";
import { isAcpSessionKey, isSubagentSessionKey } from "../../routing/session-key.js";
import { moreOutsideOrigin, type MessageOrigin } from "../../sessions/message-origin.js";
import { normalizeSessionKey, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { originOfSessionRow } from "../../sessions/session-origin.js";

export function resolveCronSession(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  nowMs: number;
  agentId: string;
  forceNew?: boolean;
  /** Outside origin stamped at the producer onto hook ingress rows so later replies cannot widen them (T-1210). */
  messageOrigin?: MessageOrigin;
  /** Producer-stamped webhook endpoint ID (`whk_...`) or `hooks.mappings` ID for hook ingress rows (T-1210). */
  hookSourceId?: string;
}) {
  const sessionCfg = params.cfg.session;
  const storePath = resolveStorePath(sessionCfg?.store, {
    agentId: params.agentId,
  });
  // Point-query the one entry instead of materialising the whole agent's
  // session map (loadSessionStore) just to read a single row -- the latter
  // blocks the event loop on tenants with many sessions.
  const entry = getSessionEntry(storePath, params.sessionKey);

  // Check if we can reuse an existing session
  let sessionId: string;
  let isNewSession: boolean;
  let systemSent: boolean;

  if (!params.forceNew && entry?.sessionId) {
    // Evaluate freshness using the configured reset policy
    // Cron/webhook sessions use "direct" reset type (1:1 conversation style)
    const resetPolicy = resolveSessionResetPolicy({
      sessionCfg,
      resetType: "direct",
    });
    const freshness = evaluateSessionFreshness({
      updatedAt: entry.updatedAt,
      now: params.nowMs,
      policy: resetPolicy,
    });

    if (freshness.fresh) {
      // Reuse existing session
      sessionId = entry.sessionId;
      isNewSession = false;
      systemSent = entry.systemSent ?? false;
    } else {
      // Session expired, create new
      sessionId = crypto.randomUUID();
      isNewSession = true;
      systemSent = false;
    }
  } else {
    // No existing session or forced new
    sessionId = crypto.randomUUID();
    isNewSession = true;
    systemSent = false;
  }

  clearBootstrapSnapshotOnSessionRollover({
    sessionKey: params.sessionKey,
    previousSessionId: isNewSession ? entry?.sessionId : undefined,
  });

  const normalizedKey = normalizeSessionKey(params.sessionKey);
  const parsedKey = parseAgentSessionKey(normalizedKey);
  // Only stamp hook row origin/source on dedicated `agent:<id>:hook:*` ingress rows (T-1210 D2):
  // routing a hook into a non-hook chat (e.g. `main`) must run that one turn outside without
  // permanently rewriting the operator chat's immutable session row origin to "hook".
  const isHookIngressRow = Boolean(
    parsedKey &&
    !isSubagentSessionKey(normalizedKey) &&
    !isAcpSessionKey(normalizedKey) &&
    parsedKey.rest.startsWith("hook:"),
  );
  const stampHookRow = params.messageOrigin === "hook" && isHookIngressRow;
  const existingOrigin = originOfSessionRow(params.sessionKey, entry);
  const stampedOrigin = stampHookRow
    ? existingOrigin
      ? (moreOutsideOrigin(existingOrigin, "hook") ?? "hook")
      : "hook"
    : undefined;
  const normalizedHookSourceId =
    stampHookRow && typeof params.hookSourceId === "string" && params.hookSourceId.trim()
      ? params.hookSourceId.trim()
      : undefined;

  const resolvedEntry: SessionEntry = {
    // Preserve existing per-session overrides even when rolling to a new sessionId.
    ...entry,
    // Always update these core fields
    sessionId,
    playerOneSessionVersion: isNewSession ? CURRENT_PLAYER_ONE_SESSION_VERSION : entry?.playerOneSessionVersion,
    updatedAt: params.nowMs,
    systemSent,
    ...(stampedOrigin ? { messageOrigin: stampedOrigin } : {}),
    // Always overwrite (or clear) hookSourceId on hook ingress rows so an unnamed hook never inherits a prior trusted id.
    ...(stampHookRow ? { hookSourceId: normalizedHookSourceId } : isNewSession ? { hookSourceId: undefined } : {}),
    // When starting a fresh session (forceNew / isolated), clear delivery routing
    // state inherited from prior sessions. Without this, lastThreadId leaks into
    // the new session and causes announce-mode cron deliveries to post as thread
    // replies instead of channel top-level messages.
    // deliveryContext must also be cleared because normalizeSessionEntryDelivery
    // repopulates lastThreadId from deliveryContext.threadId on store writes.
    ...(isNewSession && {
      sessionFile: undefined,
      lastChannel: undefined,
      lastTo: undefined,
      lastAccountId: undefined,
      lastThreadId: undefined,
      deliveryContext: undefined,
    }),
    // A new session has no warm cache, so the account the placer chose for an earlier one (`auto`) is not carried
    // over: the turn places it again by the pool's rule, as for any new session. An account named on purpose is kept.
    ...(isNewSession &&
      entry &&
      sessionAccountSource(entry) === "auto" && {
        authProfileOverride: undefined,
        authProfileOverrideSource: undefined,
        authProfileOverrideCompactionCount: undefined,
        authProfileMove: undefined,
      }),
  };
  const sessionEntry = isNewSession ? resetSessionConversationAccounting(resolvedEntry) : resolvedEntry;
  if (params.forceNew) {
    // An isolated job starts over on every run, which nobody asked for as a reset: its row keeps its own switch.
    sessionEntry.fastMode = entry?.fastMode;
    sessionEntry.fastModeCostShown = entry?.fastModeCostShown;
    // It was turned on for the account this run no longer has (above).
    const before: Partial<SessionEntry> = { ...entry };
    if (before.authProfileOverride?.trim()) {
      noteFastModeAccount(before, before.authProfileOverride.trim(), params.nowMs);
    }
    sessionEntry.fastModeFor = before.fastModeFor;
  }
  // This row is what the scheduled run pays from: every read of its pool
  // judges the chat by this key, with its parents read fresh, so the pool the
  // run picks and the notice it gives agree (even after a reset gave it a new
  // session id the store doesn't hold yet).
  bindPayingSessionRowKey(sessionEntry, params.sessionKey);
  // `storedEntry` is the row as read: the run writes back only what it changed since (`config/sessions/run-changes.ts`).
  return { storePath, sessionEntry, storedEntry: entry, systemSent, isNewSession };
}
