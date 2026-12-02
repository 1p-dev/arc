/**
 * After-compaction check hold (T-779706d6883e, Frank 1-2 Dec 2026):
 *
 * When compaction completes on an Arc session that has pins carrying the
 * `"post-compaction"` trigger, arm a durable `SessionEntry.postCompactionHold`.
 * Before the next waiting message is delivered in `runEmbeddedPiAgent`, the
 * runner executes up to `MAX_POST_COMPACTION_CHECK_TURNS` hidden check turns
 * (`post-compaction-check`) until the session calls `pins(action="confirm",
 * confirmedPins=[...])` naming every active post-compaction pin id.
 *
 * Sessions with no `post-compaction` pins are never held. Coding harnesses
 * (ACP) and Engram sessions are skipped in v1.
 */
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import type { PostCompactionHold, SessionEntry } from "../../config/sessions/types.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAcpSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { isA2aSessionKeyShape } from "../../sessions/session-key-utils.js";
import { readTriggeredPins, type SessionPin } from "../../sessions/session-pins.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { formatPinPreview, formatPreCompactionPinsList } from "./pre-compaction-pins-format.js";

const log = createSubsystemLogger("agents/post-compaction-hold");

/** Maximum hidden check turns before the escape hatch clears the hold and delivers the waiting message. */
export const MAX_POST_COMPACTION_CHECK_TURNS = 2;

export type ActivePostCompactionHold = {
  hold: PostCompactionHold;
  pins: SessionPin[];
  loadedTools: readonly string[];
};

export type ConfirmPostCompactionHoldResult =
  | {
      status: "ok";
      action: "confirm";
      sessionKey: string;
      alreadyClear?: true;
      operationId?: string;
      confirmedPins?: string[];
      text: string;
    }
  | {
      status: "error";
      action: "confirm";
      reason: "unconfirmed_pins";
      sessionKey: string;
      operationId: string;
      unconfirmedPins: Array<{ id: string; kind: SessionPin["kind"]; label: string }>;
      requiredConfirmedPins: string[];
      error: string;
    };

function resolveHoldTarget(params: {
  cfg?: PlayerOneConfig;
  sessionKey: string | undefined;
}): { storePath: string; canonicalKey: string; agentId: string } | undefined {
  const rawKey = params.sessionKey?.trim();
  if (!rawKey) {
    return undefined;
  }
  const canonicalKey = rawKey.toLowerCase();
  const agentId = resolveAgentIdFromSessionKey(canonicalKey);
  let storeTemplate = params.cfg?.session?.store;
  if (storeTemplate === undefined && !params.cfg) {
    try {
      storeTemplate = loadConfig().session?.store;
    } catch {
      storeTemplate = undefined;
    }
  }
  return {
    storePath: resolveStorePath(storeTemplate, { agentId }),
    canonicalKey,
    agentId,
  };
}

function resolveConfigForHold(cfg?: PlayerOneConfig): PlayerOneConfig | undefined {
  if (cfg) {
    return cfg;
  }
  try {
    return loadConfig();
  } catch {
    return undefined;
  }
}

function isSandboxedHoldSession(cfg: PlayerOneConfig | undefined, canonicalKey: string): boolean {
  try {
    return resolveSandboxRuntimeStatus({ cfg: resolveConfigForHold(cfg), sessionKey: canonicalKey }).sandboxed;
  } catch {
    return false;
  }
}

function isSkippedSession(
  canonicalKey: string,
  agentId: string,
  entry: SessionEntry | undefined,
  cfg?: PlayerOneConfig,
): boolean {
  return (
    isEngramAgentId(agentId) ||
    isAcpSessionKey(canonicalKey) ||
    isA2aSessionKeyShape(canonicalKey) ||
    Boolean(entry?.acp) ||
    isSandboxedHoldSession(cfg, canonicalKey)
  );
}

/** Read a session's active `post-compaction` pins fresh from the session store. */
export function readPostCompactionPinsForSession(sessionKey: string, cfg?: PlayerOneConfig): SessionPin[] {
  const target = resolveHoldTarget({ cfg, sessionKey });
  if (!target) {
    return [];
  }
  const entry = SessionStore.get(target.storePath, target.canonicalKey);
  if (!entry || isSkippedSession(target.canonicalKey, target.agentId, entry, cfg)) {
    return [];
  }
  return readTriggeredPins(entry, "post-compaction");
}

/**
 * Arm `postCompactionHold` after a compaction completes, if and only if the
 * session has at least one active `post-compaction` pin. Idempotent by
 * `operationId`; clears any stale hold when zero `post-compaction` pins exist.
 * Never rejects: failures are logged and any stale hold is best-effort cleared.
 */
export async function armPostCompactionHold(params: {
  cfg?: PlayerOneConfig;
  sessionKey: string | undefined;
  operationId: string;
}): Promise<PostCompactionHold | undefined> {
  try {
    const operationId = params.operationId.trim();
    if (!operationId) {
      return undefined;
    }
    const target = resolveHoldTarget({ cfg: params.cfg, sessionKey: params.sessionKey });
    if (!target) {
      return undefined;
    }
    const entry = SessionStore.get(target.storePath, target.canonicalKey);
    if (!entry || isSkippedSession(target.canonicalKey, target.agentId, entry, params.cfg)) {
      return undefined;
    }
    if (entry.postCompactionHold?.operationId === operationId) {
      return entry.postCompactionHold;
    }
    const pins = readTriggeredPins(entry, "post-compaction");
    if (pins.length === 0) {
      if (entry.postCompactionHold) {
        await clearPostCompactionHold({
          cfg: params.cfg,
          sessionKey: target.canonicalKey,
          reason: "pruned",
        });
      }
      return undefined;
    }
    const hold: PostCompactionHold = {
      operationId,
      armedAt: Date.now(),
      pinIds: pins.map((pin) => pin.id),
      checkTurns: 0,
    };
    let stored: PostCompactionHold | undefined = hold;
    await SessionStore.update(target.storePath, target.canonicalKey, async (existing) => {
      if (existing.postCompactionHold?.operationId === operationId) {
        stored = existing.postCompactionHold;
        return null;
      }
      const livePins = readTriggeredPins(existing, "post-compaction");
      if (livePins.length === 0) {
        stored = undefined;
        return existing.postCompactionHold ? { postCompactionHold: undefined } : null;
      }
      const next: PostCompactionHold = {
        operationId,
        armedAt: hold.armedAt,
        pinIds: livePins.map((pin) => pin.id),
        checkTurns: 0,
      };
      stored = next;
      return { postCompactionHold: next };
    });
    if (stored && stored.operationId === operationId && stored.checkTurns === 0) {
      log.info("armed post-compaction hold", {
        evt: "post-compaction-hold-armed",
        session: target.canonicalKey,
        operationId,
        pins: stored.pinIds.length,
      });
    }
    return stored;
  } catch (error) {
    log.warn("failed to arm post-compaction hold; clearing hold so next message delivers", {
      evt: "post-compaction-hold-arm-failed",
      session: params.sessionKey?.trim().toLowerCase(),
      operationId: params.operationId.trim(),
      error: error instanceof Error ? error.message : String(error),
    });
    if (params.sessionKey?.trim()) {
      try {
        await clearPostCompactionHold({
          cfg: params.cfg,
          sessionKey: params.sessionKey,
          reason: "arm_failed",
        });
      } catch {
        // Best-effort clear; never propagate an unhandled rejection from arming.
      }
    }
    return undefined;
  }
}

/**
 * Read the active hold intersected with currently present `post-compaction`
 * pins. Removing a pin or unloading a skill prunes it from the hold; if zero
 * required pins remain, the hold auto-clears.
 */
export async function readActivePostCompactionHold(params: {
  cfg?: PlayerOneConfig;
  sessionKey: string | undefined;
}): Promise<ActivePostCompactionHold | undefined> {
  const target = resolveHoldTarget({ cfg: params.cfg, sessionKey: params.sessionKey });
  if (!target) {
    return undefined;
  }
  let entry: SessionEntry | undefined;
  try {
    entry = SessionStore.get(target.storePath, target.canonicalKey);
  } catch {
    return undefined;
  }
  const hold = entry?.postCompactionHold;
  if (!entry || !hold || isSkippedSession(target.canonicalKey, target.agentId, entry, params.cfg)) {
    return undefined;
  }
  const livePins = readTriggeredPins(entry, "post-compaction");
  const heldIds = new Set(hold.pinIds);
  const activePins = livePins.filter((pin) => heldIds.has(pin.id));
  if (activePins.length === 0) {
    await clearPostCompactionHold({
      cfg: params.cfg,
      sessionKey: target.canonicalKey,
      reason: "pruned",
    });
    return undefined;
  }
  return {
    hold,
    pins: activePins,
    loadedTools: entry.loadedTools ?? [],
  };
}

/** Record that a hidden check turn started for `operationId`. */
export async function incrementPostCompactionCheckTurns(params: {
  cfg?: PlayerOneConfig;
  sessionKey: string;
  operationId: string;
}): Promise<number> {
  const target = resolveHoldTarget({ cfg: params.cfg, sessionKey: params.sessionKey });
  if (!target) {
    return 0;
  }
  let nextCount = 0;
  await SessionStore.update(target.storePath, target.canonicalKey, async (existing) => {
    const current = existing.postCompactionHold;
    if (!current || current.operationId !== params.operationId) {
      nextCount = current?.checkTurns ?? 0;
      return null;
    }
    nextCount = current.checkTurns + 1;
    return { postCompactionHold: { ...current, checkTurns: nextCount } };
  });
  return nextCount;
}

/** Clear `postCompactionHold` via the locked partial-update path. */
export async function clearPostCompactionHold(params: {
  cfg?: PlayerOneConfig;
  sessionKey: string;
  reason: "confirmed" | "check_turn_cap" | "pruned" | "arm_failed";
}): Promise<boolean> {
  const target = resolveHoldTarget({ cfg: params.cfg, sessionKey: params.sessionKey });
  if (!target) {
    return false;
  }
  let cleared = false;
  let clearedOpId: string | undefined;
  await SessionStore.update(target.storePath, target.canonicalKey, async (existing) => {
    if (!existing.postCompactionHold) {
      return null;
    }
    cleared = true;
    clearedOpId = existing.postCompactionHold.operationId;
    return { postCompactionHold: undefined };
  });
  if (cleared) {
    log.info("cleared post-compaction hold", {
      evt: "post-compaction-hold-cleared",
      session: target.canonicalKey,
      operationId: clearedOpId,
      reason: params.reason,
    });
  }
  return cleared;
}

/** Confirm the caller session's active post-compaction pins and release the hold. */
export async function confirmPostCompactionHold(params: {
  cfg?: PlayerOneConfig;
  sessionKey: string;
  confirmedPins?: unknown;
}): Promise<ConfirmPostCompactionHoldResult> {
  const sessionKey = params.sessionKey.trim();
  const active = await readActivePostCompactionHold({ cfg: params.cfg, sessionKey });
  if (!active) {
    return {
      status: "ok",
      action: "confirm",
      sessionKey,
      alreadyClear: true,
      text: "No post-compaction hold is active on this session.",
    };
  }
  const confirmed = new Set(
    Array.isArray(params.confirmedPins)
      ? params.confirmedPins
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim())
          .filter(Boolean)
      : [],
  );
  const missing = active.pins.filter((pin) => !confirmed.has(pin.id));
  const requiredIds = active.pins.map((pin) => pin.id);
  if (missing.length > 0) {
    return {
      status: "error",
      action: "confirm",
      reason: "unconfirmed_pins",
      sessionKey,
      operationId: active.hold.operationId,
      unconfirmedPins: missing.map((pin) => ({
        id: pin.id,
        kind: pin.kind,
        label: pin.kind === "text" ? formatPinPreview(pin.value) : pin.value,
      })),
      requiredConfirmedPins: requiredIds,
      error:
        `Post-compaction hold still active: confirm these post-compaction pinned directives first (review or read them if not in view, and follow them), then call pins({ action: "confirm", confirmedPins: ${JSON.stringify(requiredIds)} }).\n` +
        formatPreCompactionPinsList(missing),
    };
  }
  await clearPostCompactionHold({ cfg: params.cfg, sessionKey, reason: "confirmed" });
  log.info("post-compaction pins confirmed", {
    evt: "post-compaction-hold-confirmed",
    session: sessionKey,
    operationId: active.hold.operationId,
    confirmedPins: requiredIds,
  });
  return {
    status: "ok",
    action: "confirm",
    sessionKey,
    operationId: active.hold.operationId,
    confirmedPins: requiredIds,
    text: "Post-compaction checks confirmed. The waiting message will now be delivered.",
  };
}

/** Build the hidden `post-compaction-check` system-entry prompt shown ahead of the waiting message. */
export function formatPostCompactionCheckPrompt(params: {
  pins: readonly SessionPin[];
  attempt: number;
  maxAttempts: number;
  pinsToolLoaded: boolean;
}): string {
  const requiredIds = params.pins.map((pin) => pin.id);
  const confirmCall = `pins({ action: "confirm", confirmedPins: ${JSON.stringify(requiredIds)} })`;
  const loadHint = params.pinsToolLoaded ? "" : ` Load \`pins\` with tools_load({ tools: ["pins"] }) first, then call`;
  const actionLine = params.pinsToolLoaded
    ? `Once you have run them, call ${confirmCall} to release the hold.`
    : `Once you have run them,${loadHint} ${confirmCall} to release the hold.`;
  const header =
    params.attempt >= params.maxAttempts
      ? `Post-compaction check hold is still active (attempt ${params.attempt} of ${params.maxAttempts}, final check turn before the hold expires). The waiting message is still held. Run these post-compaction pinned checks now and confirm:`
      : "The conversation compacted, and a waiting message is held until you finish your post-compaction checks. Run every check listed below now (they are in your pins above); non-reply steps (reading files, notes, skills, memory, journal) are all available:";
  return `${header}\n${formatPreCompactionPinsList(params.pins)}\n\n${actionLine}`;
}
