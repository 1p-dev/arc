/**
 * Spoken and keypad phone PIN verification, scrubbing, validation, and
 * lockout enforcement for telephony calls (D-1213, T-1213).
 *
 * Security invariants:
 * - The raw PIN and any caller attempt never reach the model, transcripts,
 *   logs, idempotency keys, or database tables.
 * - Armed utterances on an unconfirmed owner-number call are replaced whole
 *   with a fixed outcome line before `buildCallerTurn`.
 * - Every caller utterance on every call (armed or not) is scrubbed for any
 *   digit run or spoken-digit run matching the configured PIN.
 * - Comparisons are constant-time via keyed HMAC + `timingSafeEqual`.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { notifyOperator } from "../../channels/operator/registry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  countWrongPinAttemptsForCall,
  countWrongPinAttemptsSince,
  getPhoneLinesSetting,
  getPhoneLinesSettingStrict,
  insertPinAttempt,
  listPhoneLines,
  setPhoneLinesSetting,
} from "./line-store.js";
import { getOwnerPinMetadata, readOwnerPin } from "./secrets.js";

const log = createSubsystemLogger("phone-lines");

export const PIN_MIN_DIGITS = 6;
export const PIN_MAX_DIGITS = 8;
export const PIN_MAX_WRONG_PER_CALL = 3;
export const PIN_MAX_WRONG_PER_HOUR = 6;
export const PIN_LOCKOUT_WINDOW_MS = 60 * 60_000;

export const PIN_LOCKED_UNTIL_SETTING_KEY = "pin_locked_until";
export const PIN_UPGRADE_NOTICE_DONE_KEY = "pin_upgrade_notice_done";

export const PIN_CONFIRMED_OUTCOME_LINE =
  "The caller gave the PIN: confirmed. Owner tools are now available for this call.";
export const PIN_CONFIRMED_JOINED_MAIN_OUTCOME_LINE =
  "The caller gave the PIN: confirmed. This call has joined the main chat, and owner tools are now available for this call.";
export const PIN_CONFIRMED_MAIN_BUSY_OUTCOME_LINE =
  "The caller gave the PIN: confirmed. Owner tools are now available for this call. Another live call is active on the main chat, so this call stays in its own chat.";
export const PIN_CLOSED_OUTCOME_LINE = "PIN checks are closed for this call.";
export const PIN_UNAVAILABLE_OUTCOME_LINE = "PIN checks are unavailable right now.";
export const PIN_UNSET_OUTCOME_LINE =
  "No phone PIN is set on this install, so owner tools are off on calls. The owner can set one on the Phone lines page.";

export function formatPinWrongLine(tryNumber: number): string {
  return `The caller gave a PIN: wrong, try ${tryNumber} of ${PIN_MAX_WRONG_PER_CALL}.`;
}

export function formatClockHHMM(epochMs: number): string {
  const date = new Date(epochMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatPinLockedLine(lockedUntilMs: number): string {
  return `PIN checks are locked until ${formatClockHHMM(lockedUntilMs)}.`;
}

// ---------------------------------------------------------------------------
// PIN rules validation (setting / changing on the Phone lines page).

export type PinValidationResult = { ok: true } | { ok: false; reason: string };

function isAllSameDigit(pin: string): boolean {
  return /^(\d)\1+$/.test(pin);
}

function isStraightRun(pin: string): boolean {
  if (pin.length < 2) {
    return false;
  }
  const firstStep = pin.charCodeAt(1) - pin.charCodeAt(0);
  if (firstStep !== 1 && firstStep !== -1) {
    return false;
  }
  for (let i = 2; i < pin.length; i += 1) {
    if (pin.charCodeAt(i) - pin.charCodeAt(i - 1) !== firstStep) {
      return false;
    }
  }
  return true;
}

function sharesSixDigitsWithNumber(pin: string, operatorNumbers: readonly string[]): boolean {
  const cleanedNumbers = operatorNumbers.map((n) => n.replace(/\D/g, "")).filter((n) => n.length >= 6);
  if (cleanedNumbers.length === 0) {
    return false;
  }
  for (let start = 0; start <= pin.length - 6; start += 1) {
    const window = pin.slice(start, start + 6);
    if (cleanedNumbers.some((num) => num.includes(window))) {
      return true;
    }
  }
  return false;
}

/**
 * Validate a candidate phone PIN against the install rules:
 * 6 to 8 digits; not all one digit; not a straight ascending or descending run;
 * not containing any 6-digit run from a configured operator phone number.
 * Error messages never echo the candidate digits.
 */
export function validateOwnerPin(pin: unknown, operatorNumbers: readonly string[] = []): PinValidationResult {
  if (typeof pin !== "string") {
    return { ok: false, reason: "PIN must be 6 to 8 digits." };
  }
  const trimmed = pin.trim();
  if (!/^\d{6,8}$/.test(trimmed)) {
    return { ok: false, reason: "PIN must be 6 to 8 digits (numbers only)." };
  }
  if (isAllSameDigit(trimmed)) {
    return { ok: false, reason: "PIN cannot be all the same digit." };
  }
  if (isStraightRun(trimmed)) {
    return { ok: false, reason: "PIN cannot be a straight ascending or descending run of digits." };
  }
  if (sharesSixDigitsWithNumber(trimmed, operatorNumbers)) {
    return { ok: false, reason: "PIN cannot contain 6 consecutive digits from one of your operator numbers." };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Constant-time compare (never throws on differing lengths).

const COMPARE_KEY = randomBytes(32);

export function timingSafePinEquals(candidate: string, expected: string): boolean {
  if (!candidate || !expected) {
    return false;
  }
  const a = createHmac("sha256", COMPARE_KEY).update(candidate, "utf8").digest();
  const b = createHmac("sha256", COMPARE_KEY).update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Spoken-digit normalising & arming detection.

const SINGLE_DIGIT_WORDS: Readonly<Record<string, string>> = {
  zero: "0",
  oh: "0",
  o: "0",
  naught: "0",
  nought: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

const TEEN_WORDS: Readonly<Record<string, string>> = {
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
};

const TENS_WORDS: Readonly<Record<string, string>> = {
  twenty: "2",
  thirty: "3",
  forty: "4",
  fourty: "4",
  fifty: "5",
  sixty: "6",
  seventy: "7",
  eighty: "8",
  ninety: "9",
};

const REPEAT_WORDS: Readonly<Record<string, number>> = {
  double: 2,
  triple: 3,
  quadruple: 4,
};

const UNIT_NONZERO_WORDS: Readonly<Record<string, string>> = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

const PIN_PREAMBLE_RE =
  /^\s*(?:(?:user'?s?\s+)?keypad\s+entry\s*:?|dtmf\s*:?|(?:my\s+|the\s+)?(?:phone\s+)?\b(?:pin|code)\b(?:\s+(?:number|is))*\s*:?|(?:it\s+is|it's)\s+)+/i;

const PIN_MARKER_INLINE_RE =
  /(?:(?:user'?s?\s+)?keypad\s+entry\s*:?|dtmf\s*:?|(?:my\s+|the\s+)?(?:phone\s+)?\b(?:pin|code)\b(?:\s+(?:number|is))*\s*:?|(?:it\s+is|it's)\s+)/gi;

const SPOKEN_DIGIT_LOOKAHEAD =
  "(?:\\d|\\b(?:zero|oh|o|naught|nought|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fourty|fifty|sixty|seventy|eighty|ninety|double|triple|quadruple)\\b)";

const EXPLICIT_ARM_PREFIX_RE = new RegExp(
  `^\\s*(?:(?:user'?s?\\s+)?keypad\\s+entry\\s*:|dtmf\\s*:|(?:my\\s+|the\\s+)?(?:phone\\s+)?\\b(?:pin|code)\\b(?:\\s+(?:number|is))*\\s*:?(?=\\s*${SPOKEN_DIGIT_LOOKAHEAD}))`,
  "i",
);

const KEYPAD_ONLY_RE = /^[\d\s\-.,#*]+$/;

/**
 * Whether an utterance counts as a PIN try on an unconfirmed owner-number call:
 * - the agent's last reply armed PIN entry with `[pin]` AND the utterance carries
 *   at least `PIN_MIN_DIGITS` (6) normalised digits (so clarifiers like "Sorry?"
 *   or "Hang on" pass through without burning a try and keep the call armed), OR
 * - the caller's words open with Vapi's keypad/DTMF prefix or an explicit
 *   "PIN"/"code" prefix followed by digits/spoken-digit words, OR
 * - the utterance consists solely of 6 to 8 keypad digits and separators/delimiters.
 */
export function isPinAttemptUtterance(utterance: string, sessionPinArmed: boolean): boolean {
  const trimmed = utterance.trim();
  if (!trimmed) {
    return false;
  }
  if (EXPLICIT_ARM_PREFIX_RE.test(trimmed)) {
    return true;
  }
  if (sessionPinArmed) {
    return normalizeSpokenPinDigits(trimmed).length >= PIN_MIN_DIGITS;
  }
  if (!KEYPAD_ONLY_RE.test(trimmed)) {
    return false;
  }
  const digitCount = trimmed.replace(/\D/g, "").length;
  return digitCount >= PIN_MIN_DIGITS && digitCount <= PIN_MAX_DIGITS;
}

type WordToken = { raw: string; lower: string; start: number; end: number };

function tokenizeWords(text: string): WordToken[] {
  const tokens: WordToken[] = [];
  const re = /[a-zA-Z]+|\d+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    tokens.push({
      raw: match[0],
      lower: match[0].toLowerCase(),
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return tokens;
}

/**
 * Parse one spoken-digit item starting at `tokens[index]`, returning the digit
 * string and how many tokens it consumed, or undefined if `tokens[index]` is
 * not a spoken digit / repeat / number token.
 */
function parseSpokenDigitAt(
  tokens: readonly WordToken[],
  index: number,
): { digits: string; consumed: number } | undefined {
  const token = tokens[index];
  if (!token) {
    return undefined;
  }
  if (/^\d+$/.test(token.raw)) {
    return { digits: token.raw, consumed: 1 };
  }
  const repeat = REPEAT_WORDS[token.lower];
  if (repeat !== undefined) {
    const next = tokens[index + 1];
    if (!next) {
      return undefined;
    }
    if (/^\d$/.test(next.raw)) {
      return { digits: next.raw.repeat(repeat), consumed: 2 };
    }
    const repeatedDigit = SINGLE_DIGIT_WORDS[next.lower];
    if (repeatedDigit !== undefined) {
      return { digits: repeatedDigit.repeat(repeat), consumed: 2 };
    }
    return undefined;
  }
  const single = SINGLE_DIGIT_WORDS[token.lower];
  if (single !== undefined) {
    return { digits: single, consumed: 1 };
  }
  const teen = TEEN_WORDS[token.lower];
  if (teen !== undefined) {
    return { digits: teen, consumed: 1 };
  }
  const tens = TENS_WORDS[token.lower];
  if (tens !== undefined) {
    const next = tokens[index + 1];
    const unit = next ? UNIT_NONZERO_WORDS[next.lower] : undefined;
    if (unit !== undefined) {
      return { digits: `${tens}${unit}`, consumed: 2 };
    }
    return { digits: `${tens}0`, consumed: 1 };
  }
  return undefined;
}

function extractSpokenDigits(text: string): string {
  const tokens = tokenizeWords(text);
  let digits = "";
  let i = 0;
  while (i < tokens.length) {
    const parsed = parseSpokenDigitAt(tokens, i);
    if (parsed) {
      digits += parsed.digits;
      i += parsed.consumed;
    } else {
      i += 1;
    }
  }
  return digits;
}

/**
 * Normalise a spoken or keypad PIN utterance into its digit string.
 * Handles raw digits, spaced/punctuated digits, Vapi `User's Keypad Entry: ...`,
 * spoken words ("one", "oh", "zero", "double five", "triple zero", "forty two").
 */
export function normalizeSpokenPinDigits(utterance: string): string {
  // If an explicit preamble ("my PIN is", "it's", "User's Keypad Entry:") follows
  // conversational filler ("Oh, my PIN is 482910"), slice after the last preamble
  // ONLY when digits actually follow it (so "482910 is my code" keeps "482910").
  const markerEnds: number[] = [];
  for (const match of utterance.matchAll(PIN_MARKER_INLINE_RE)) {
    markerEnds.push((match.index ?? 0) + match[0].length);
  }
  for (let idx = markerEnds.length - 1; idx >= 0; idx -= 1) {
    const tail = utterance.slice(markerEnds[idx]).trim();
    const tailDigits = extractSpokenDigits(tail);
    if (tailDigits.length > 0) {
      return tailDigits;
    }
  }
  const stripped = utterance.replace(PIN_PREAMBLE_RE, "").trim();
  return extractSpokenDigits(stripped);
}

// ---------------------------------------------------------------------------
// Belt-and-braces scrubbing on every utterance (armed or not).

/**
 * Scrub any digit run OR spoken-digit run equal to `pin` from an utterance,
 * replacing it with `[PIN]`. Runs on every caller utterance on every call so
 * a PIN spoken out of turn never enters transcripts, logs, memory or model context.
 */
export function scrubPinFromUtterance(utterance: string, pin: string | undefined): string {
  if (!pin || !/^\d{6,8}$/.test(pin) || !utterance) {
    return utterance;
  }

  // Pass 1: scrub digit sequences with optional separators (spaces, hyphens, commas, dots, colons, slashes).
  const digitChars: Array<{ ch: string; index: number }> = [];
  let text = utterance;
  const digitRunRe = /\d(?:[\s\-.,:/]*\d){5,}/g;
  text = text.replace(digitRunRe, (match) => {
    digitChars.length = 0;
    for (let i = 0; i < match.length; i += 1) {
      const ch = match[i];
      if (ch >= "0" && ch <= "9") {
        digitChars.push({ ch, index: i });
      }
    }
    const allDigits = digitChars.map((d) => d.ch).join("");
    let pos = allDigits.indexOf(pin);
    if (pos === -1) {
      return match;
    }
    const ranges: Array<{ start: number; end: number }> = [];
    while (pos !== -1) {
      const start = digitChars[pos].index;
      const end = digitChars[pos + pin.length - 1].index + 1;
      ranges.push({ start, end });
      pos = allDigits.indexOf(pin, pos + pin.length);
    }
    let out = "";
    let cursor = 0;
    for (const range of ranges) {
      out += match.slice(cursor, range.start) + "[PIN]";
      cursor = range.end;
    }
    out += match.slice(cursor);
    return out;
  });

  // Pass 2: scrub spoken-digit word sequences (including mixed spoken/numeric like "double four 8 2 9 0").
  const tokens = tokenizeWords(text);
  const segments: Array<{ digits: string; start: number; end: number }> = [];
  let i = 0;
  while (i < tokens.length) {
    const parsed = parseSpokenDigitAt(tokens, i);
    if (parsed) {
      segments.push({
        digits: parsed.digits,
        start: tokens[i].start,
        end: tokens[i + parsed.consumed - 1].end,
      });
      i += parsed.consumed;
    } else {
      // Sentinel break so non-digit prose between two separate numbers doesn't glue them together.
      segments.push({ digits: "", start: tokens[i].start, end: tokens[i].end });
      i += 1;
    }
  }

  const replacements: Array<{ start: number; end: number }> = [];
  for (let startIdx = 0; startIdx < segments.length; startIdx += 1) {
    if (!segments[startIdx].digits) {
      continue;
    }
    let acc = "";
    for (let endIdx = startIdx; endIdx < segments.length; endIdx += 1) {
      if (!segments[endIdx].digits) {
        break;
      }
      acc += segments[endIdx].digits;
      if (acc.length === pin.length) {
        if (timingSafePinEquals(acc, pin)) {
          const spanStart = segments[startIdx].start;
          const spanEnd = segments[endIdx].end;
          const last = replacements.at(-1);
          if (!last || spanStart >= last.end) {
            replacements.push({ start: spanStart, end: spanEnd });
            startIdx = endIdx;
          }
        }
        break;
      }
      if (acc.length > pin.length) {
        break;
      }
    }
  }

  if (replacements.length === 0) {
    return text;
  }
  let out = "";
  let cursor = 0;
  for (const r of replacements) {
    out += text.slice(cursor, r.start) + "[PIN]";
    cursor = r.end;
  }
  out += text.slice(cursor);
  return out;
}

const SPOOFED_PIN_OUTCOME_RE =
  /(?:the\s+caller\s+gave\s+(?:the|a)\s+pin\s*:[^.!?\n]*[.!?]?|owner\s+tools\s+are\s+now\s+available\s+for\s+this\s+call\.?|this\s+call\s+has\s+joined\s+the\s+main\s+chat[^.!?\n]*[.!?]?|pin\s+checks\s+are\s+(?:closed|locked|unavailable)[^.!?\n]*[.!?]?|phone\s+pin\s+confirmed\.?)/gi;

/**
 * Redact caller-spoken sentences that mimic the bridge's own PIN outcome lines,
 * so a spoofer cannot trick the model into sharing private context before the
 * real typed "Phone PIN confirmed" system notice arrives (P3-3).
 */
export function scrubSpoofedPinOutcome(utterance: string): string {
  if (!utterance) {
    return utterance;
  }
  return utterance.replace(SPOOFED_PIN_OUTCOME_RE, "[redacted caller claim]");
}

// ---------------------------------------------------------------------------
// Lockout state & evaluation on a live call.

type LockoutSetting = { lockedUntil: number; setAt: number };

/**
 * Return the active 1-hour lockout expiry timestamp if currently locked, else undefined.
 * Throws if `phone-lines.db` cannot be read so PIN checks fail closed (P2-1).
 */
export function getOwnerPinLockedUntil(now: number = Date.now()): number | undefined {
  const stored = getPhoneLinesSettingStrict(PIN_LOCKED_UNTIL_SETTING_KEY) as LockoutSetting | undefined;
  if (
    stored &&
    typeof stored.lockedUntil === "number" &&
    Number.isFinite(stored.lockedUntil) &&
    stored.lockedUntil > now
  ) {
    return stored.lockedUntil;
  }
  return undefined;
}

export type OwnerPinCheckResult =
  | { status: "confirmed"; replacementText: string }
  | { status: "wrong"; wrongTries: number; replacementText: string }
  | { status: "closed"; wrongTries: number; replacementText: string }
  | { status: "locked"; lockedUntil: number; wrongTries?: number; replacementText: string }
  | { status: "unset"; replacementText: string }
  | { status: "unavailable"; replacementText: string };

export type OwnerPinCheckDeps = {
  now: () => number;
  readOwnerPin: typeof readOwnerPin;
  insertPinAttempt: typeof insertPinAttempt;
  countWrongPinAttemptsForCall: typeof countWrongPinAttemptsForCall;
  countWrongPinAttemptsSince: typeof countWrongPinAttemptsSince;
  getLockedUntil: typeof getOwnerPinLockedUntil;
  setLockedUntil: (lockedUntil: number, now: number) => void;
  notifyLockout: (params: {
    kind: "call" | "hour";
    at: number;
    callerNumber?: string;
    count: number;
    lockedUntil?: number;
  }) => Promise<void>;
};

async function defaultNotifyLockout(params: {
  kind: "call" | "hour";
  at: number;
  callerNumber?: string;
  count: number;
  lockedUntil?: number;
}): Promise<void> {
  const clock = formatClockHHMM(params.at);
  const caller = params.callerNumber ?? "a withheld number";
  const message =
    params.kind === "hour"
      ? `Phone PIN locked until ${formatClockHHMM(params.lockedUntil ?? params.at + PIN_LOCKOUT_WINDOW_MS)} after ${params.count} wrong tries in an hour (latest at ${clock} from ${caller}).`
      : `Phone PIN checks closed for a call from ${caller} at ${clock} after ${params.count} wrong tries.`;
  try {
    await notifyOperator({
      message,
      source: { kind: "system", id: "phone-lines-pin", label: "Phone lines" },
      urgency: "normal",
      channels: ["in-app"],
      tags: ["phone-line", "phone-pin", "security"],
    });
  } catch (error) {
    log.warn(`phone PIN lockout notice failed (${error instanceof Error ? error.message : String(error)})`);
  }
}

const DEFAULT_PIN_DEPS: OwnerPinCheckDeps = {
  now: () => Date.now(),
  readOwnerPin,
  insertPinAttempt,
  countWrongPinAttemptsForCall,
  countWrongPinAttemptsSince,
  getLockedUntil: getOwnerPinLockedUntil,
  setLockedUntil: (lockedUntil, now) => {
    setPhoneLinesSetting(PIN_LOCKED_UNTIL_SETTING_KEY, { lockedUntil, setAt: now } satisfies LockoutSetting);
  },
  notifyLockout: defaultNotifyLockout,
};

function recordBestEffortRefusalAttempt(deps: OwnerPinCheckDeps, record: Parameters<typeof insertPinAttempt>[0]): void {
  try {
    deps.insertPinAttempt(record);
  } catch (error) {
    log.warn(
      `telephone call ${record.callId}: PIN refusal audit write failed (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/**
 * Evaluate one armed PIN utterance on an unconfirmed owner-number call.
 * Records only outcomes (never digits) and fires an in-app Now notice on each
 * lockout (3 wrong tries on one call, or 6 wrong tries in an hour across the install).
 * Fails closed (`status: "unavailable"`) whenever `phone-lines.db` cannot read
 * lockout state or record the attempt, refusing even the right PIN (P2-1).
 */
export async function evaluateOwnerPinAttempt(params: {
  utterance: string;
  lineId: string;
  callId: string;
  callerNumber?: string;
  /** Pre-read PIN when the caller already fetched it for scrubbing. */
  expectedPin?: string;
  deps?: Partial<OwnerPinCheckDeps>;
}): Promise<OwnerPinCheckResult> {
  const deps: OwnerPinCheckDeps = { ...DEFAULT_PIN_DEPS, ...params.deps };
  const now = deps.now();
  const expectedPin = params.expectedPin !== undefined ? params.expectedPin : await deps.readOwnerPin();
  if (!expectedPin) {
    recordBestEffortRefusalAttempt(deps, {
      attemptedAt: now,
      lineId: params.lineId,
      ...(params.callerNumber ? { callerNumber: params.callerNumber } : {}),
      callId: params.callId,
      outcome: "unset",
    });
    log.info(`telephone call ${params.callId}: PIN check answered unset`);
    return { status: "unset", replacementText: PIN_UNSET_OUTCOME_LINE };
  }

  let existingLock: number | undefined;
  let callWrong: number;
  let hourWrongBefore: number;
  try {
    existingLock = deps.getLockedUntil(now);
    callWrong = deps.countWrongPinAttemptsForCall(params.callId);
    hourWrongBefore = deps.countWrongPinAttemptsSince(now - PIN_LOCKOUT_WINDOW_MS);
    if (!Number.isFinite(callWrong) || callWrong < 0 || !Number.isFinite(hourWrongBefore) || hourWrongBefore < 0) {
      throw new Error("invalid wrong-attempt count");
    }
  } catch (error) {
    log.warn(
      `telephone call ${params.callId}: PIN check unavailable (lockout/counter read failed: ${error instanceof Error ? error.message : String(error)})`,
    );
    return { status: "unavailable", replacementText: PIN_UNAVAILABLE_OUTCOME_LINE };
  }

  if (existingLock && existingLock > now) {
    recordBestEffortRefusalAttempt(deps, {
      attemptedAt: now,
      lineId: params.lineId,
      ...(params.callerNumber ? { callerNumber: params.callerNumber } : {}),
      callId: params.callId,
      outcome: "locked",
    });
    log.info(`telephone call ${params.callId}: PIN check refused (locked until ${formatClockHHMM(existingLock)})`);
    return { status: "locked", lockedUntil: existingLock, replacementText: formatPinLockedLine(existingLock) };
  }

  // Enforce the hourly lockout from the durable attempt rows even if the
  // `pin_locked_until` setting row failed to save or is missing (lockout residual).
  if (hourWrongBefore >= PIN_MAX_WRONG_PER_HOUR) {
    const lockedUntil = now + PIN_LOCKOUT_WINDOW_MS;
    recordBestEffortRefusalAttempt(deps, {
      attemptedAt: now,
      lineId: params.lineId,
      ...(params.callerNumber ? { callerNumber: params.callerNumber } : {}),
      callId: params.callId,
      outcome: "locked",
    });
    log.info(
      `telephone call ${params.callId}: PIN check refused (${hourWrongBefore} wrong tries in 1h; lock row absent)`,
    );
    return { status: "locked", lockedUntil, replacementText: formatPinLockedLine(lockedUntil) };
  }

  if (callWrong >= PIN_MAX_WRONG_PER_CALL) {
    recordBestEffortRefusalAttempt(deps, {
      attemptedAt: now,
      lineId: params.lineId,
      ...(params.callerNumber ? { callerNumber: params.callerNumber } : {}),
      callId: params.callId,
      outcome: "closed",
    });
    log.info(`telephone call ${params.callId}: PIN check refused (closed for this call)`);
    return { status: "closed", wrongTries: callWrong, replacementText: PIN_CLOSED_OUTCOME_LINE };
  }

  const candidate = normalizeSpokenPinDigits(params.utterance);
  if (candidate && timingSafePinEquals(candidate, expectedPin)) {
    try {
      deps.insertPinAttempt({
        attemptedAt: now,
        lineId: params.lineId,
        ...(params.callerNumber ? { callerNumber: params.callerNumber } : {}),
        callId: params.callId,
        outcome: "confirmed",
      });
    } catch (error) {
      log.warn(
        `telephone call ${params.callId}: PIN check unavailable (attempt record write failed: ${error instanceof Error ? error.message : String(error)})`,
      );
      return { status: "unavailable", replacementText: PIN_UNAVAILABLE_OUTCOME_LINE };
    }
    log.info(`telephone call ${params.callId}: PIN confirmed`);
    return { status: "confirmed", replacementText: PIN_CONFIRMED_OUTCOME_LINE };
  }

  let hourWrong: number;
  try {
    deps.insertPinAttempt({
      attemptedAt: now,
      lineId: params.lineId,
      ...(params.callerNumber ? { callerNumber: params.callerNumber } : {}),
      callId: params.callId,
      outcome: "wrong",
    });
    hourWrong = deps.countWrongPinAttemptsSince(now - PIN_LOCKOUT_WINDOW_MS);
    if (!Number.isFinite(hourWrong) || hourWrong < 0) {
      throw new Error("invalid hourly wrong-attempt count");
    }
  } catch (error) {
    log.warn(
      `telephone call ${params.callId}: PIN check unavailable (wrong-attempt persistence failed: ${error instanceof Error ? error.message : String(error)})`,
    );
    return { status: "unavailable", replacementText: PIN_UNAVAILABLE_OUTCOME_LINE };
  }
  const nextCallWrong = callWrong + 1;

  if (hourWrong >= PIN_MAX_WRONG_PER_HOUR) {
    const lockedUntil = now + PIN_LOCKOUT_WINDOW_MS;
    try {
      deps.setLockedUntil(lockedUntil, now);
    } catch (error) {
      log.warn(`phone PIN lockout write failed (${error instanceof Error ? error.message : String(error)})`);
    }
    log.warn(`telephone call ${params.callId}: PIN locked for 1 hour (${hourWrong} wrong tries in 1h)`);
    await deps.notifyLockout({
      kind: "hour",
      at: now,
      callerNumber: params.callerNumber,
      count: hourWrong,
      lockedUntil,
    });
    return {
      status: "locked",
      lockedUntil,
      wrongTries: nextCallWrong,
      replacementText: formatPinLockedLine(lockedUntil),
    };
  }

  if (nextCallWrong >= PIN_MAX_WRONG_PER_CALL) {
    log.warn(`telephone call ${params.callId}: PIN closed for this call (${nextCallWrong} wrong tries)`);
    await deps.notifyLockout({
      kind: "call",
      at: now,
      callerNumber: params.callerNumber,
      count: nextCallWrong,
    });
    return {
      status: "closed",
      wrongTries: nextCallWrong,
      replacementText: PIN_CLOSED_OUTCOME_LINE,
    };
  }

  log.info(`telephone call ${params.callId}: PIN wrong (try ${nextCallWrong} of ${PIN_MAX_WRONG_PER_CALL})`);
  return {
    status: "wrong",
    wrongTries: nextCallWrong,
    replacementText: formatPinWrongLine(nextCallWrong),
  };
}

// ---------------------------------------------------------------------------
// One-time upgrade notice when operator numbers exist and no PIN is set.

export type UpgradeNoticeDeps = {
  now: () => number;
  listPhoneLines: typeof listPhoneLines;
  getOwnerPinMetadata: typeof getOwnerPinMetadata;
  getSetting: typeof getPhoneLinesSetting;
  setSetting: typeof setPhoneLinesSetting;
  notifyOperator: typeof notifyOperator;
};

const DEFAULT_UPGRADE_NOTICE_DEPS: UpgradeNoticeDeps = {
  now: () => Date.now(),
  listPhoneLines,
  getOwnerPinMetadata,
  getSetting: getPhoneLinesSetting,
  setSetting: setPhoneLinesSetting,
  notifyOperator,
};

/**
 * Once per install (guarded by `pin_upgrade_notice_done` in `phone_lines_settings`):
 * if any line lists operator numbers and no phone PIN is set, post a Now notice
 * linking to the Phone lines page so nobody is locked out without being told.
 */
export async function maybeSendMissingPinUpgradeNotice(
  overrides: Partial<UpgradeNoticeDeps> = {},
): Promise<{ sent: boolean; skippedReason?: string }> {
  const deps: UpgradeNoticeDeps = { ...DEFAULT_UPGRADE_NOTICE_DEPS, ...overrides };
  if (deps.getSetting(PIN_UPGRADE_NOTICE_DONE_KEY)) {
    return { sent: false, skippedReason: "already-done" };
  }
  const hasOperatorNumbers = deps.listPhoneLines().some((line) => line.operatorNumbers.length > 0);
  if (!hasOperatorNumbers) {
    return { sent: false, skippedReason: "no-operator-numbers" };
  }
  const pinStatus = await deps.getOwnerPinMetadata();
  if (pinStatus.set) {
    deps.setSetting(PIN_UPGRADE_NOTICE_DONE_KEY, { sentAt: deps.now(), skipped: "pin-already-set" });
    return { sent: false, skippedReason: "pin-already-set" };
  }
  await deps.notifyOperator({
    message:
      "Calls from your numbers won't use owner tools until you set a phone PIN. Set one on [Phone lines](/admin/phone-lines).",
    source: { kind: "system", id: "phone-lines-pin", label: "Phone lines" },
    urgency: "normal",
    channels: ["in-app"],
    tags: ["phone-line", "phone-pin"],
  });
  deps.setSetting(PIN_UPGRADE_NOTICE_DONE_KEY, { sentAt: deps.now() });
  return { sent: true };
}
