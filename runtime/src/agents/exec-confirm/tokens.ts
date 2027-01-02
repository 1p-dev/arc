import {
  clearConfirmTokensForTest as clearSharedConfirmTokensForTest,
  CONFIRM_TOKEN_TTL_MS,
  consumeConfirmToken as consumeSharedConfirmToken,
  issueConfirmToken as issueSharedConfirmToken,
  MAX_LIVE_TOKENS_PER_SESSION as SHARED_MAX_LIVE_TOKENS_PER_SESSION,
  type ConfirmBinding as SharedConfirmBinding,
} from "../confirm/tokens.js";
import type { ExecConfirmClassId } from "./types.js";

/**
 * Exec's one-time confirmation tokens (operator ruling 2026-10-20), now the shared confirm module's
 * (`agents/confirm/tokens.ts`, A-1126-37). A token is bound to the exact command text, its working directory, the
 * run that was shown the facts (session and run id), the class, and a fingerprint of the targets as they were. It
 * lasts about two minutes and is spent the first time it is presented, whether or not it matches. This file keeps
 * exec's own shape and words for a refused token, so exec's gate and result read as they did.
 */

export const EXEC_CONFIRM_TOKEN_TTL_MS = CONFIRM_TOKEN_TTL_MS;
export const MAX_LIVE_TOKENS_PER_SESSION = SHARED_MAX_LIVE_TOKENS_PER_SESSION;

export type ConfirmBinding = {
  classId: ExecConfirmClassId;
  command: string;
  cwd: string;
  /** A paired computer's id: a token for one computer, or for Arc's own machine, opens nothing on another. */
  computer?: string;
  sessionKey: string;
  runId: string;
  fingerprint: string;
};

/** Why a presented token was not accepted. */
export type TokenRefusal =
  | "unknown-or-used"
  | "expired"
  | "other-run"
  | "other-command"
  | "other-cwd"
  | "other-computer"
  | "other-class"
  | "targets-changed";

/** The shared binding for an exec command: its class is the kind, its command and working directory the parts. */
function shared(binding: ConfirmBinding): SharedConfirmBinding {
  return {
    kind: `exec:${binding.classId}`,
    sessionKey: binding.sessionKey,
    runId: binding.runId,
    parts: { command: binding.command, cwd: binding.cwd, ...(binding.computer ? { computer: binding.computer } : {}) },
    fingerprint: binding.fingerprint,
  };
}

export function issueConfirmToken(binding: ConfirmBinding, now: number): { token: string; expiresAtMs: number } {
  return issueSharedConfirmToken(shared(binding), now);
}

/**
 * Spend a token against what is being run now. It is gone afterwards whatever the answer, so a token shown for one
 * command can never be tried on another and then still work for the first.
 */
export function consumeConfirmToken(
  token: string,
  presented: ConfirmBinding,
  now: number,
): { ok: true } | { ok: false; refusal: TokenRefusal } {
  const spent = consumeSharedConfirmToken(token, shared(presented), now);
  if (spent.ok) {
    return { ok: true };
  }
  switch (spent.refusal) {
    case "other-part":
      if (spent.part === "computer") {
        return { ok: false, refusal: "other-computer" };
      }
      return { ok: false, refusal: spent.part === "cwd" ? "other-cwd" : "other-command" };
    case "other-kind":
      return { ok: false, refusal: "other-class" };
    case "facts-changed":
      return { ok: false, refusal: "targets-changed" };
    default:
      return { ok: false, refusal: spent.refusal };
  }
}

/** For tests: forget every token. */
export function clearConfirmTokensForTest(): void {
  clearSharedConfirmTokensForTest();
}
