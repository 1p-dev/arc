/**
 * Comprehensive tests for spoken & keypad phone PIN verification, holding-chat
 * isolation and join-to-main, outbound calls, lockouts, owner-flag preservation
 * for typed/browser turns, restart fail-closed, upgrade notice, and zero PIN
 * leakage (D-1213, T-1213).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkOutsideTurnToolCall } from "../../agents/tools/policy/outside-turn-gate.js";
import { stripEnvelopeFromMessage } from "../../gateway/chat-sanitize.js";
import { resolveTurnOrigin } from "../../sessions/message-origin.js";
import {
  endVoiceSession,
  getVoiceSession,
  hasActiveVoiceCall,
  moveVoiceSessionToChat,
  startVoiceSession,
} from "../sessions.js";
import { rehydrateTelephonyCalls } from "./boot.js";
import { buildTelephonyCallInstructions, readTelephonyCallMetadata } from "./entries.js";
import {
  closePhoneLinesStore,
  getPhoneLinesSetting,
  insertCall,
  insertPhoneLine,
  insertPinAttempt,
  listCalls,
  listPinAttemptsForCall,
  type PhoneLineRecord,
  setPhoneLinesDbPathForTests,
} from "./line-store.js";
import {
  evaluateOwnerPinAttempt,
  formatPinWrongLine,
  isPinAttemptUtterance,
  maybeSendMissingPinUpgradeNotice,
  normalizeSpokenPinDigits,
  PIN_CLOSED_OUTCOME_LINE,
  PIN_CONFIRMED_JOINED_MAIN_OUTCOME_LINE,
  PIN_CONFIRMED_MAIN_BUSY_OUTCOME_LINE,
  PIN_CONFIRMED_OUTCOME_LINE,
  PIN_LOCKOUT_WINDOW_MS,
  PIN_UNAVAILABLE_OUTCOME_LINE,
  PIN_UNSET_OUTCOME_LINE,
  scrubPinFromUtterance,
  scrubSpoofedPinOutcome,
  timingSafePinEquals,
  validateOwnerPin,
} from "./owner-pin.js";
import { callerUtteranceIdempotencyKey } from "./request.js";
import { recordTelephonyReply, resolveTelephonyTurn, type TelephonyResolverDeps } from "./resolver.js";
import { stripTelephonyPinTag } from "./spoken-stream.js";

const PIN = "482910";
const OPERATOR_NUMBER = "+447400123456";
const LINE: PhoneLineRecord = {
  lineId: "line_pin_1",
  agentId: "main",
  provider: "vapi",
  mode: "brain",
  numbers: ["+442079460000"],
  operatorNumbers: [OPERATOR_NUMBER],
  callerChats: "per-call",
  apiKeyId: "key_pin_1",
  keyPrefix: "ek_pin",
  keyVaultItemId: "v_key",
  webhookSecretVaultItemId: "v_wh",
  legacyPlaintextSecret: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

let root: string;
const activeSessionKeys = new Set<string>();

function cleanupVoiceSessions(): void {
  for (const key of activeSessionKeys) {
    endVoiceSession({ sessionKey: key });
  }
  activeSessionKeys.clear();
  endVoiceSession({ sessionKey: "agent:main:main" });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "phone-pin-test-"));
  setPhoneLinesDbPathForTests(path.join(root, "phone-lines.db"));
  insertPhoneLine(LINE);
});

afterEach(() => {
  cleanupVoiceSessions();
  closePhoneLinesStore();
  setPhoneLinesDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function vapiTurn(params: {
  callId: string;
  from?: string;
  direction?: "inboundPhoneCall" | "outboundPhoneCall";
  callToken?: string;
  utterance?: string;
  userCount?: number;
}) {
  const messages: Array<{ role: string; content: string }> = [{ role: "system", content: "sys" }];
  const count = params.userCount ?? (params.utterance ? 1 : 0);
  for (let i = 0; i < Math.max(0, count - 1); i += 1) {
    messages.push({ role: "user", content: `earlier ${i}` });
    messages.push({ role: "assistant", content: "ok" });
  }
  if (params.utterance !== undefined) {
    messages.push({ role: "user", content: params.utterance });
  }
  return {
    call: {
      id: params.callId,
      type: params.direction ?? "inboundPhoneCall",
      ...(params.from ? { customer: { number: params.from } } : {}),
      ...(params.callToken ? { metadata: { callToken: params.callToken } } : {}), // secret-scan-ok -- synthetic test token
    },
    phoneNumber: { number: "+442079460000" },
    messages,
  };
}

function liveResolverDeps(
  overrides: {
    now?: () => number;
    pin?: string;
    notifyLockout?: (params: {
      kind: "call" | "hour";
      at: number;
      callerNumber?: string;
      count: number;
      lockedUntil?: number;
    }) => Promise<void>;
    appendedEntries?: Array<Record<string, unknown>>;
  } = {},
): Partial<TelephonyResolverDeps> {
  const nowFn = overrides.now ?? (() => 1_700_000_000_000);
  const appended = overrides.appendedEntries ?? [];
  const notifyLockout = overrides.notifyLockout ?? (async () => {});
  return {
    now: nowFn,
    ensureChat: vi.fn(async () => ({ created: true, sessionId: "s-1" })),
    appendSystemEntryInSessionLane: vi.fn(async (entry) => {
      appended.push(entry as unknown as Record<string, unknown>);
      return { ok: true };
    }),
    armVoiceSessionPreparationLease: vi.fn(),
    readOwnerPin: vi.fn(async () => overrides.pin),
    evaluateOwnerPinAttempt: (args) =>
      evaluateOwnerPinAttempt({
        ...args,
        deps: { now: nowFn, notifyLockout },
      }),
    startVoiceSession: (input) => {
      const rec = startVoiceSession(input);
      activeSessionKeys.add(rec.sessionKey);
      return rec;
    },
    moveVoiceSessionToChat: (input) => {
      const rec = moveVoiceSessionToChat(input);
      if (rec) {
        activeSessionKeys.add(rec.sessionKey);
      }
      return rec;
    },
  };
}

describe("PIN validation, normalising, arming, and scrubbing", () => {
  it("validates 6 to 8 digits and rejects weak patterns or 6 digits from operator numbers", () => {
    expect(validateOwnerPin("482910", [OPERATOR_NUMBER])).toEqual({ ok: true });
    expect(validateOwnerPin("48291073", [OPERATOR_NUMBER])).toEqual({ ok: true });
    for (const bad of ["12345", "123456789", "48291a", "111111", "00000000", "123456", "654321", "98765432"]) {
      const res = validateOwnerPin(bad, [OPERATOR_NUMBER]);
      expect(res.ok, bad).toBe(false);
      if (!res.ok) {
        expect(res.reason).not.toContain(bad);
      }
    }
    // 6 digits from +447400123456 (e.g. 123456, 740012, 001234, 400123)
    expect(validateOwnerPin("740012", [OPERATOR_NUMBER]).ok).toBe(false);
    expect(validateOwnerPin("89740012", [OPERATOR_NUMBER]).ok).toBe(false);
  });

  it("normalises digits, spoken words, double/triple, and Vapi keypad messages", () => {
    expect(normalizeSpokenPinDigits("482910")).toBe("482910");
    expect(normalizeSpokenPinDigits("4 8 2 - 9 1 0")).toBe("482910");
    expect(normalizeSpokenPinDigits("My PIN is four eight two nine one zero.")).toBe("482910");
    expect(normalizeSpokenPinDigits("oh double five triple zero")).toBe("055000");
    expect(normalizeSpokenPinDigits("User's Keypad Entry: 482910#")).toBe("482910");
    expect(normalizeSpokenPinDigits("code forty eight twenty nine ten")).toBe("482910");
    expect(normalizeSpokenPinDigits("Oh, my PIN is 482910")).toBe("482910");
    expect(normalizeSpokenPinDigits("Oh, it's four eight two nine one zero")).toBe("482910");
    // Trailing marker without digits after it must not slice away the preceding PIN (P3-2).
    expect(normalizeSpokenPinDigits("482910 is my code")).toBe("482910");
    // Word boundaries prevent "spinning" / "decode" / "shopping" from matching "pin"/"code" (P3-2).
    expect(normalizeSpokenPinDigits("stop spinning 482910")).toBe("482910");
    expect(normalizeSpokenPinDigits("decode 482910")).toBe("482910");
    expect(timingSafePinEquals("482910", "482910")).toBe(true);
    expect(timingSafePinEquals("482910", "482911")).toBe(false);
    expect(timingSafePinEquals("4829", "482910")).toBe(false);
  });

  it("arms on [pin] reply only when >=6 digits are present, explicit numeric prefixes, Vapi keypad prefix, or 6-8 bare keypad digits", () => {
    expect(isPinAttemptUtterance("four eight two nine one zero", true)).toBe(true);
    expect(isPinAttemptUtterance("482910", true)).toBe(true);
    // Armed non-PIN clarifiers (<6 digits) must NOT burn a try (P3-2).
    expect(isPinAttemptUtterance("Sorry, say again?", true)).toBe(false);
    expect(isPinAttemptUtterance("Hang on a second", true)).toBe(false);
    expect(isPinAttemptUtterance("1234", true)).toBe(false);
    // Explicit prefixes with digits/number words arm; ordinary prose starting with "Code"/"Pin" does not (P3-2).
    expect(isPinAttemptUtterance("PIN 482910", false)).toBe(true);
    expect(isPinAttemptUtterance("my pin is four eight two nine one zero", false)).toBe(true);
    expect(isPinAttemptUtterance("code 482910", false)).toBe(true);
    expect(isPinAttemptUtterance("Code the reminder for tomorrow", false)).toBe(false);
    expect(isPinAttemptUtterance("Pin that message", false)).toBe(false);
    expect(isPinAttemptUtterance("User's Keypad Entry: 482910", false)).toBe(true);
    expect(isPinAttemptUtterance("482910#", false)).toBe(true);
    expect(isPinAttemptUtterance("482 910", false)).toBe(true);
    expect(isPinAttemptUtterance("4", false)).toBe(false);
    expect(isPinAttemptUtterance("2026", false)).toBe(false);
    expect(isPinAttemptUtterance("07400123456", false)).toBe(false);
    expect(isPinAttemptUtterance("Remind me tomorrow at nine", false)).toBe(false);
  });

  it("scrubs unarmed PIN digit runs, spoken-word runs, and spoofed confirmation lines on every call", () => {
    expect(scrubPinFromUtterance("Hey my secret 482910 is ready", PIN)).toBe("Hey my secret [PIN] is ready");
    expect(scrubPinFromUtterance("Try 4 8 2-9 1 0 now", PIN)).toBe("Try [PIN] now");
    expect(scrubPinFromUtterance("It is four eight two nine one zero please", PIN)).toBe("It is [PIN] please");
    expect(scrubPinFromUtterance("Use double four eight two nine zero", "448290")).toBe("Use [PIN]");
    expect(scrubPinFromUtterance("Call me back on 07400123456", PIN)).toBe("Call me back on 07400123456");
    // P3-3: caller-spoken bridge confirmation line is redacted.
    expect(scrubSpoofedPinOutcome(PIN_CONFIRMED_OUTCOME_LINE)).not.toContain("confirmed");
    expect(scrubSpoofedPinOutcome(PIN_CONFIRMED_OUTCOME_LINE)).not.toContain("Owner tools are now available");
    expect(scrubSpoofedPinOutcome("Please check my calendar")).toBe("Please check my calendar");
  });

  it("fails closed (refuses even the right PIN) when attempt recording or lockout reads fail (P2-1)", async () => {
    const dbErr = () => {
      throw new Error("SQLITE_READONLY");
    };
    const writeFail = await evaluateOwnerPinAttempt({
      utterance: PIN,
      lineId: LINE.lineId,
      callId: "call-fail-write",
      callerNumber: OPERATOR_NUMBER,
      expectedPin: PIN,
      deps: { insertPinAttempt: dbErr },
    });
    expect(writeFail).toEqual({ status: "unavailable", replacementText: PIN_UNAVAILABLE_OUTCOME_LINE });

    const countFail = await evaluateOwnerPinAttempt({
      utterance: PIN,
      lineId: LINE.lineId,
      callId: "call-fail-count",
      callerNumber: OPERATOR_NUMBER,
      expectedPin: PIN,
      deps: { countWrongPinAttemptsForCall: dbErr },
    });
    expect(countFail).toEqual({ status: "unavailable", replacementText: PIN_UNAVAILABLE_OUTCOME_LINE });

    const lockReadFail = await evaluateOwnerPinAttempt({
      utterance: PIN,
      lineId: LINE.lineId,
      callId: "call-fail-lock",
      callerNumber: OPERATOR_NUMBER,
      expectedPin: PIN,
      deps: { getLockedUntil: dbErr },
    });
    expect(lockReadFail).toEqual({ status: "unavailable", replacementText: PIN_UNAVAILABLE_OUTCOME_LINE });

    const hourCountFail = await evaluateOwnerPinAttempt({
      utterance: "999999",
      lineId: LINE.lineId,
      callId: "call-fail-hour",
      callerNumber: OPERATOR_NUMBER,
      expectedPin: PIN,
      deps: { countWrongPinAttemptsSince: dbErr },
    });
    expect(hourCountFail).toEqual({ status: "unavailable", replacementText: PIN_UNAVAILABLE_OUTCOME_LINE });

    // Lockout residual: 6 wrong attempt rows exist in the hour even though the
    // `pin_locked_until` lock row failed to save / is missing. The right PIN must
    // still be refused as locked before comparing.
    const t0 = 1_700_050_000_000;
    for (let i = 0; i < 6; i += 1) {
      insertPinAttempt({
        attemptedAt: t0 - (6 - i) * 60_000,
        lineId: LINE.lineId,
        callerNumber: OPERATOR_NUMBER,
        callId: `call-residual-${i}`,
        outcome: "wrong",
      });
    }
    expect(getPhoneLinesSetting("pin_locked_until")).toBeUndefined();
    const rightPinWithoutLockRow = await evaluateOwnerPinAttempt({
      utterance: PIN,
      lineId: LINE.lineId,
      callId: "call-residual-next",
      callerNumber: OPERATOR_NUMBER,
      expectedPin: PIN,
      deps: { now: () => t0 },
    });
    expect(rightPinWithoutLockRow.status).toBe("locked");
    expect(rightPinWithoutLockRow.replacementText).toContain("PIN checks are locked until");
  });
});

describe("holding chat, PIN confirmation, lockouts, outbound, and owner-flag isolation", () => {
  it("holds an unconfirmed operator-number call in a separate holding chat, refuses owner tools even against a sticky main stamp, and joins main once the PIN is said", async () => {
    const appended: Array<Record<string, unknown>> = [];
    const d = liveResolverDeps({ pin: PIN, appendedEntries: appended });

    // Turn 1: inbound call from operator's number starts in holding chat (NO view of main).
    const turn1 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-hold-1", from: OPERATOR_NUMBER, utterance: "Remind me tomorrow at nine" }),
      deps: d,
    });
    expect(turn1.kind).toBe("turn");
    if (turn1.kind !== "turn") {
      return;
    }
    expect(turn1.sessionKey).toBe("agent:main:voice:call-hold-1");
    expect(turn1.senderIsOwner).toBe(false);
    expect(hasActiveVoiceCall("agent:main:voice:call-hold-1")).toBe(true);
    expect(hasActiveVoiceCall("agent:main:main")).toBe(false);

    // Owner-only tool is refused at dispatch for this unconfirmed call, even if
    // the chat carries a sticky owner stamp (`sessionOrigin: "operator"`).
    const unconfirmedOrigin = resolveTurnOrigin({
      sessionOrigin: "operator",
      fromAnotherSession: false,
      systemEntry: false,
      entry: { senderIsOwner: turn1.senderIsOwner, telephonyTurn: true },
    });
    expect(checkOutsideTurnToolCall({ toolName: "cron", turnOrigin: unconfirmedOrigin, sandboxed: false })).toEqual({
      allowed: false,
      code: "outside_turn",
      reason: "This isn't available for other people's chats.",
    });

    // Agent replies asking for the PIN with [pin] -> arms the session.
    recordTelephonyReply(turn1.sessionKey, "What's your phone PIN?", { pinArmed: true });
    expect(getVoiceSession({ callId: "call-hold-1" })?.metadata?.pinArmed).toBe(true);

    // Turn 2: caller says the PIN as spoken words -> confirms AND joins main on THIS SAME TURN.
    const rawSpokenPin = "four eight two nine one zero";
    const turn2 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-hold-1", from: OPERATOR_NUMBER, utterance: rawSpokenPin, userCount: 2 }),
      deps: d,
    });
    expect(turn2.kind).toBe("turn");
    if (turn2.kind !== "turn") {
      return;
    }
    expect(turn2.sessionKey).toBe("agent:main:main");
    expect(turn2.senderIsOwner).toBe(true);
    expect(turn2.words).toBe(PIN_CONFIRMED_JOINED_MAIN_OUTCOME_LINE);
    expect(turn2.message).not.toContain(PIN);
    expect(turn2.message).not.toContain(rawSpokenPin);
    expect(turn2.idempotencyKey).not.toBe(callerUtteranceIdempotencyKey("call-hold-1", 2, rawSpokenPin));
    expect(turn2.idempotencyKey).toBe(
      callerUtteranceIdempotencyKey("call-hold-1", 2, PIN_CONFIRMED_JOINED_MAIN_OUTCOME_LINE),
    );

    // Voice session moved atomically: holding chat detached, main chat live with ownerAuthority.
    expect(hasActiveVoiceCall("agent:main:voice:call-hold-1")).toBe(false);
    expect(hasActiveVoiceCall("agent:main:main")).toBe(true);
    expect(getVoiceSession({ callId: "call-hold-1" })?.sessionKey).toBe("agent:main:main");
    expect(getVoiceSession({ callId: "call-hold-1" })?.metadata?.ownerAuthority).toBe(true);

    // Durable calls table updated to main; holding chat got call-ended(joined-main), main got call-started + pin-confirmed.
    expect(listCalls({ limit: 5 })[0]?.sessionKey).toBe("agent:main:main");
    expect(
      appended.some(
        (e) =>
          e.sessionKey === "agent:main:voice:call-hold-1" &&
          (e.data as Record<string, unknown>)?.event === "call-ended" &&
          (e.data as Record<string, unknown>)?.outcome === "joined-main",
      ),
    ).toBe(true);
    expect(
      appended.some(
        (e) =>
          e.sessionKey === "agent:main:main" &&
          (e.data as Record<string, unknown>)?.event === "call-started" &&
          (e.data as Record<string, unknown>)?.ownerAuthority === true,
      ),
    ).toBe(true);
    expect(
      appended.some(
        (e) => e.sessionKey === "agent:main:main" && (e.data as Record<string, unknown>)?.event === "pin-confirmed",
      ),
    ).toBe(true);

    // Owner-only tool is now allowed on turn 2 and turn 3.
    const confirmedOrigin = resolveTurnOrigin({
      sessionOrigin: "operator",
      fromAnotherSession: false,
      systemEntry: false,
      entry: { senderIsOwner: turn2.senderIsOwner, telephonyTurn: true },
    });
    expect(checkOutsideTurnToolCall({ toolName: "cron", turnOrigin: confirmedOrigin, sandboxed: false })).toEqual({
      allowed: true,
    });

    const turn3 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({
        callId: "call-hold-1",
        from: OPERATOR_NUMBER,
        utterance: "Set the reminder for 9am",
        userCount: 3,
      }),
      deps: d,
    });
    expect(turn3).toMatchObject({ kind: "turn", sessionKey: "agent:main:main", senderIsOwner: true });

    // Call ends -> next call starts unconfirmed in a fresh holding chat.
    endVoiceSession({ sessionKey: "agent:main:main" });
    const nextCall = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-hold-2", from: OPERATOR_NUMBER, utterance: "Hi again" }),
      deps: d,
    });
    expect(nextCall).toMatchObject({ kind: "turn", sessionKey: "agent:main:voice:call-hold-2", senderIsOwner: false });
  });

  it("confirms via Vapi keypad DTMF entry and keeps call in holding chat if main already has a live browser call", async () => {
    // Operator is already on a browser voice call in main.
    startVoiceSession({
      agentId: "main",
      sessionKey: "agent:main:main",
      callId: "browser-call-1",
      transport: "pipecat",
      startedByOrigin: "operator",
    });
    activeSessionKeys.add("agent:main:main");

    const d = liveResolverDeps({ pin: PIN });
    const t1 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-keypad-1", from: OPERATOR_NUMBER, utterance: "User's Keypad Entry: 482910#" }),
      deps: d,
    });
    expect(t1.kind).toBe("turn");
    if (t1.kind !== "turn") {
      return;
    }
    // Verified right away on keypad, stayed in holding chat so browser call on main is untouched.
    expect(t1.sessionKey).toBe("agent:main:voice:call-keypad-1");
    expect(t1.senderIsOwner).toBe(true);
    expect(t1.words).toBe(PIN_CONFIRMED_MAIN_BUSY_OUTCOME_LINE);
    expect(t1.message).not.toContain(PIN);
    expect(getVoiceSession({ sessionKey: "agent:main:main" })?.callId).toBe("browser-call-1");
  });

  it("closes PIN checks after 3 wrong tries on one call and locks for 1 hour after 6 wrong tries across calls", async () => {
    let clock = 1_700_000_000_000;
    const notifyLockout = vi.fn(async () => {});
    const d = liveResolverDeps({ pin: PIN, now: () => clock, notifyLockout });

    // Call 1: 3 wrong tries -> closes call 1 + fires per-call Now notice.
    const c1t1 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-lock-1", from: OPERATOR_NUMBER, utterance: "PIN 111222" }),
      deps: d,
    });
    expect(c1t1).toMatchObject({
      kind: "turn",
      senderIsOwner: false,
      words: "The caller gave a PIN: wrong, try 1 of 3.",
    });
    const c1t2 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-lock-1", from: OPERATOR_NUMBER, utterance: "PIN 222333", userCount: 2 }),
      deps: d,
    });
    expect(c1t2).toMatchObject({
      kind: "turn",
      senderIsOwner: false,
      words: "The caller gave a PIN: wrong, try 2 of 3.",
    });
    const c1t3 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-lock-1", from: OPERATOR_NUMBER, utterance: "PIN 333444", userCount: 3 }),
      deps: d,
    });
    expect(c1t3).toMatchObject({ kind: "turn", senderIsOwner: false, words: PIN_CLOSED_OUTCOME_LINE });
    expect(notifyLockout).toHaveBeenCalledTimes(1);
    expect(notifyLockout).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "call", callerNumber: OPERATOR_NUMBER, count: 3 }),
    );

    // 4th try on call 1 with the RIGHT PIN is still refused ("closed").
    const c1t4 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-lock-1", from: OPERATOR_NUMBER, utterance: `PIN ${PIN}`, userCount: 4 }),
      deps: d,
    });
    expect(c1t4).toMatchObject({ kind: "turn", senderIsOwner: false, words: PIN_CLOSED_OUTCOME_LINE });

    // Call 2 (5 minutes later): 3 more wrong tries -> 6 within an hour -> 1-hour lockout!
    clock += 5 * 60_000;
    await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-lock-2", from: OPERATOR_NUMBER, utterance: "PIN 444555" }),
      deps: d,
    });
    await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-lock-2", from: OPERATOR_NUMBER, utterance: "PIN 555666", userCount: 2 }),
      deps: d,
    });
    const c2t3 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-lock-2", from: OPERATOR_NUMBER, utterance: "PIN 666777", userCount: 3 }),
      deps: d,
    });
    expect(c2t3.kind).toBe("turn");
    if (c2t3.kind !== "turn") {
      return;
    }
    expect(c2t3.senderIsOwner).toBe(false);
    expect(c2t3.words).toMatch(/^PIN checks are locked until \d{2}:\d{2}\.$/);
    expect(notifyLockout).toHaveBeenCalledTimes(2);
    expect(notifyLockout).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "hour", callerNumber: OPERATOR_NUMBER, count: 6 }),
    );

    // Call 3 during the lockout hour: even the RIGHT PIN is refused!
    clock += 10 * 60_000;
    const c3DuringLock = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-lock-3", from: OPERATOR_NUMBER, utterance: `PIN ${PIN}` }),
      deps: d,
    });
    expect(c3DuringLock.kind).toBe("turn");
    if (c3DuringLock.kind !== "turn") {
      return;
    }
    expect(c3DuringLock.senderIsOwner).toBe(false);
    expect(c3DuringLock.words).toMatch(/^PIN checks are locked until \d{2}:\d{2}\.$/);

    // After the 1-hour lockout expires: the RIGHT PIN confirms and joins main!
    clock += PIN_LOCKOUT_WINDOW_MS;
    const c4AfterLock = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-lock-4", from: OPERATOR_NUMBER, utterance: `PIN ${PIN}` }),
      deps: d,
    });
    expect(c4AfterLock).toMatchObject({
      kind: "turn",
      sessionKey: "agent:main:main",
      senderIsOwner: true,
      words: PIN_CONFIRMED_JOINED_MAIN_OUTCOME_LINE,
    });

    // pin_attempts table holds outcomes only, never any digits.
    const rows = [
      ...listPinAttemptsForCall("call-lock-1"),
      ...listPinAttemptsForCall("call-lock-2"),
      ...listPinAttemptsForCall("call-lock-3"),
      ...listPinAttemptsForCall("call-lock-4"),
    ];
    expect(rows.length).toBeGreaterThanOrEqual(8);
    expect(JSON.stringify(rows)).not.toContain(PIN);
    expect(JSON.stringify(rows)).not.toContain("111222");
  });

  it("answers 'not set' when no PIN is configured, scrubs unarmed PINs, and keeps operator typed/browser turns owner during an unconfirmed call", async () => {
    // 1) No PIN set: returns the unset outcome line and stays non-owner.
    const unsetDeps = liveResolverDeps({ pin: undefined });
    const unsetTurn = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({ callId: "call-unset-1", from: OPERATOR_NUMBER, utterance: "PIN 482910" }),
      deps: unsetDeps,
    });
    expect(unsetTurn).toMatchObject({
      kind: "turn",
      sessionKey: "agent:main:voice:call-unset-1",
      senderIsOwner: false,
      words: PIN_UNSET_OUTCOME_LINE,
    });

    // 2) Unarmed PIN spoken out of turn is scrubbed to [PIN].
    const d = liveResolverDeps({ pin: PIN });
    const unarmed = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({
        callId: "call-scrub-1",
        from: "+447700900999",
        utterance: `Wait, is ${PIN} or four eight two nine one zero working?`,
      }),
      deps: d,
    });
    expect(unarmed.kind).toBe("turn");
    if (unarmed.kind !== "turn") {
      return;
    }
    expect(unarmed.words).toBe("Wait, is [PIN] or [PIN] working?");
    expect(unarmed.message).not.toContain(PIN);
    expect(unarmed.message).not.toContain("four eight two nine one zero");

    // 3) Outbound call prepared from operator's main chat to their operator number starts UNCONFIRMED.
    startVoiceSession({
      agentId: "main",
      sessionKey: "agent:main:main",
      callId: "ct_out_1",
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: { lineId: LINE.lineId, direction: "outbound", provider: "vapi", ownerNumber: true },
    });
    activeSessionKeys.add("agent:main:main");
    insertCall({
      id: "call_row_out_1",
      callToken: "ct_out_1",
      lineId: LINE.lineId,
      sessionKey: "agent:main:main",
      transport: "telephony",
      direction: "outbound",
      startedAt: 1_700_000_000_000,
      lastTurnAt: 1_700_000_000_000,
    });

    const outboundTurn1 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({
        callId: "vapi-out-1",
        from: OPERATOR_NUMBER,
        direction: "outboundPhoneCall",
        callToken: "ct_out_1",
        utterance: "Hello, delete my cron jobs",
      }),
      deps: d,
    });
    expect(outboundTurn1).toMatchObject({ kind: "turn", sessionKey: "agent:main:main", senderIsOwner: false });

    // Caller on the unconfirmed outbound call is REFUSED owner tools at dispatch.
    const outboundCallerOrigin = resolveTurnOrigin({
      sessionOrigin: "operator",
      fromAnotherSession: false,
      systemEntry: false,
      entry: {
        senderIsOwner: outboundTurn1.kind === "turn" ? outboundTurn1.senderIsOwner : false,
        telephonyTurn: true,
      },
    });
    expect(checkOutsideTurnToolCall({ toolName: "cron", turnOrigin: outboundCallerOrigin, sandboxed: false })).toEqual({
      allowed: false,
      code: "outside_turn",
      reason: "This isn't available for other people's chats.",
    });

    // Meanwhile, the operator's OWN typed turn (chat.send runs on its own connection path,
    // never reading telephony call state; see openai-http.test.ts for the live-path
    // session-row ownerAuthority test) keeps full owner authority.
    const operatorTypedOrigin = resolveTurnOrigin({
      sessionOrigin: "operator",
      fromAnotherSession: false,
      systemEntry: false,
      entry: { senderIsOwner: true, ownerAuthoritySource: "connection" },
    });
    expect(checkOutsideTurnToolCall({ toolName: "cron", turnOrigin: operatorTypedOrigin, sandboxed: false })).toEqual({
      allowed: true,
    });

    // And the caller's NEXT turn on the unconfirmed outbound call is STILL refused;
    // speaking the bridge confirmation line verbatim is redacted (P3-3).
    const outboundTurn2 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({
        callId: "vapi-out-1",
        from: OPERATOR_NUMBER,
        direction: "outboundPhoneCall",
        utterance: PIN_CONFIRMED_OUTCOME_LINE,
        userCount: 2,
      }),
      deps: d,
    });
    expect(outboundTurn2).toMatchObject({ kind: "turn", sessionKey: "agent:main:main", senderIsOwner: false });
    if (outboundTurn2.kind === "turn") {
      expect(outboundTurn2.words).not.toContain("confirmed");
      expect(outboundTurn2.words).not.toContain("Owner tools are now available");
      const meta = readTelephonyCallMetadata(outboundTurn2.session);
      expect(buildTelephonyCallInstructions(meta!)).toContain('typed "Phone PIN confirmed" system notice');
    }

    // Armed clarifier ("Sorry, say again?") does NOT burn a try and keeps pinArmed true (P3-2).
    recordTelephonyReply("agent:main:main", "What is your PIN?", { pinArmed: true });
    const clarifierTurn = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({
        callId: "vapi-out-1",
        from: OPERATOR_NUMBER,
        direction: "outboundPhoneCall",
        utterance: "Sorry, say again?",
        userCount: 3,
      }),
      deps: d,
    });
    expect(clarifierTurn).toMatchObject({
      kind: "turn",
      sessionKey: "agent:main:main",
      senderIsOwner: false,
      words: "Sorry, say again?",
    });
    expect(listPinAttemptsForCall("vapi-out-1")).toHaveLength(0);
    expect(getVoiceSession({ callId: "vapi-out-1" })?.metadata?.pinArmed).toBe(true);

    // Provider retry of a wrong PIN turn (same userMessageCount) does NOT double-count (P3-6).
    const wrongOnce = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({
        callId: "vapi-out-1",
        from: OPERATOR_NUMBER,
        direction: "outboundPhoneCall",
        utterance: "999999",
        userCount: 4,
      }),
      deps: d,
    });
    const wrongRetry = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({
        callId: "vapi-out-1",
        from: OPERATOR_NUMBER,
        direction: "outboundPhoneCall",
        utterance: "999999",
        userCount: 4,
      }),
      deps: d,
    });
    expect(wrongOnce).toMatchObject({ kind: "turn", words: formatPinWrongLine(1), senderIsOwner: false });
    expect(wrongRetry).toMatchObject({ kind: "turn", words: formatPinWrongLine(1), senderIsOwner: false });
    expect(listPinAttemptsForCall("vapi-out-1")).toHaveLength(1);

    // Once the PIN IS said on the outbound call, it unlocks owner tools for that call.
    const outboundTurn3 = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({
        callId: "vapi-out-1",
        from: OPERATOR_NUMBER,
        direction: "outboundPhoneCall",
        utterance: `My PIN is ${PIN}`,
        userCount: 5,
      }),
      deps: d,
    });
    expect(outboundTurn3).toMatchObject({
      kind: "turn",
      sessionKey: "agent:main:main",
      senderIsOwner: true,
      words: PIN_CONFIRMED_OUTCOME_LINE,
    });
    endVoiceSession({ callId: "vapi-out-1" });

    // Outbound call to a non-operator callee clears ownerNumber on rebind so a stranger
    // answering cannot spend the hourly PIN lockout budget (P3-6).
    startVoiceSession({
      agentId: "main",
      sessionKey: "agent:main:main",
      callId: "ct_out_stranger",
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: { lineId: LINE.lineId, direction: "outbound", provider: "vapi", ownerNumber: true },
    });
    const strangerOut = await resolveTelephonyTurn({
      line: LINE,
      body: vapiTurn({
        callId: "vapi-out-stranger",
        from: "+447400999888",
        direction: "outboundPhoneCall",
        callToken: "ct_out_stranger", // secret-scan-ok -- synthetic test call token
        utterance: "PIN 999999",
      }),
      deps: d,
    });
    expect(strangerOut).toMatchObject({ kind: "turn", senderIsOwner: false });
    expect(getVoiceSession({ callId: "vapi-out-stranger" })?.metadata?.ownerNumber).toBeUndefined();
    expect(listPinAttemptsForCall("vapi-out-stranger")).toHaveLength(0);
  });

  it("rehydrates an inbound operator call back into its holding chat with target preserved (P3-1) and strips [pin]", async () => {
    const now = 1_700_000_000_000;
    insertCall({
      id: "call_rehydrate_1",
      providerCallId: "vapi-rehydrate-1",
      lineId: LINE.lineId,
      sessionKey: "agent:main:main",
      transport: "telephony",
      direction: "inbound",
      from: OPERATOR_NUMBER,
      to: "+442079460000",
      startedAt: now - 10_000,
      lastTurnAt: now - 5_000,
    });
    const result = rehydrateTelephonyCalls({
      now: () => now,
      armVoiceSessionPreparationLease: vi.fn(),
    });
    expect(result.rehydrated).toEqual(["vapi-rehydrate-1"]);
    const live = getVoiceSession({ callId: "vapi-rehydrate-1" });
    expect(live).toBeDefined();
    activeSessionKeys.add(live!.sessionKey);
    // Restart puts the call back into its holding key with holdingTargetSessionKey pointing to main (P3-1).
    expect(live?.sessionKey).toBe("agent:main:voice:vapi-rehydrate-1");
    expect(live?.metadata?.ownerAuthority).toBeUndefined();
    expect(live?.metadata?.ownerNumber).toBe(true);
    expect(live?.metadata?.holdingTargetSessionKey).toBe("agent:main:main");

    // Verify stored/sanitized assistant reply removes [pin] cleanly.
    expect(stripTelephonyPinTag("[[e:say]]Please tell me your phone PIN.[[/e:say]] [pin]")).toBe(
      "[[e:say]]Please tell me your phone PIN.[[/e:say]]",
    );
    const sanitizedAssistant = stripEnvelopeFromMessage({
      role: "assistant",
      content: [{ type: "text", text: "[[e:say]]What is your PIN?[[/e:say]] [pin]" }],
    }) as { content: Array<{ text: string }> };
    expect(sanitizedAssistant.content[0].text).toBe("[[e:say]]What is your PIN?[[/e:say]]");
  });

  it("sends the missing-PIN upgrade notice once behind its done-flag when operator numbers exist and no PIN is set", async () => {
    const notify = vi.fn(async () => ({ requestId: "n-1", notifiedChannels: ["in-app"], failedChannels: [] }));
    const first = await maybeSendMissingPinUpgradeNotice({
      now: () => 1_700_000_000_000,
      getOwnerPinMetadata: async () => ({ set: false }),
      notifyOperator: notify,
    });
    expect(first).toEqual({ sent: true });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        channels: ["in-app"],
        urgency: "normal",
        message: expect.stringContaining("/admin/phone-lines"),
      }),
    );
    expect(getPhoneLinesSetting("pin_upgrade_notice_done")).toEqual({ sentAt: 1_700_000_000_000 });

    // Second run is a no-op because the done-flag is set.
    const second = await maybeSendMissingPinUpgradeNotice({
      now: () => 1_700_000_010_000,
      getOwnerPinMetadata: async () => ({ set: false }),
      notifyOperator: notify,
    });
    expect(second).toEqual({ sent: false, skippedReason: "already-done" });
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
