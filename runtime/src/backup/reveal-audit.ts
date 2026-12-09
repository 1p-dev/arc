// Refusal audit for `backup.export.revealCode` before a call reaches the Vault:
// writes to `vault_audit` (`action: "backup_code_reveal"`, `outcome: "denied"`)
// beside the allowed and Vault-denied reveal rows, with per-connection/code
// minute coalescing and bounded/validated item ids so a hostile caller can
// neither flood the audit log nor inject arbitrary or secret values into it.

import type { PlayerOneAuthService } from "../gateway/player-one-auth-service.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { describeRevealActor, type BrowserRevealClient } from "./reauth.js";

const log = createSubsystemLogger("backup-reveal-audit");

export const BACKUP_REVEAL_CODE_METHOD = "backup.export.revealCode";
export const REVEAL_REFUSAL_AUDIT_WINDOW_MS = 60_000;
const MAX_TRACKED_KEYS = 4_096;
const MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW = 100;
const MAX_CONN_ID_CHARS = 128;

const UUID_ITEM_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SHORT_ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_DETAIL_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

interface RevealRefusalLimiterState {
  /** `${connectionKey}\0${detailCode}` -> last audited epoch ms. */
  seen: Map<string, number>;
  /** Rolling window of refusal audit timestamps across all connections. */
  recentWrites: number[];
}

// Stored on globalThis because backup modules can be evaluated in both core and
// plugin jiti module graphs (see backup-state.plugin-graph.test.ts).
const LIMITER_KEY = Symbol.for("player-one.backup.revealRefusalAuditLimiter");

function limiterState(): RevealRefusalLimiterState {
  return resolveGlobalSingleton<RevealRefusalLimiterState>(LIMITER_KEY, () => ({
    seen: new Map<string, number>(),
    recentWrites: [],
  }));
}

/** Normalizes a refusal code to a bounded safe token, preserving caller codes. */
export function normalizeRevealRefusalDetailCode(code: unknown): string {
  if (typeof code !== "string") {
    return "refused";
  }
  const trimmed = code.trim();
  return SAFE_DETAIL_CODE_RE.test(trimmed) ? trimmed : "refused";
}

/**
 * Validates and bounds an item id for a refusal audit row. Accepts a strict
 * UUID directly (real Vault item ids are UUIDs; 32-char base64url passphrases,
 * move codes, tokens, and hostile strings never match), or resolves a safe
 * short id only when it names an existing Vault item. Returns `undefined` for
 * anything else so hostile or secret-like caller inputs are never echoed.
 */
export function sanitizeRevealAuditItemId(
  raw: unknown,
  resolveExistingItemId?: (candidate: string) => string | undefined,
): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  if (UUID_ITEM_ID_RE.test(trimmed)) {
    return trimmed;
  }
  if (resolveExistingItemId && SAFE_SHORT_ITEM_ID_RE.test(trimmed)) {
    const resolved = resolveExistingItemId(trimmed);
    if (resolved && (UUID_ITEM_ID_RE.test(resolved) || SAFE_SHORT_ITEM_ID_RE.test(resolved))) {
      return resolved;
    }
  }
  return undefined;
}

function connectionRateLimitKey(
  client: BrowserRevealClient | null | undefined,
  actor: { principalType: string; principalId: string },
): string {
  const connId = typeof client?.connId === "string" ? client.connId.trim() : "";
  if (connId) {
    return `conn:${connId.slice(0, MAX_CONN_ID_CHARS)}`;
  }
  return `actor:${actor.principalType}:${actor.principalId}`;
}

/**
 * Synchronously claims one audit slot for `(connectionKey, detailCode)` within
 * `REVEAL_REFUSAL_AUDIT_WINDOW_MS`. Checked and recorded before any async I/O
 * so concurrent burst calls from one connection produce at most one row.
 */
function claimAuditSlot(connectionKey: string, detailCode: string, nowMs: number): boolean {
  const state = limiterState();
  const key = `${connectionKey}\0${detailCode}`;
  const lastAt = state.seen.get(key);
  if (lastAt !== undefined && nowMs >= lastAt && nowMs - lastAt < REVEAL_REFUSAL_AUDIT_WINDOW_MS) {
    return false;
  }
  const cutoff = nowMs - REVEAL_REFUSAL_AUDIT_WINDOW_MS;
  while (state.recentWrites.length > 0 && state.recentWrites[0]! <= cutoff) {
    state.recentWrites.shift();
  }
  if (state.recentWrites.length >= MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW) {
    return false;
  }
  state.seen.delete(key);
  if (state.seen.size >= MAX_TRACKED_KEYS) {
    for (const [trackedKey, seenAt] of state.seen) {
      if (nowMs < seenAt || nowMs - seenAt >= REVEAL_REFUSAL_AUDIT_WINDOW_MS) {
        state.seen.delete(trackedKey);
      }
    }
    if (state.seen.size >= MAX_TRACKED_KEYS) {
      const oldest = state.seen.keys().next().value;
      if (oldest !== undefined) {
        state.seen.delete(oldest);
      }
    }
  }
  state.seen.set(key, nowMs);
  state.recentWrites.push(nowMs);
  return true;
}

/**
 * Records a refused `backup.export.revealCode` call in `vault_audit` (`action:
 * "backup_code_reveal"`, `outcome: "denied"`), subject to per-connection/code
 * minute coalescing. Never throws, and never stores secret values, proofs,
 * headers, or tokens.
 */
export async function recordBackupCodeRevealRefusal(params: {
  client: BrowserRevealClient | null | undefined;
  code: string;
  rawItemId?: unknown;
  /** Test seam for the auth service; uses the process auth service when omitted. */
  service?: PlayerOneAuthService | null;
  /** Test seam for current time; uses `Date.now()` when omitted. */
  nowMs?: number;
  /** Skip `getVaultService()` when the caller already knows the Vault failed. */
  openStoreOnly?: boolean;
}): Promise<boolean> {
  const detailCode = normalizeRevealRefusalDetailCode(params.code);
  const actor = describeRevealActor(params.client, params.service);
  const nowMs = params.nowMs ?? Date.now();
  const connKey = connectionRateLimitKey(params.client, actor);
  if (!claimAuditSlot(connKey, detailCode, nowMs)) {
    return false;
  }
  const candidateItemId = typeof params.rawItemId === "string" ? params.rawItemId.trim() : undefined;
  const context = {
    principalType: actor.principalType,
    principalId: actor.principalId,
    consumer: "backup-code-reveal",
    purpose: "refused operator reveal backup code",
  } as const;
  try {
    const vaultRuntime = await import("../vault/runtime.js");
    if (!params.openStoreOnly) {
      try {
        const vault = await vaultRuntime.getVaultService();
        vault.recordBackupCodeRevealRefusal(context, {
          detailCode,
          itemId: candidateItemId,
        });
        return true;
      } catch {
        // Vault may be locked; fall through to the open VaultStore if present
        // so refusals still land in `vault_audit`.
      }
    }
    const openStore = vaultRuntime.getOpenVaultStoreForMaintenance();
    if (openStore) {
      const sanitizedItemId = sanitizeRevealAuditItemId(candidateItemId, (id) => openStore.resolveItemId(id));
      openStore.appendAudit({
        context,
        action: "backup_code_reveal",
        outcome: "denied",
        itemId: sanitizedItemId,
        detailCode,
      });
      return true;
    }
    return false;
  } catch {
    log.warn("evt=backup_code_reveal_refusal_audit_failed");
    return false;
  }
}

/** Test seam: clear the in-memory refusal audit rate limiter. */
export function resetRevealRefusalAuditLimiterForTests(): void {
  const store = globalThis as Record<PropertyKey, unknown>;
  delete store[LIMITER_KEY];
}
