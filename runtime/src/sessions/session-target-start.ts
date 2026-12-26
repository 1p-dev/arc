/**
 * Runtime-authored `SessionTarget` builder for fresh ACP harness session starts.
 *
 * Pure helper shared by `AcpSessionManager.initializeSession` so every harness start path
 * (direct chat open, teammate spawn, configured persistent channel binding) builds its target
 * from the runtime's own start resolution rather than caller input.
 */

import { isHarnessId, isMachineSignedInHarness } from "../canon/harnesses/index.js";
import type { HarnessSessionTarget, SessionTarget } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  createSessionTarget,
  isSameSessionTarget,
  readSessionTarget,
  type SessionTargetEntryView,
  type SessionTargetErrorCode,
  type SessionTargetValidationResult,
  validateSessionTargetForEntry,
} from "./session-target.js";

const log = createSubsystemLogger("sessions/target-start");

export type HarnessStartComputer = {
  name: string;
  nodeId: string;
  home?: string;
};

export type HarnessStartTargetBuildResult =
  | { kind: "skip" }
  | { kind: "ok"; target: HarnessSessionTarget }
  | { kind: "error"; code: string; error: string };

/**
 * Build the `HarnessSessionTarget` for a fresh ACP harness start.
 *
 * Non-harness ACP agents (not in `HARNESS_IDS`) return `{ kind: "skip" }` so they start
 * unchanged without writing a target. Defined harnesses validate through `createSessionTarget`
 * and return `{ kind: "error" }` if the resolved place or sign-in cannot form a valid target.
 */
export function buildHarnessSessionTargetForStart(params: {
  sessionKey: string;
  harness: string;
  computer?: HarnessStartComputer;
  recordedAt?: number;
  /** The sign-in account's identity anchor now, recorded so a resume on another account is refused. */
  expectedEmail?: string;
}): HarnessStartTargetBuildResult {
  const normalizedHarness = params.harness.trim().toLowerCase();
  if (!isHarnessId(normalizedHarness)) {
    return { kind: "skip" };
  }
  const place = params.computer
    ? ({ kind: "sidekick", name: params.computer.name, nodeId: params.computer.nodeId } as const)
    : ({ kind: "gateway" } as const);
  const signIn = isMachineSignedInHarness(normalizedHarness)
    ? {
        ...(params.computer?.home ? { home: params.computer.home } : {}),
        ...(params.expectedEmail ? { expectedEmail: params.expectedEmail } : {}),
      }
    : undefined;
  const created: SessionTargetValidationResult = createSessionTarget({
    sessionKey: params.sessionKey,
    kind: "harness",
    harness: normalizedHarness,
    place,
    ...(signIn !== undefined ? { signIn } : {}),
    ...(params.recordedAt !== undefined ? { recordedAt: params.recordedAt } : {}),
  });
  if (!created.ok) {
    return { kind: "error", code: created.code, error: created.error };
  }
  if (created.target.kind !== "harness") {
    return { kind: "error", code: "invalid_kind", error: "Expected harness session target." };
  }
  return { kind: "ok", target: created.target };
}

export type SessionTargetRowUpdateResult =
  | { ok: true; target: SessionTarget }
  | { ok: false; code: SessionTargetErrorCode | "session_id_mismatch"; error: string };

/**
 * Validate a candidate `SessionTarget` against the live row inside an existing locked row update.
 *
 * Reuses `readSessionTarget`, `isSameSessionTarget`, and `validateSessionTargetForEntry` from
 * `sessions/session-target.ts` so callers like `upsertAcpSessionMeta` can commit `acp` and
 * `sessionTarget` in one atomic store update with no intermediate targetless window and no
 * post-commit snapshot rollback.
 */
export function resolveSessionTargetForRowUpdate(params: {
  sessionKey: string;
  candidateTarget: SessionTarget;
  currentEntry: SessionTargetEntryView | undefined;
  nextEntry: SessionTargetEntryView;
  expectedSessionId?: string;
}): SessionTargetRowUpdateResult {
  if (params.expectedSessionId && params.currentEntry) {
    const currentSessionId =
      typeof params.currentEntry.sessionId === "string" ? params.currentEntry.sessionId.trim() : "";
    if (!currentSessionId || currentSessionId !== params.expectedSessionId) {
      return {
        ok: false,
        code: "session_id_mismatch",
        error: `Session "${params.sessionKey}" now has sessionId "${currentSessionId || "missing"}", not expected "${params.expectedSessionId}".`,
      };
    }
  }
  if (params.currentEntry?.sessionTarget !== undefined) {
    const existing = readSessionTarget({ sessionKey: params.sessionKey, entry: params.currentEntry });
    if (existing.status !== "valid") {
      log.warn(
        `evt=session_target_start_existing_invalid session=${params.sessionKey} error=${existing.status === "invalid" ? existing.error : "unreadable"}`,
      );
      return {
        ok: false,
        code: "existing_target_invalid",
        error: "This chat's recorded run place can't be read; open a new chat.",
      };
    }
    const checked = validateSessionTargetForEntry({
      sessionKey: params.sessionKey,
      target: params.candidateTarget,
      entry: params.nextEntry,
    });
    if (!checked.ok) {
      return checked;
    }
    if (!isSameSessionTarget(existing.target, checked.target)) {
      return {
        ok: false,
        code: "target_conflict",
        error: "Session already has a different execution target; a different target requires a new session.",
      };
    }
    return { ok: true, target: existing.target };
  }
  return validateSessionTargetForEntry({
    sessionKey: params.sessionKey,
    target: params.candidateTarget,
    entry: params.nextEntry,
  });
}
