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
 *   - setConversationLockBindingId — paired with the Player One
 *     session-binding the runtime creates alongside the lock, so we
 *     can later unbind precisely instead of waiting for Player One's
 *     own binding TTL.
 *   - isConversationLocked — called from inbound_claim to decide
 *     whether to swallow the inbound on behalf of the flow.
 *   - releaseConversationLock / releaseConversationLocksByRunId /
 *     clearAllConversationLocks — async variants that unbind the
 *     paired Player One binding before deleting the row. Use these in
 *     preference to the sync variants when the caller can await.
 *   - listConversationLocks — operator visibility.
 *
 * The lock table is small and bounded by TTL. Expired rows get GC'd
 * lazily on read paths; the unbind for those rows is scheduled
 * fire-and-forget so reads stay sync.
 *
 * Moved from the plugin in plugin-migration chunk 16
 * (`src/flowConversationLocks.ts`); the bodies are the plugin's. It lives
 * beside the binding machinery it drives rather than under `channels/operator/`:
 * the operator channel only READS a lock, and every writer is Flowdown's
 * (chunk 17).
 */

import fs from "node:fs";
import path from "node:path";
import { createConversationBindingRecord, unbindConversationBindingRecord } from "../bindings/records.js";
// `getDb` is the name the plugin's `player-one-orchestration-db` seam gave
// `getOrchestrationDb`; kept as an alias so the bodies below are untouched.
import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import { resolvePluginSourceRoots } from "../plugins/roots.js";

export interface ConversationLock {
  channel: string;
  accountId: string;
  conversationId: string;
  flowName: string;
  runId: string | null;
  acquiredAt: number;
  expiresAt: number;
  reason: string | null;
  bindingId: string | null;
}

// PERMANENT, not legacy (verify-76 ruling): every conversation binding row --
// pre-flip and new -- carries this id, and the dispatch path resolves it
// through CORE_SUCCEEDED_PLUGIN_IDS (plugins/core-registrations.ts), the one
// authority for ids the core registrar succeeded. Changing what NEW bindings
// write would be a behaviour change with no payoff while that authority
// exists: old rows keep the id forever, so the mapping must stay either way.
const ORCHESTRATION_PLUGIN_ID = "team-orchestration";

/**
 * The orchestration plugin's root directory, for the DESCRIPTIVE `pluginRoot`
 * field on a binding's metadata.
 *
 * Resolved, never assembled. This used to be
 * `$HOME/.1p/extensions/team-orchestration`, which is right only on a
 * host whose config home is under `$HOME` -- not on a tenant whose state
 * directory is split from it, and not on an image where the plugin ships
 * bundled. `resolvePluginSourceRoots` is the loader's own answer for where
 * plugins live: `global` is `<config dir>/extensions` through the canon
 * (`resolveConfigDir` honours `PLAYER_ONE_STATE_DIR` and otherwise defers to
 * `resolvePlayerOneConfigHome`), and `stock` is the bundled extensions directory the
 * build ships.
 *
 * `PLAYER_ONE_PLUGIN_ROOT` stays first: it is the explicit override, and a
 * process told where the plugin is should not be second-guessed.
 *
 * Global before stock, and the first that EXISTS wins, because the value this
 * replaces named the installed copy -- the one an operator reading a binding
 * row would recognise. When neither exists the global join is still the answer,
 * so the field is always resolver-derived and never hand-built from `$HOME`.
 */
function resolveOrchestrationPluginRoot(): string {
  const override = process.env.PLAYER_ONE_PLUGIN_ROOT?.trim();
  if (override) {
    return override;
  }

  const roots = resolvePluginSourceRoots({});
  const globalRoot = path.join(roots.global, ORCHESTRATION_PLUGIN_ID);
  const candidates = [globalRoot, roots.stock ? path.join(roots.stock, ORCHESTRATION_PLUGIN_ID) : undefined];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // An unreadable root is not worth failing a best-effort bind over.
    }
  }
  return globalRoot;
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
    accountId: (key.accountId ?? "").trim(),
    conversationId: stripChannelPrefix(key.channel, key.conversationId.trim()),
  };
}

function stripChannelPrefix(channel: string, raw: string): string {
  const prefix = `${channel.toLowerCase()}:`;
  return raw.toLowerCase().startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

// Reads expired rows, schedules fire-and-forget unbinds for any that
// carry a bindingId, then deletes them. Kept sync so the existing read
// paths (isConversationLocked, listConversationLocks) don't have to
// become async.
function gcExpired(now: number): void {
  const expired = getDb()
    .prepare(`SELECT bindingId, flowName FROM flow_conversation_locks WHERE expiresAt <= ?`)
    .all(now) as { bindingId: string | null; flowName: string }[];
  if (expired.length === 0) {
    return;
  }
  getDb().prepare("DELETE FROM flow_conversation_locks WHERE expiresAt <= ?").run(now);
  for (const row of expired) {
    if (!row.bindingId) {
      continue;
    }
    fireUnbind(row.bindingId, `lock_expired:${row.flowName}`);
  }
}

function fireUnbind(bindingId: string, reason: string): void {
  // Fire-and-forget. We log on failure but never throw — a failed
  // unbind isn't worth derailing the caller. Player One's binding TTL
  // is the eventual safety net.
  void (async () => {
    try {
      await unbindConversationBindingRecord({ bindingId, reason });
    } catch {
      // intentionally swallowed; binding will TTL-expire if needed
    }
  })();
}

export function acquireConversationLock(
  params: ConversationLockKey & {
    flowName: string;
    runId?: string | null;
    ttlMs?: number;
    reason?: string | null;
    logger?: { info?: (msg: string) => void };
  },
): ConversationLock {
  const key = normaliseKey(params);
  const now = Date.now();
  gcExpired(now);
  const ttl = Math.max(60_000, params.ttlMs ?? DEFAULT_TTL_MS);
  const expiresAt = now + ttl;
  // ON CONFLICT preserves any bindingId already attached (from a
  // previous acquire on this chat). The runtime calls
  // setConversationLockBindingId after a fresh bind succeeds.
  getDb()
    .prepare(`
    INSERT INTO flow_conversation_locks (channel, accountId, conversationId, flowName, runId, acquiredAt, expiresAt, reason, bindingId)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(channel, accountId, conversationId) DO UPDATE SET
      flowName = excluded.flowName,
      runId = excluded.runId,
      acquiredAt = excluded.acquiredAt,
      expiresAt = excluded.expiresAt,
      reason = excluded.reason
  `)
    .run(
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
    bindingId: null,
  };
}

/**
 * Claim a chat for a flow run: acquire the conversation lock AND create the
 * paired Player One session-binding so `inbound_claim` swallows the partner's
 * reply on behalf of the flow (the muzzle — keeps the main agent silent on
 * that chat while the flow awaits). The binding id is persisted on the lock so
 * release/clear can unbind precisely.
 *
 * This is the single source of truth for the lock+bind dance. `channel_send`
 * (outbound on a held chat) and `askHuman` (the agent shape's non-email asks,
 * `lock:true`) both call it. Best-effort throughout: a failed lock or bind is
 * logged, never thrown — the worst case is the main agent also sees the reply,
 * not a crashed flow. The Player One binding TTL is the eventual safety net.
 */
export async function claimConversationForRun(params: {
  channel: string;
  accountId?: string | null;
  /** The conversation/address to hold (may carry a `<channel>:` prefix). */
  conversationId: string;
  flowName: string;
  runId: string;
  workspaceId: string;
  reason?: string;
  ttlMs?: number;
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
}): Promise<void> {
  const ttlMs = params.ttlMs ?? DEFAULT_TTL_MS;
  try {
    acquireConversationLock({
      channel: params.channel,
      accountId: params.accountId ?? null,
      conversationId: params.conversationId,
      flowName: params.flowName,
      runId: params.runId,
      reason: params.reason ?? "flow_claim",
      ttlMs,
      logger: params.logger,
    });
  } catch (err) {
    params.logger?.warn?.(
      `[flow-conversation-lock] acquire failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    // Player One's session-binding adapter is keyed per (channel, accountId);
    // fall back to "main" when none was supplied. The conversation id must be
    // the bare form (no `<channel>:` prefix) — Player One's inbound dispatcher
    // looks bindings up that way. The metadata MUST mark the binding
    // plugin-owned (isPluginOwnedBindingMetadata) or inbound_claim won't fire.
    const bindAccountId = (typeof params.accountId === "string" && params.accountId.trim()) || "main";
    const bareConversationId = params.conversationId.toLowerCase().startsWith(`${params.channel.toLowerCase()}:`)
      ? params.conversationId.slice(params.channel.length + 1)
      : params.conversationId;
    const bindRecord = await createConversationBindingRecord({
      targetSessionKey: `flow:${params.workspaceId}:${params.flowName}`,
      targetKind: "session",
      conversation: { channel: params.channel, accountId: bindAccountId, conversationId: bareConversationId },
      placement: "current",
      metadata: {
        pluginBindingOwner: "plugin",
        pluginId: ORCHESTRATION_PLUGIN_ID,
        pluginName: "Job Orchestration",
        pluginRoot: resolveOrchestrationPluginRoot(),
        summary: `flow-conversation-lock for ${params.flowName}`,
        source: "flow-conversation-lock",
        flowName: params.flowName,
        runId: params.runId,
      },
      ttlMs,
    });
    params.logger?.info?.(
      `[flow-conversation-lock] bound conversation channel=${params.channel} accountId=${bindAccountId} conversationId=${params.conversationId} bindingId=${bindRecord?.bindingId ?? "?"} status=${bindRecord?.status ?? "?"} expiresAt=${bindRecord?.expiresAt ?? "none"}`,
    );
    if (bindRecord?.bindingId) {
      try {
        setConversationLockBindingId(
          { channel: params.channel, accountId: params.accountId ?? null, conversationId: params.conversationId },
          bindRecord.bindingId,
        );
      } catch (err) {
        params.logger?.warn?.(
          `[flow-conversation-lock] persist bindingId failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } catch (err) {
    params.logger?.warn?.(`[flow-conversation-lock] bind failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function setConversationLockBindingId(key: ConversationLockKey, bindingId: string): void {
  const k = normaliseKey(key);
  // If a previous bindingId is being overwritten, unbind the stale one
  // so we don't leak bindings when a flow re-acquires a lock with a
  // fresh bind.
  const prior = getDb()
    .prepare(`
      SELECT bindingId FROM flow_conversation_locks
      WHERE channel = ? AND accountId = ? AND conversationId = ?
    `)
    .get(k.channel, k.accountId, k.conversationId) as { bindingId: string | null } | undefined;
  if (prior?.bindingId && prior.bindingId !== bindingId) {
    fireUnbind(prior.bindingId, "lock_rebound");
  }
  getDb()
    .prepare(`
    UPDATE flow_conversation_locks
    SET bindingId = ?
    WHERE channel = ? AND accountId = ? AND conversationId = ?
  `)
    .run(bindingId, k.channel, k.accountId, k.conversationId);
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

// Async: unbinds any paired Player One binding, then deletes the row.
// Returns true if a row was deleted.
export async function releaseConversationLock(key: ConversationLockKey, reason = "lock_released"): Promise<boolean> {
  const k = normaliseKey(key);
  const row = getDb()
    .prepare(`
      SELECT bindingId FROM flow_conversation_locks
      WHERE channel = ? AND accountId = ? AND conversationId = ?
    `)
    .get(k.channel, k.accountId, k.conversationId) as { bindingId: string | null } | undefined;
  if (!row) {
    return false;
  }
  if (row.bindingId) {
    try {
      await unbindConversationBindingRecord({ bindingId: row.bindingId, reason });
    } catch {
      // best-effort — proceed with the DB delete regardless
    }
  }
  const result = getDb()
    .prepare(`
    DELETE FROM flow_conversation_locks
    WHERE channel = ? AND accountId = ? AND conversationId = ?
  `)
    .run(k.channel, k.accountId, k.conversationId);
  return Number(result.changes ?? 0) > 0;
}

export async function releaseConversationLocksByRunId(runId: string, reason = "run_ended"): Promise<number> {
  const rows = getDb().prepare(`SELECT bindingId FROM flow_conversation_locks WHERE runId = ?`).all(runId) as {
    bindingId: string | null;
  }[];
  if (rows.length === 0) {
    return 0;
  }
  for (const row of rows) {
    if (!row.bindingId) {
      continue;
    }
    try {
      await unbindConversationBindingRecord({ bindingId: row.bindingId, reason });
    } catch {
      // best-effort
    }
  }
  const result = getDb()
    .prepare(`
    DELETE FROM flow_conversation_locks WHERE runId = ?
  `)
    .run(runId);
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

export async function clearAllConversationLocks(reason = "cleared_by_operator"): Promise<number> {
  const rows = getDb().prepare(`SELECT bindingId FROM flow_conversation_locks`).all() as { bindingId: string | null }[];
  for (const row of rows) {
    if (!row.bindingId) {
      continue;
    }
    try {
      await unbindConversationBindingRecord({ bindingId: row.bindingId, reason });
    } catch {
      // best-effort
    }
  }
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
    bindingId: (row.bindingId as string) ?? null,
  };
}
