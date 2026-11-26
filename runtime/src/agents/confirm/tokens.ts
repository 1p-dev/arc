import { createHash, randomBytes } from "node:crypto";
import { resolveGlobalMap } from "../../shared/global-singleton.js";

/**
 * One-time confirmation tokens, for any tool (A-1126-37; exec's recursive-delete confirm first, operator ruling
 * 2026-10-20). When an agent does something unusual that a refusal would only push into a workaround, the tool
 * answers "confirm required" with a token instead (Frank, 26 Nov 2026: "rather than needlessly blocking them, and
 * causing 'bug reports' or hacks and workarounds"). The agent sends the same call again with the token and a reason.
 *
 * A token is bound to:
 * - the kind of confirm (`exec:recursive-force-delete`, `workspace:cross-project`, ...);
 * - the call's own named parts (exec's command and working directory; a tool's arguments), each kept only as a hash;
 * - the session and the run that were shown the facts;
 * - a fingerprint of those facts as they were.
 *
 * It lasts about two minutes and is spent the first time it is presented, whether or not it matches, so a token
 * shown for one call can never be tried on another and then still work for the first. Kept in memory only: a
 * restart forgets every token, which only means the agent is asked again.
 */

export const CONFIRM_TOKEN_TTL_MS = 2 * 60 * 1000;
/** Bounds memory if something mints tokens in a loop; the oldest go first. */
const MAX_LIVE_TOKENS = 512;
/**
 * One session's own bound, so a session minting tokens in a loop retires its own oldest rather than another
 * session's (security review, 2026-10-20).
 */
export const MAX_LIVE_TOKENS_PER_SESSION = 16;
/** Every token starts with this, so a tool can tell a token from another value in the same field. */
export const CONFIRM_TOKEN_PREFIX = "confirm-";

export type ConfirmBinding = {
  /** What is being confirmed: one kind's token never confirms another kind. */
  kind: string;
  sessionKey: string;
  runId: string;
  /** The call's own parts by name, compared in the order given; only their hashes are kept. */
  parts: Readonly<Record<string, string>>;
  /** The facts the agent was shown, as they were; a change since asks again. */
  fingerprint: string;
};

type StoredConfirmation = {
  kind: string;
  sessionKey: string;
  runId: string;
  parts: Array<[name: string, sha: string]>;
  fingerprint: string;
  expiresAtMs: number;
};

/** Why a presented token was not accepted. `other-part` names the part of the call that differs. */
export type ConfirmRefusal =
  | { refusal: "unknown-or-used" }
  | { refusal: "expired" }
  | { refusal: "other-run" }
  | { refusal: "other-part"; part: string }
  | { refusal: "other-kind" }
  | { refusal: "facts-changed" };

/** On globalThis, so the plugin loader's second copy of this module shares the one store. */
const STORE_KEY = Symbol.for("player-one.confirm.tokens");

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
  const minted = `${CONFIRM_TOKEN_PREFIX}${randomBytes(12).toString("base64url")}`;
  const expiresAtMs = now + CONFIRM_TOKEN_TTL_MS;
  store().set(minted, {
    kind: binding.kind,
    sessionKey: binding.sessionKey,
    runId: binding.runId,
    parts: Object.entries(binding.parts).map(([name, value]) => [name, sha256(value)]),
    fingerprint: binding.fingerprint,
    expiresAtMs,
  });
  return { token: minted, expiresAtMs };
}

/**
 * Spend a token against the call being made now. It is gone afterwards whatever the answer, so a token shown for
 * one call can never be tried on another and then still work for the first.
 */
export function consumeConfirmToken(
  token: string,
  presented: ConfirmBinding,
  now: number,
): { ok: true } | ({ ok: false } & ConfirmRefusal) {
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
  const presentedParts = Object.entries(presented.parts);
  for (const [name, sha] of stored.parts) {
    const value = presented.parts[name];
    if (typeof value !== "string" || sha256(value) !== sha) {
      return { ok: false, refusal: "other-part", part: name };
    }
  }
  // A part the call carries that the token never saw is another call too.
  const extra = presentedParts.find(([name]) => !stored.parts.some(([storedName]) => storedName === name));
  if (extra) {
    return { ok: false, refusal: "other-part", part: extra[0] };
  }
  if (stored.kind !== presented.kind) {
    return { ok: false, refusal: "other-kind" };
  }
  if (stored.fingerprint !== presented.fingerprint) {
    return { ok: false, refusal: "facts-changed" };
  }
  return { ok: true };
}

/** For tests: forget every token. */
export function clearConfirmTokensForTest(): void {
  store().clear();
}
