/**
 * Conversation locks: when a flow takes over a chat (e.g. it asked a
 * question and is waiting for the operator's reply), the main agent
 * shouldn't ALSO see the operator's reply and respond. This module
 * tracks (channel, accountId, conversationId) → flowName/runId locks
 * with TTLs and exposes:
 *
 *   - acquireConversationLock — called when a flow's artifact sends an
 *     outbound, or when a flow processes an inbound. Sets/extends the
 *     lock for the chat.
 *   - isConversationLocked — called from the message_sending hook to
 *     decide whether to cancel the agent's outbound.
 *   - releaseConversationLockByRunId — called when a flow run ends
 *     (agent_end hook) so locks don't persist past their useful life.
 *   - listConversationLocks / clearAllConversationLocks — operator
 *     visibility + kill switch.
 *
 * The lock table is small and bounded by TTL. GC happens lazily on
 * read paths.
 */

import { getDb } from "./db.js";

export interface ConversationLock {
  channel: string;
  accountId: string;
  conversationId: string;
  flowName: string;
  runId: string | null;
  acquiredAt: number;
  expiresAt: number;
  reason: string | null;
}

const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000; // 4h, matches typical WAIT windows

interface ConversationLockKey {
  channel: string;
  accountId?: string | null;
  conversationId: string;
}

function normaliseKey(key: ConversationLockKey): { channel: string; accountId: string; conversationId: string } {
  return {
    channel: key.channel.trim().toLowerCase(),
    accountId: (key.accountId ?? "").toString().trim(),
    conversationId: stripChannelPrefix(key.channel, key.conversationId.toString().trim()),
  };
}

function stripChannelPrefix(channel: string, raw: string): string {
  const prefix = `${channel.toLowerCase()}:`;
  return raw.toLowerCase().startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

function gcExpired(now: number): void {
  getDb()
    .prepare("DELETE FROM flow_conversation_locks WHERE expiresAt <= ?")
    .run(now);
}

export function acquireConversationLock(params: ConversationLockKey & {
  flowName: string;
  runId?: string | null;
  ttlMs?: number;
  reason?: string | null;
  logger?: { info?: (msg: string) => void };
}): ConversationLock {
  const key = normaliseKey(params);
  const now = Date.now();
  gcExpired(now);
  const ttl = Math.max(60_000, params.ttlMs ?? DEFAULT_TTL_MS);
  const expiresAt = now + ttl;
  getDb().prepare(`
    INSERT INTO flow_conversation_locks (channel, accountId, conversationId, flowName, runId, acquiredAt, expiresAt, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(channel, accountId, conversationId) DO UPDATE SET
      flowName = excluded.flowName,
      runId = excluded.runId,
      acquiredAt = excluded.acquiredAt,
      expiresAt = excluded.expiresAt,
      reason = excluded.reason
  `).run(
    key.channel,
    key.accountId,
    key.conversationId,
    params.flowName,
    params.runId ?? null,
    now,
    expiresAt,
    params.reason ?? null,
  );
  params.logger?.info?.(
    `[flow-conversation-lock] acquired channel=${key.channel} accountId=${key.accountId || "*"} conversationId=${key.conversationId} flow=${params.flowName} run=${params.runId ?? "?"} reason=${params.reason ?? "?"} ttlMs=${ttl}`,
  );
  return {
    channel: key.channel,
    accountId: key.accountId,
    conversationId: key.conversationId,
    flowName: params.flowName,
    runId: params.runId ?? null,
    acquiredAt: now,
    expiresAt,
    reason: params.reason ?? null,
  };
}

export function isConversationLocked(key: ConversationLockKey): ConversationLock | null {
  const k = normaliseKey(key);
  const now = Date.now();
  gcExpired(now);
  const row = getDb()
    .prepare(`
      SELECT * FROM flow_conversation_locks
      WHERE channel = ? AND accountId = ? AND conversationId = ?
        AND expiresAt > ?
    `)
    .get(k.channel, k.accountId, k.conversationId, now) as Record<string, unknown> | undefined;
  return row ? rowToLock(row) : null;
}

export function releaseConversationLock(key: ConversationLockKey): boolean {
  const k = normaliseKey(key);
  const result = getDb().prepare(`
    DELETE FROM flow_conversation_locks
    WHERE channel = ? AND accountId = ? AND conversationId = ?
  `).run(k.channel, k.accountId, k.conversationId);
  return Number(result.changes ?? 0) > 0;
}

export function releaseConversationLocksByRunId(runId: string): number {
  const result = getDb().prepare(`
    DELETE FROM flow_conversation_locks WHERE runId = ?
  `).run(runId);
  return Number(result.changes ?? 0);
}

export function listConversationLocks(): ConversationLock[] {
  const now = Date.now();
  gcExpired(now);
  const rows = getDb()
    .prepare("SELECT * FROM flow_conversation_locks WHERE expiresAt > ? ORDER BY expiresAt")
    .all(now) as Record<string, unknown>[];
  return rows.map(rowToLock);
}

export function clearAllConversationLocks(): number {
  const result = getDb().prepare("DELETE FROM flow_conversation_locks").run();
  return Number(result.changes ?? 0);
}

function rowToLock(row: Record<string, unknown>): ConversationLock {
  return {
    channel: row.channel as string,
    accountId: (row.accountId as string) ?? "",
    conversationId: row.conversationId as string,
    flowName: row.flowName as string,
    runId: (row.runId as string) ?? null,
    acquiredAt: Number(row.acquiredAt ?? 0),
    expiresAt: Number(row.expiresAt ?? 0),
    reason: (row.reason as string) ?? null,
  };
}
