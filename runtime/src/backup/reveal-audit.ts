// Refusal audit for `backup.export.revealCode` before a call reaches the Vault:
// writes to `vault_audit` (`action: "backup_code_reveal"`, `outcome: "denied"`)
// beside the allowed and Vault-denied reveal rows, with per-connection/code
// minute coalescing and bounded/validated item ids so a hostile caller can
// neither flood the audit log nor inject arbitrary or secret values into it.
// Uses only an already-open VaultService or VaultStore so a refused request can
// never create `vault.db` or mint key material as a side effect.

import type { PlayerOneAuthService } from "../gateway/player-one-auth-service.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { normalizeRevealRefusalDetailCode, sanitizeRevealAuditItemId } from "../vault/provenance.js";
import { describeRevealActor, type BrowserRevealClient } from "./reauth.js";

export { normalizeRevealRefusalDetailCode, sanitizeRevealAuditItemId };

const log = createSubsystemLogger("backup-reveal-audit");

export const BACKUP_REVEAL_CODE_METHOD = "backup.export.revealCode";
export const REVEAL_REFUSAL_AUDIT_WINDOW_MS = 60_000;
const MAX_TRACKED_KEYS = 4_096;
export const MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW = 100;
const MAX_CONN_ID_CHARS = 128;

interface RevealRefusalLimiterState {
  /** `${connectionKey}\0${detailCode}` -> last audited epoch ms. */
  seen: Map<string, number>;
  /** Rolling window of refusal audit timestamps across all connections. */
  recentWrites: number[];
  /** Count of rows dropped by the global cap since the last warn log. */
  globalCapDropped: number;
  /** Epoch ms of the most recent global-cap warn log. */
  lastGlobalCapWarnAt?: number;
}

// Stored on globalThis because backup modules can be evaluated in both core and
// plugin jiti module graphs (see backup-state.plugin-graph.test.ts).
const LIMITER_KEY = Symbol.for("player-one.backup.revealRefusalAuditLimiter");

function limiterState(): RevealRefusalLimiterState {
  return resolveGlobalSingleton<RevealRefusalLimiterState>(LIMITER_KEY, () => ({
    seen: new Map<string, number>(),
    recentWrites: [],
    globalCapDropped: 0,
  }));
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
function claimAuditSlot(
  connectionKey: string,
  detailCode: string,
  nowMs: number,
  warn: (message: string) => void,
): boolean {
  const state = limiterState();
  const key = `${connectionKey}\0${detailCode}`;
  const lastAt = state.seen.get(key);
  if (lastAt !== undefined && nowMs >= lastAt && nowMs - lastAt < REVEAL_REFUSAL_AUDIT_WINDOW_MS) {
    return false;
  }
  const cutoff = nowMs - REVEAL_REFUSAL_AUDIT_WINDOW_MS;
  while (state.recentWrites.length > 0 && state.recentWrites[0] <= cutoff) {
    state.recentWrites.shift();
  }
  if (state.recentWrites.length >= MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW) {
    state.globalCapDropped += 1;
    if (
      state.lastGlobalCapWarnAt === undefined ||
      nowMs < state.lastGlobalCapWarnAt ||
      nowMs - state.lastGlobalCapWarnAt >= REVEAL_REFUSAL_AUDIT_WINDOW_MS
    ) {
      warn(
        `evt=backup_code_reveal_refusal_audit_global_cap_reached dropped=${state.globalCapDropped} limit=${MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW} windowMs=${REVEAL_REFUSAL_AUDIT_WINDOW_MS}`,
      );
      state.lastGlobalCapWarnAt = nowMs;
      state.globalCapDropped = 0;
    }
    return false;
  }
  if (state.globalCapDropped > 0) {
    warn(
      `evt=backup_code_reveal_refusal_audit_global_cap_recovered dropped=${state.globalCapDropped} limit=${MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW} windowMs=${REVEAL_REFUSAL_AUDIT_WINDOW_MS}`,
    );
    state.globalCapDropped = 0;
    state.lastGlobalCapWarnAt = undefined;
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
 * minute coalescing. Uses only an already-open VaultService or VaultStore (never
 * calls `getVaultService()`), so a refused call can never initialize a Vault or
 * create key material as a side effect. Never throws, and never stores secret
 * values, proofs, headers, or tokens.
 */
export async function recordBackupCodeRevealRefusal(params: {
  client: BrowserRevealClient | null | undefined;
  code: string;
  rawItemId?: unknown;
  /** Test seam for the auth service; uses the process auth service when omitted. */
  service?: PlayerOneAuthService | null;
  /** Test seam for current time; uses `Date.now()` when omitted. */
  nowMs?: number;
  /** Test seam for warning logs; uses subsystem logger when omitted. */
  warn?: (message: string) => void;
}): Promise<boolean> {
  const warn = params.warn ?? ((message: string) => log.warn(message));
  const detailCode = normalizeRevealRefusalDetailCode(params.code);
  const actor = describeRevealActor(params.client, params.service);
  const nowMs = params.nowMs ?? Date.now();
  const connKey = connectionRateLimitKey(params.client, actor);
  if (!claimAuditSlot(connKey, detailCode, nowMs, warn)) {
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
    const openService = vaultRuntime.getOpenVaultServiceForMasking();
    if (openService) {
      openService.recordBackupCodeRevealRefusal(context, {
        detailCode,
        itemId: candidateItemId,
      });
      return true;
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
    warn("evt=backup_code_reveal_refusal_audit_skipped reason=vault_not_open");
    return false;
  } catch {
    warn("evt=backup_code_reveal_refusal_audit_failed");
    return false;
  }
}

/** Test seam: clear the in-memory refusal audit rate limiter. */
export function resetRevealRefusalAuditLimiterForTests(): void {
  const store = globalThis as Record<PropertyKey, unknown>;
  delete store[LIMITER_KEY];
}
