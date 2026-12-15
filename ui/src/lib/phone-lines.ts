/**
 * Phone lines as the Admin > Phone lines page sees them: the shapes the
 * runtime's `phoneLine.list`, `phoneLine.calls`, `phoneLine.update`,
 * `phoneLine.test` and `phoneLine.remove` answer (runtime/src/voice/telephony/
 * admin-methods.ts), read defensively off the wire, and the pure helpers the
 * section and its editor share: the call's wording (the ended card's own,
 * through describeCallOutcome), the editor's line-per-value parsing, and the
 * update patch built from what actually changed.
 *
 * Pure: no React and no gateway.
 */
import { describeCallOutcome, formatCallDuration, readCallOutcome } from "@/lib/telephony-calls";

export const PHONE_LINE_LIST_METHOD = "phoneLine.list";
export const PHONE_LINE_CALLS_METHOD = "phoneLine.calls";
export const PHONE_LINE_UPDATE_METHOD = "phoneLine.update";
export const PHONE_LINE_TEST_METHOD = "phoneLine.test";
export const PHONE_LINE_REMOVE_METHOD = "phoneLine.remove";
export const PHONE_LINES_PIN_STATUS_METHOD = "phoneLines.pin.status";
export const PHONE_LINES_PIN_SET_METHOD = "phoneLines.pin.set";
export const PHONE_LINES_PIN_CLEAR_METHOD = "phoneLines.pin.clear";

/** The setup skill the empty state points at; settled with Lane B (private-repo/1p/plans/voice/details/telephony-bridge-log.md). */
export const PHONE_LINES_SKILL = "phone-lines";
/** What one page of calls asks for; the runtime caps a page at 200. */
export const PHONE_CALLS_PAGE_SIZE = 50;

export type PhoneLineCallerChats = "per-caller" | "per-call";
export type PhoneLineBinding = { number: string; chat: string };
export type PhoneLineStatus = "ready" | "re-register";

export type PhoneLineSummary = {
  lineId: string;
  agentId: string;
  name?: string;
  provider: string;
  mode: string;
  numbers: string[];
  operatorNumbers: string[];
  /** Masked: the first characters and an ellipsis, never the key. */
  keyPrefix: string;
  status: PhoneLineStatus;
  /** Why the line is refused, when `status` is `re-register`. */
  reason?: string;
  keyRef?: string;
  webhookSecretRef?: string;
  controlActions: string[];
  /** The recipe itself; `phoneLine.list` answers the operator, so it carries it for the editor. */
  control?: Record<string, unknown>;
  flushToken?: string;
  callerChats: PhoneLineCallerChats;
  bindings: PhoneLineBinding[];
  modelUrl?: string;
  webhookUrl?: string;
  createdAt?: string;
};

export type PhoneCallSummary = {
  id: string;
  providerCallId?: string;
  lineId: string;
  lineName?: string;
  agentId?: string;
  direction: "inbound" | "outbound";
  from?: string;
  to?: string;
  startedAt: number;
  lastTurnAt?: number;
  endedAt?: number;
  durationMs?: number;
  /** How the call ended, the same word the chat's ended entry carries. */
  outcome?: string;
  /** The provider's own end reason, verbatim, when it gave one. */
  providerReason?: string;
  sessionKey: string;
  live: boolean;
};

export type PhoneCallsPage = { calls: PhoneCallSummary[]; nextCursor?: string };

export type PhoneLineCheck = { check: string; ok: boolean; detail: string };
export type PhoneLineTestResult = { ok: boolean; checks: PhoneLineCheck[]; note?: string };

export type PhonePinStatus = {
  set: boolean;
  updatedAt?: number;
  lockedUntil?: number;
  hasOperatorNumbers: boolean;
};

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function cleanNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readBindings(value: unknown): PhoneLineBinding[] {
  if (!Array.isArray(value)) return [];
  const bindings: PhoneLineBinding[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const number = cleanString(item.number);
    const chat = cleanString(item.chat);
    if (number && chat) bindings.push({ number, chat });
  }
  return bindings;
}

function readLine(value: unknown): PhoneLineSummary | undefined {
  if (!isRecord(value)) return undefined;
  const lineId = cleanString(value.lineId);
  if (!lineId) return undefined;
  const name = cleanString(value.name);
  const reason = cleanString(value.reason);
  const keyRef = cleanString(value.keyRef);
  const webhookSecretRef = cleanString(value.webhookSecretRef);
  const flushToken = cleanString(value.flushToken);
  const modelUrl = cleanString(value.modelUrl);
  const webhookUrl = cleanString(value.webhookUrl);
  const createdAt = cleanString(value.createdAt);
  return {
    lineId,
    agentId: cleanString(value.agentId) ?? "",
    ...(name ? { name } : {}),
    provider: cleanString(value.provider) ?? "",
    mode: cleanString(value.mode) ?? "brain",
    numbers: stringList(value.numbers),
    operatorNumbers: stringList(value.operatorNumbers),
    keyPrefix: cleanString(value.keyPrefix) ?? "",
    status: value.status === "re-register" ? "re-register" : "ready",
    ...(reason ? { reason } : {}),
    ...(keyRef ? { keyRef } : {}),
    ...(webhookSecretRef ? { webhookSecretRef } : {}),
    controlActions: stringList(value.controlActions),
    ...(isRecord(value.control) ? { control: value.control } : {}),
    ...(flushToken ? { flushToken } : {}),
    callerChats: value.callerChats === "per-call" ? "per-call" : "per-caller",
    bindings: readBindings(value.bindings),
    ...(modelUrl ? { modelUrl } : {}),
    ...(webhookUrl ? { webhookUrl } : {}),
    ...(createdAt ? { createdAt } : {}),
  };
}

/** The `phoneLine.list` payload's lines; anything malformed is left out, and a payload with no list reads as none. */
export function readPhoneLines(payload: unknown): PhoneLineSummary[] {
  if (!isRecord(payload) || !Array.isArray(payload.lines)) return [];
  return payload.lines.map(readLine).filter((line): line is PhoneLineSummary => line !== undefined);
}

/** One line off a `phoneLine.update` receipt. */
export function readPhoneLine(payload: unknown): PhoneLineSummary | undefined {
  return isRecord(payload) ? readLine(payload.line) : undefined;
}

function readCall(value: unknown): PhoneCallSummary | undefined {
  if (!isRecord(value)) return undefined;
  const id = cleanString(value.id);
  const lineId = cleanString(value.lineId);
  const sessionKey = cleanString(value.sessionKey);
  const startedAt = cleanNumber(value.startedAt);
  if (!id || !lineId || !sessionKey || startedAt === undefined) return undefined;
  const providerCallId = cleanString(value.providerCallId);
  const lineName = cleanString(value.lineName);
  const agentId = cleanString(value.agentId);
  const from = cleanString(value.from);
  const to = cleanString(value.to);
  const lastTurnAt = cleanNumber(value.lastTurnAt);
  const endedAt = cleanNumber(value.endedAt);
  const durationMs = cleanNumber(value.durationMs);
  const outcome = cleanString(value.outcome);
  const providerReason = cleanString(value.providerReason);
  return {
    id,
    ...(providerCallId ? { providerCallId } : {}),
    lineId,
    ...(lineName ? { lineName } : {}),
    ...(agentId ? { agentId } : {}),
    direction: value.direction === "outbound" ? "outbound" : "inbound",
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    startedAt,
    ...(lastTurnAt === undefined ? {} : { lastTurnAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(outcome ? { outcome } : {}),
    ...(providerReason ? { providerReason } : {}),
    sessionKey,
    live: value.live === true,
  };
}

/** The `phoneLine.calls` payload: the page's rows and the cursor for the next one, when there is one. */
export function readPhoneCallsPage(payload: unknown): PhoneCallsPage {
  if (!isRecord(payload) || !Array.isArray(payload.calls)) return { calls: [] };
  const calls = payload.calls.map(readCall).filter((call): call is PhoneCallSummary => call !== undefined);
  const nextCursor = cleanString(payload.nextCursor);
  return { calls, ...(nextCursor ? { nextCursor } : {}) };
}

/** The `phoneLine.test` payload. */
export function readPhoneLineTestResult(payload: unknown): PhoneLineTestResult {
  if (!isRecord(payload)) return { ok: false, checks: [] };
  const checks: PhoneLineCheck[] = [];
  if (Array.isArray(payload.checks)) {
    for (const item of payload.checks) {
      if (!isRecord(item)) continue;
      const check = cleanString(item.check);
      if (!check) continue;
      checks.push({ check, ok: item.ok === true, detail: cleanString(item.detail) ?? "" });
    }
  }
  const note = cleanString(payload.note);
  return { ok: payload.ok === true, checks, ...(note ? { note } : {}) };
}

/** The `phoneLines.pin.status` payload. Never carries a PIN value. */
export function readPhonePinStatus(payload: unknown): PhonePinStatus {
  if (!isRecord(payload)) return { set: false, hasOperatorNumbers: false };
  const updatedAt = cleanNumber(payload.updatedAt);
  const lockedUntil = cleanNumber(payload.lockedUntil);
  return {
    set: payload.set === true,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(lockedUntil !== undefined ? { lockedUntil } : {}),
    hasOperatorNumbers: payload.hasOperatorNumbers === true,
  };
}

/** 24-hour clock time for a lockout expiry, e.g. "23:10". */
export function formatPinClock(epochMs: number): string {
  const at = new Date(epochMs);
  if (!Number.isFinite(at.getTime())) return "";
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Copy.

/** The line's name, or its id when it has none. */
export function phoneLineLabel(line: Pick<PhoneLineSummary, "lineId" | "name">): string {
  return line.name ?? line.lineId;
}

/** Where an unbound caller's words go, in the operator's terms. */
export function describeCallerChats(policy: PhoneLineCallerChats): string {
  return policy === "per-call" ? "A new chat for every call" : "One chat per caller, continued on every call";
}

/** Where a bound number's calls go, in the operator's terms. */
export function describeBindingChat(chat: string): string {
  if (chat === "main") return "the main chat";
  if (chat === "per-call") return "a new chat each call";
  return chat;
}

/** The other party's number: the caller on an inbound call, the callee on an outbound one. */
export function callRemoteParty(call: Pick<PhoneCallSummary, "direction" | "from" | "to">): string | undefined {
  return call.direction === "inbound" ? call.from : call.to;
}

/** "Inbound from +44…" / "Outbound to +44…", the unknown number spelt out. */
export function describePhoneCall(call: Pick<PhoneCallSummary, "direction" | "from" | "to">): string {
  const number = callRemoteParty(call) ?? "an unknown number";
  return call.direction === "inbound" ? `Inbound from ${number}` : `Outbound to ${number}`;
}

/**
 * The call's outcome in the ended card's wording (describeCallOutcome), or
 * what the row can honestly say instead: in progress while the registry
 * holds it, "Not ended yet" for an open row the registry has let go of.
 */
export function describePhoneCallOutcome(
  call: Pick<PhoneCallSummary, "live" | "endedAt" | "outcome" | "providerReason">,
): string {
  if (call.live) return "In progress";
  const outcome = describeCallOutcome(readCallOutcome(call.outcome), call.providerReason);
  if (outcome) return outcome;
  return call.endedAt === undefined ? "Not ended yet" : "Ended";
}

/** How long the call has run: its recorded length, or the clock since it started while it is live. */
export function phoneCallDurationMs(
  call: Pick<PhoneCallSummary, "live" | "startedAt" | "durationMs">,
  nowMs: number,
): number | undefined {
  if (call.durationMs !== undefined) return call.durationMs;
  if (call.live) return Math.max(0, nowMs - call.startedAt);
  return undefined;
}

/** The duration cell: "4:32", or a dash when the row has none. */
export function formatPhoneCallDuration(
  call: Pick<PhoneCallSummary, "live" | "startedAt" | "durationMs">,
  nowMs: number,
): string {
  const ms = phoneCallDurationMs(call, nowMs);
  return ms === undefined ? "—" : formatCallDuration(ms);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** "Today 14:32", "Yesterday 09:05", "3 Sep 14:32", "3 Sep 2025 14:32": the reader's local clock, 24-hour. */
export function formatPhoneCallTime(startedAt: number, now: Date): string {
  const at = new Date(startedAt);
  if (!Number.isFinite(at.getTime())) return "";
  const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  if (sameDay(at, now)) return `Today ${clock}`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameDay(at, yesterday)) return `Yesterday ${clock}`;
  const day = `${at.getDate()} ${MONTHS[at.getMonth()]}`;
  return at.getFullYear() === now.getFullYear() ? `${day} ${clock}` : `${day} ${at.getFullYear()} ${clock}`;
}

// ---------------------------------------------------------------------------
// The editor: one value per line in the text fields, and the patch of what changed.

/** Numbers as typed: one per line or comma-separated; blanks dropped. The runtime normalises to E.164 and refuses what it cannot. */
export function parseNumberLines(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function formatNumberLines(numbers: readonly string[]): string {
  return numbers.join("\n");
}

/** Bindings as typed: `<number> <chat>` per line, the chat being `main`, `per-call` or one of the agent's session keys. */
export function parseBindingLines(text: string): { bindings: PhoneLineBinding[]; error?: string } {
  const bindings: PhoneLineBinding[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].trim();
    if (!raw) continue;
    const parts = raw.split(/\s+/);
    if (parts.length !== 2) {
      return {
        bindings,
        error: `Line ${index + 1}: write the number, a space, then the chat (main, per-call or a session key).`,
      };
    }
    bindings.push({ number: parts[0], chat: parts[1] });
  }
  return { bindings };
}

export function formatBindingLines(bindings: readonly PhoneLineBinding[]): string {
  return bindings.map((binding) => `${binding.number} ${binding.chat}`).join("\n");
}

/** The control recipe as typed: empty clears it; otherwise one JSON object. */
export function parseControlRecipeText(text: string): { control: Record<string, unknown> | null; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { control: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { control: null, error: "The control recipe must be valid JSON." };
  }
  if (!isRecord(parsed)) {
    return { control: null, error: "The control recipe must be a JSON object with url, headers and actions." };
  }
  return { control: parsed };
}

export function formatControlRecipe(control: Record<string, unknown> | undefined): string {
  return control ? JSON.stringify(control, null, 2) : "";
}

export type PhoneLineDraft = {
  name: string;
  callerChats: PhoneLineCallerChats;
  numbers: string;
  operatorNumbers: string;
  bindings: string;
  flushToken: string;
  control: string;
};

export type PhoneLineDraftField = keyof PhoneLineDraft;

/** The editor's starting values, from the line as listed. */
export function draftFromPhoneLine(line: PhoneLineSummary): PhoneLineDraft {
  return {
    name: line.name ?? "",
    callerChats: line.callerChats,
    numbers: formatNumberLines(line.numbers),
    operatorNumbers: formatNumberLines(line.operatorNumbers),
    bindings: formatBindingLines(line.bindings),
    flushToken: line.flushToken ?? "",
    control: formatControlRecipe(line.control),
  };
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * What `phoneLine.update` is sent: only the fields whose value differs from
 * the line as listed, in the runtime's own shapes (`null` clears a name, a
 * flush token or the recipe; an empty list clears the bindings). A field
 * that cannot be read is an error against that field and nothing is sent.
 */
export function buildPhoneLineUpdate(
  line: PhoneLineSummary,
  draft: PhoneLineDraft,
): { patch: Record<string, unknown>; errors: Partial<Record<PhoneLineDraftField, string>> } {
  const patch: Record<string, unknown> = {};
  const errors: Partial<Record<PhoneLineDraftField, string>> = {};

  const name = draft.name.trim();
  if (name !== (line.name ?? "")) patch.name = name || null;

  if (draft.callerChats !== line.callerChats) patch.callerChats = draft.callerChats;

  const numbers = parseNumberLines(draft.numbers);
  if (!sameJson(numbers, line.numbers)) patch.numbers = numbers;

  const operatorNumbers = parseNumberLines(draft.operatorNumbers);
  if (!sameJson(operatorNumbers, line.operatorNumbers)) patch.operatorNumbers = operatorNumbers;

  const bindings = parseBindingLines(draft.bindings);
  if (bindings.error) {
    errors.bindings = bindings.error;
  } else if (!sameJson(bindings.bindings, line.bindings)) {
    patch.bindings = bindings.bindings;
  }

  const flushToken = draft.flushToken.trim();
  if (flushToken !== (line.flushToken ?? "")) patch.flushToken = flushToken || null;

  const control = parseControlRecipeText(draft.control);
  if (control.error) {
    errors.control = control.error;
  } else if (!sameJson(control.control, line.control ?? null)) {
    patch.control = control.control;
  }

  return { patch, errors };
}
