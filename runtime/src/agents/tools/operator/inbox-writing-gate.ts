/**
 * Per-session skill gate for writes through the `questions` inbox tool
 * (T-1215 step 3, D-1214-unified-inbox-writing-skill-and-gate, D-1126).
 *
 * Gated writes (`ask`, `inform`, `update`, `replace`) pass once per session
 * and again after each compaction when any of these holds:
 *   1. `inbox-writing` is pinned in the session's `loadedSkills`;
 *   2. `inbox-writing` was loaded in full since the last compaction
 *      (`SessionEntry.hydrated.skills`, matched against `compactionCount`);
 *   3. this session already confirmed via the one-time token fallback at the
 *      current compaction count (used by sessions that cannot record `skills_load`,
 *      such as a harness calling over MCP).
 *
 * Exempt actions (`list`, `close`, `withdraw`, `answered_here`, `remind`) never
 * pass through this gate. `operator_ask`, `operator_notify`, flows and Arc's
 * own notices are outside the `questions` tool and are never gated here.
 */

import type { SkillWindowRow } from "../../../config/sessions/types.js";
import { normalizeNotificationLevel, normalizeUrgentReason } from "../../../notifications/contract.js";
import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import { readSkillWindowRow } from "../../../sessions/session-skill-state.js";
import { resolveGlobalMap } from "../../../shared/global-singleton.js";
import { confirmReasonRequiredMessage, confirmRequiredMessage, toolCallConfirmOf } from "../../confirm/call.js";
import { cleanConfirmReason } from "../../confirm/reason.js";
import { recordConfirmedCall } from "../../confirm/record.js";
import {
  CONFIRM_TOKEN_TTL_MS,
  consumeConfirmToken,
  issueConfirmToken,
  type ConfirmBinding,
  type ConfirmRefusal,
} from "../../confirm/tokens.js";

export const INBOX_WRITING_SKILL_NAME = "inbox-writing";
export const INBOX_WRITING_CONFIRM_KIND = "inbox:writing-skill";
export const INBOX_WRITING_GATED_ACTIONS = ["ask", "inform", "update", "replace"] as const;
export type InboxWritingGatedAction = (typeof INBOX_WRITING_GATED_ACTIONS)[number];

const GATED_ACTION_SET: ReadonlySet<string> = new Set(INBOX_WRITING_GATED_ACTIONS);

/** Bounded LRU map of sessions confirmed via the token fallback, keyed by lowercase sessionKey. */
const CONFIRMED_SESSIONS_KEY = Symbol.for("player-one.operator.inbox-writing-gate");
const MAX_CONFIRMED_SESSIONS = 2_000;

export type ReadInboxSkillWindow = (agentId: string, sessionKey: string) => SkillWindowRow | undefined;

export type InboxWritingGateRequest = {
  action: InboxWritingGatedAction;
  params: Record<string, unknown>;
  agentId: string;
  sessionKey: string;
  runId?: string;
  now?: number;
  readSkillWindow?: ReadInboxSkillWindow;
};

export type InboxWritingGateVerdict =
  | {
      ok: true;
      /**
       * True when a non-urgent write presented a confirm token so the confirm-time
       * `reason` must not be forwarded to urgent-reason validation or stored on the entry.
       */
      stripConfirmReason: boolean;
      /** Logs the confirmation and writes the passive chat entry after a token fallback succeeds. */
      recordConfirmed?: () => void;
    }
  | {
      ok: false;
      error: "confirm_required" | "confirm_reason_required";
      message: string;
    };

const URGENT_REFUSED_BECAUSE: Record<Exclude<ConfirmRefusal["refusal"], "facts-changed">, string> = {
  "unknown-or-used": "that token was already used, or is not one this gateway issued",
  expired: "that token had expired",
  "other-run": "that token was issued to another chat or another run",
  "other-part": "that token was issued for a different call",
  "other-kind": "that token was issued for something else",
};

function confirmedSessions(): Map<string, number> {
  return resolveGlobalMap<string, number>(CONFIRMED_SESSIONS_KEY);
}

function sessionMapKey(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

function markSessionConfirmed(sessionKey: string, compactionCount: number): void {
  const key = sessionMapKey(sessionKey);
  if (!key) {
    return;
  }
  const sessions = confirmedSessions();
  sessions.delete(key);
  sessions.set(key, compactionCount);
  while (sessions.size > MAX_CONFIRMED_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    sessions.delete(oldest);
  }
}

function defaultReadSkillWindow(agentId: string, sessionKey: string): SkillWindowRow | undefined {
  const trimmedAgent = agentId.trim();
  const resolvedAgent =
    trimmedAgent && trimmedAgent !== "unknown" ? trimmedAgent : resolveAgentIdFromSessionKey(sessionKey);
  return readSkillWindowRow(resolvedAgent, sessionKey);
}

function isPinnedInSession(row: SkillWindowRow | undefined): boolean {
  return Array.isArray(row?.loadedSkills) && row.loadedSkills.includes(INBOX_WRITING_SKILL_NAME);
}

function isLoadedInCurrentWindow(row: SkillWindowRow | undefined, compactionCount: number): boolean {
  const hydrated = row?.hydrated;
  if (!hydrated || hydrated.compactionCount !== compactionCount) {
    return false;
  }
  return Object.prototype.hasOwnProperty.call(hydrated.skills, INBOX_WRITING_SKILL_NAME);
}

function isUrgentInboxWrite(action: InboxWritingGatedAction, params: Record<string, unknown>): boolean {
  if (action !== "ask" && action !== "inform" && action !== "replace") {
    return false;
  }
  return typeof params.urgency === "string" && normalizeNotificationLevel(params.urgency) === "urgent";
}

function stripPrefix(error: "confirm_required" | "confirm_reason_required", text: string): string {
  const prefix = `${error}: `;
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

function urgentConfirmRequiredMessage(params: {
  tool: string;
  token: string;
  hasUrgentReason: boolean;
  refused?: ConfirmRefusal;
}): string {
  const because = params.refused
    ? params.refused.refusal === "facts-changed"
      ? "your urgent reason changed or the session compacted since that token was issued"
      : URGENT_REFUSED_BECAUSE[params.refused.refusal]
    : undefined;
  const why = because ? ` The token sent was not taken: ${because}.` : "";
  const ttlMinutes = Math.round(CONFIRM_TOKEN_TTL_MS / 60_000);
  const retryInstruction = params.hasUrgentReason
    ? `re-send the same ${params.tool} call unchanged, adding confirm: "${params.token}"; keep your reason as written (it is the Urgent line the operator sees).`
    : `re-send the same ${params.tool} call with confirm: "${params.token}" and your one-line urgent reason (it is the Urgent line the operator sees).`;
  return (
    `writing to the operator inbox requires the "${INBOX_WRITING_SKILL_NAME}" skill to be loaded once per session ` +
    `(and again after each compaction); load it with skills_load({ skill: "${INBOX_WRITING_SKILL_NAME}" }) and re-send this call.${why} ` +
    `If your session does not record skills_load, ${retryInstruction} ` +
    `The token works once, for this exact call, for the next ${ttlMinutes} minutes.`
  );
}

export function isInboxWritingGatedAction(action: string): action is InboxWritingGatedAction {
  return GATED_ACTION_SET.has(action);
}

export function checkInboxWritingGate(request: InboxWritingGateRequest): InboxWritingGateVerdict {
  const trimmedSessionKey = request.sessionKey.trim();
  const normalizedKey = sessionMapKey(trimmedSessionKey);
  const resolvedRunId = request.runId?.trim() || "no-run";
  const now = request.now ?? Date.now();
  const isUrgent = isUrgentInboxWrite(request.action, request.params);
  const confirm = toolCallConfirmOf("questions", request.params);
  const stripConfirmReason = !isUrgent && Boolean(confirm.presented);

  const row = (request.readSkillWindow ?? defaultReadSkillWindow)(request.agentId, trimmedSessionKey);
  const compactionCount = row?.compactionCount ?? 0;

  if (isPinnedInSession(row) || isLoadedInCurrentWindow(row, compactionCount)) {
    return { ok: true, stripConfirmReason };
  }

  if (confirmedSessions().get(normalizedKey) === compactionCount) {
    return { ok: true, stripConfirmReason };
  }

  const urgentReason = isUrgent ? (normalizeUrgentReason(request.params.reason) ?? "") : undefined;
  const binding: ConfirmBinding = {
    kind: INBOX_WRITING_CONFIRM_KIND,
    sessionKey: trimmedSessionKey,
    runId: resolvedRunId,
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: JSON.stringify({
      skill: INBOX_WRITING_SKILL_NAME,
      compactionCount,
      ...(isUrgent ? { urgentReason } : {}),
    }),
  };

  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      const text = confirmReasonRequiredMessage({
        tool: confirm.tool,
        why: isUrgent
          ? "this urgent entry needs the operator now (keep your urgent reason as written)"
          : `you are confirming you read the ${INBOX_WRITING_SKILL_NAME} skill`,
      });
      return {
        ok: false,
        error: "confirm_reason_required",
        message: stripPrefix("confirm_reason_required", text),
      };
    }
    const spent = consumeConfirmToken(confirm.presented.token, binding, now);
    if (spent.ok) {
      confirm.state.confirmed = true;
      markSessionConfirmed(trimmedSessionKey, compactionCount);
      return {
        ok: true,
        stripConfirmReason,
        recordConfirmed: () =>
          void recordConfirmedCall({
            kind: INBOX_WRITING_CONFIRM_KIND,
            tool: confirm.tool,
            summary: `that the ${INBOX_WRITING_SKILL_NAME} skill was read before writing to the inbox`,
            reason,
            sessionKey: trimmedSessionKey,
            runId: resolvedRunId,
            data: { action: request.action, skill: INBOX_WRITING_SKILL_NAME, compactionCount },
          }),
      };
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }

  const { token } = issueConfirmToken(binding, now);
  if (isUrgent) {
    return {
      ok: false,
      error: "confirm_required",
      message: urgentConfirmRequiredMessage({
        tool: confirm.tool,
        token,
        hasUrgentReason: Boolean(urgentReason),
        ...(refused ? { refused } : {}),
      }),
    };
  }

  const text = confirmRequiredMessage({
    facts: `writing to the operator inbox requires the "${INBOX_WRITING_SKILL_NAME}" skill to be loaded once per session (and again after each compaction); load it with skills_load({ skill: "${INBOX_WRITING_SKILL_NAME}" }) and re-send this call`,
    tool: confirm.tool,
    token,
    intent: `confirm you have read the ${INBOX_WRITING_SKILL_NAME} skill (if your session does not record skills_load)`,
    factsChanged: "the session compacted since that token was issued",
    ...(refused ? { refused } : {}),
  });
  return {
    ok: false,
    error: "confirm_required",
    message: stripPrefix("confirm_required", text),
  };
}

/** Called at compaction completion so mid-run compactions re-arm the gate immediately. */
export function forgetInboxWritingGate(sessionKey: string | undefined): void {
  const key = sessionKey ? sessionMapKey(sessionKey) : "";
  if (key) {
    confirmedSessions().delete(key);
  }
}

/** @internal -- tests only: mark a session as confirmed at the given compaction count. */
export function markInboxWritingSkillConfirmedForTests(sessionKey: string, compactionCount = 0): void {
  markSessionConfirmed(sessionKey, compactionCount);
}

/** @internal -- tests only: clear every session's fallback confirmation mark. */
export function resetInboxWritingGateForTests(): void {
  confirmedSessions().clear();
}
