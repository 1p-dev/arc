import { createHash, randomBytes } from "node:crypto";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import type { ExecConfirmClassId } from "./types.js";

/**
 * One-time confirmation tokens (operator ruling 2026-10-20). A token is bound
 * to the exact command text, its working directory, the run that was shown the
 * facts (session and run id), the class, and a fingerprint of the targets as
 * they were then. It lasts about two minutes and is spent the first time it is
 * presented, whether or not it matches. Kept in memory only: a restart forgets
 * every token, which only means the agent is asked again.
 */

export const EXEC_CONFIRM_TOKEN_TTL_MS = 2 * 60 * 1000;
/** Bounds memory if something mints tokens in a loop; the oldest go first. */
const MAX_LIVE_TOKENS = 512;
/**
 * One session's own bound, so a session minting tokens in a loop retires its
 * own oldest rather than another session's (security review, 2026-10-20).
 */
export const MAX_LIVE_TOKENS_PER_SESSION = 16;
const TOKEN_PREFIX = "confirm-";

export type ConfirmBinding = {
  classId: ExecConfirmClassId;
  command: string;
  cwd: string;
  sessionKey: string;
  runId: string;
  fingerprint: string;
};

type StoredConfirmation = Omit<ConfirmBinding, "command"> & { commandSha: string; expiresAtMs: number };

/** Why a presented token was not accepted. */
export type TokenRefusal =
  | "unknown-or-used"
  | "expired"
  | "other-run"
  | "other-command"
  | "other-cwd"
  | "other-class"
  | "targets-changed";

/** On globalThis, so the plugin loader's second copy of this module shares the one store. */
const STORE_KEY = Symbol.for("player-one.exec-confirm.tokens");

function store(): Map<string, StoredConfirmation> {
  return resolveGlobalMap<string, StoredConfirmation>(STORE_KEY);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function prune(now: number, sessionKey: string): void {
  const tokens = store();
  const mine: string[] = [];
  for (const [token, stored] of tokens) {
    if (!(Number.isFinite(stored.expiresAtMs) && stored.expiresAtMs > now)) {
      tokens.delete(token);
    } else if (stored.sessionKey === sessionKey) {
      mine.push(token);
    }
  }
  // Insertion order is age order, so the first of this session's are its oldest.
  for (const token of mine.slice(0, Math.max(0, mine.length - MAX_LIVE_TOKENS_PER_SESSION + 1))) {
    tokens.delete(token);
  }
  // Insertion order is age order.
  while (tokens.size >= MAX_LIVE_TOKENS) {
    const oldest = tokens.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    tokens.delete(oldest);
  }
}

export function issueConfirmToken(binding: ConfirmBinding, now: number): { token: string; expiresAtMs: number } {
  prune(now, binding.sessionKey);
  const minted = `${TOKEN_PREFIX}${randomBytes(12).toString("base64url")}`;
  const { command, ...rest } = binding;
  const expiresAtMs = now + EXEC_CONFIRM_TOKEN_TTL_MS;
  store().set(minted, { ...rest, commandSha: sha256(command), expiresAtMs });
  return { token: minted, expiresAtMs };
}

/**
 * Spend a token against what is being run now. It is gone afterwards whatever
 * the answer, so a token shown for one command can never be tried on another
 * and then still work for the first.
 */
export function consumeConfirmToken(
  token: string,
  presented: ConfirmBinding,
  now: number,
): { ok: true } | { ok: false; refusal: TokenRefusal } {
  const tokens = store();
  const stored = tokens.get(token);
  tokens.delete(token);
  if (!stored) {
    return { ok: false, refusal: "unknown-or-used" };
  }
  if (!(Number.isFinite(now) && Number.isFinite(stored.expiresAtMs) && now < stored.expiresAtMs)) {
    return { ok: false, refusal: "expired" };
  }
  if (stored.sessionKey !== presented.sessionKey || stored.runId !== presented.runId) {
    return { ok: false, refusal: "other-run" };
  }
  if (stored.commandSha !== sha256(presented.command)) {
    return { ok: false, refusal: "other-command" };
  }
  if (stored.cwd !== presented.cwd) {
    return { ok: false, refusal: "other-cwd" };
  }
  if (stored.classId !== presented.classId) {
    return { ok: false, refusal: "other-class" };
  }
  if (stored.fingerprint !== presented.fingerprint) {
    return { ok: false, refusal: "targets-changed" };
  }
  return { ok: true };
}

/** For tests: forget every token. */
export function clearConfirmTokensForTest(): void {
  store().clear();
}
