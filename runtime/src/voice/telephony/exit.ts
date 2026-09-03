/**
 * The one exit for a telephone call. Three triggers reach it (the provider's
 * end-of-call webhook, the agent's `[hangup]`, the three-minute idle lease)
 * and the operator's hang-up button makes a fourth; all of them end the
 * registry row, write the ended entry and close the durable call row.
 *
 * The lease fires inside voice/sessions.ts and cannot know about this
 * module, so it reaches the durable copy through the registry's ended-call
 * listener (installTelephonyExits); every direct trigger closes the row
 * itself with its own reason first, and the listener's later close is a
 * no-op on a row already ended.
 */
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { endVoiceSession, onVoiceCallEnded, recordVoiceCallEnded, type VoiceSessionRecord } from "../sessions.js";
import { type PhoneLineControlOutcome, runPhoneLineControl } from "./control.js";
import { isTelephonySession, readTelephonyCallMetadata } from "./entries.js";
import { endCallRecord, findOpenCall, getPhoneLine } from "./line-store.js";
import { resolveVaultRefsInHeaders } from "./secrets.js";

const log = createSubsystemLogger("phone-lines");

export type TelephonyEndReason = "webhook" | "hangup" | "idle" | "operator" | "stale-at-boot" | "unanswered";

/** The ended entry's `outcome`, worded for the card (Lane C reads caller-hung-up, agent-hung-up and idle; the rest show as ended). */
/** The provider was asked to end the call and refused; the chat is closed, the phone may still be up. */
export const TELEPHONY_OUTCOME_PROVIDER_REFUSED = "provider-refused-hangup";
/** How much of the provider's answer a control failure keeps in the journal. */
const CONTROL_FAILURE_BODY_CHARS = 300;

export const TELEPHONY_OUTCOME_BY_REASON: Record<TelephonyEndReason, string> = {
  webhook: "caller-hung-up",
  hangup: "agent-hung-up",
  operator: "operator-hung-up",
  idle: "idle",
  "stale-at-boot": "stale-at-boot",
  unanswered: "unanswered",
};

export type TelephonyExitDeps = {
  getPhoneLine: typeof getPhoneLine;
  runPhoneLineControl: typeof runPhoneLineControl;
  endVoiceSession: typeof endVoiceSession;
  recordVoiceCallEnded: typeof recordVoiceCallEnded;
  endCallRecord: typeof endCallRecord;
};

const DEFAULT_DEPS: TelephonyExitDeps = {
  getPhoneLine,
  runPhoneLineControl,
  endVoiceSession,
  recordVoiceCallEnded,
  endCallRecord,
};

/** Close the durable row for a session, whichever locator it was recorded under. */
function closeCallRow(deps: TelephonyExitDeps, session: VoiceSessionRecord, reason: TelephonyEndReason): boolean {
  return (
    deps.endCallRecord({ providerCallId: session.callId }, reason) ||
    deps.endCallRecord({ callToken: session.callId }, reason)
  );
}

export type TelephonyExitResult = {
  ended: boolean;
  /** What the provider said when asked to end the call, when it was asked. */
  provider?: PhoneLineControlOutcome;
  /** The provider had already ended the call when asked: the goodbye ended it, so the end is the agent's, not a refusal. */
  providerEndedFirst?: boolean;
};

/**
 * Vapi ends the call itself when the assistant speaks one of the assistant's
 * end-call phrases (endedReason `assistant-said-end-call-phrase`), so a
 * goodbye that matches one ends the call before our end request lands, and
 * that request is answered 400 with "Call <id> Not Active." (mai, 2026-09-04
 * 00:29, call 01a06963: 143 ms after Vapi's own end). The call is down and the
 * agent ended it; recording a refusal there told the chat the phone was up.
 */
const PROVIDER_CALL_NOT_ACTIVE_RE = /not active/i;

/** A 4xx to "end" whose body says the call is no longer active: ended already, not refused. */
export function providerReportsCallAlreadyEnded(outcome: PhoneLineControlOutcome): boolean {
  if (outcome.ok) {
    return false;
  }
  const status = outcome.status ?? 0;
  return status >= 400 && status < 500 && PROVIDER_CALL_NOT_ACTIVE_RE.test(outcome.response ?? "");
}

/**
 * End a telephone call. `askProvider` sends the line's `end` recipe first
 * (the agent hung up, or the operator did); a webhook-triggered exit does
 * not, because the provider has already ended the call.
 */
export async function endTelephonyCall(params: {
  session: VoiceSessionRecord;
  reason: TelephonyEndReason;
  askProvider?: boolean;
  deps?: Partial<TelephonyExitDeps>;
}): Promise<TelephonyExitResult> {
  const deps: TelephonyExitDeps = { ...DEFAULT_DEPS, ...params.deps };
  const { session, reason } = params;
  const meta = readTelephonyCallMetadata(session);
  let provider: PhoneLineControlOutcome | undefined;
  let providerEndedFirst = false;
  if (params.askProvider && meta) {
    const line = deps.getPhoneLine(meta.lineId);
    if (line?.control) {
      const controlUrl = typeof session.metadata?.controlUrl === "string" ? session.metadata.controlUrl : undefined;
      provider = await deps.runPhoneLineControl({
        recipe: { ...line.control, headers: await resolveVaultRefsInHeaders(line.lineId, line.control.headers) },
        action: "end",
        vars: { callId: session.callId, ...(controlUrl ? { controlUrl } : {}) },
      });
      if (!provider.ok && reason === "hangup" && providerReportsCallAlreadyEnded(provider)) {
        // Our own [hangup], and the provider ended the call on the goodbye
        // before we asked: the agent hung up, and the end request was the
        // fallback it did not need.
        providerEndedFirst = true;
        log.info(
          `telephone call ${session.callId}: already ended by the provider before our end request` +
            ` (status=${provider.status ?? "?"}); the goodbye ended it`,
        );
      } else if (!provider.ok) {
        // The status alone explained nothing on mai (2026-09-03: a 400 to
        // "end" with the documented body, cause unknown); the provider's own
        // words, bounded, make the next failure legible from the journal.
        const body = provider.response?.trim().slice(0, CONTROL_FAILURE_BODY_CHARS);
        log.warn(
          `telephone call ${session.callId}: provider end failed (${provider.error}` +
            `${provider.status ? ` status=${provider.status}` : ""}${body ? ` body=${JSON.stringify(body)}` : ""})`,
        );
      }
    } else {
      log.warn(
        `telephone call ${session.callId}: no control recipe on line ${meta.lineId}; the provider was not asked to end`,
      );
    }
  }
  const ended = deps.endVoiceSession({
    sessionKey: session.sessionKey,
    callId: session.callId,
    instanceId: session.instanceId,
  });
  const detail = { ...(provider ? { provider } : {}), ...(providerEndedFirst ? { providerEndedFirst } : {}) };
  if (!ended) {
    // Already gone (a race between two triggers). Make sure the row agrees.
    closeCallRow(deps, session, reason);
    return { ended: false, ...detail };
  }
  closeCallRow(deps, session, reason);
  // The chat's ended card must not report a clean end the provider refused:
  // the phone stayed up on mai after "operator-hung-up" was recorded. A call
  // the provider had already ended on the goodbye is the agent's own hang-up.
  const refused = provider !== undefined && !provider.ok && !providerEndedFirst;
  const outcome = refused ? TELEPHONY_OUTCOME_PROVIDER_REFUSED : TELEPHONY_OUTCOME_BY_REASON[reason];
  deps.recordVoiceCallEnded(ended, { outcome });
  log.info(`telephone call ${session.callId} ended (${reason}) on ${session.sessionKey}`);
  return { ended: true, ...detail };
}

/** Seconds of speech per character, roughly 150 words a minute, plus a little for the provider's tail. */
const HANGUP_GRACE_BASE_MS = 800;
const HANGUP_GRACE_PER_CHAR_MS = 60;
const HANGUP_GRACE_MAX_MS = 15_000;

/** How long to let the goodbye play before asking the provider to end. */
export function hangupGraceMs(spokenChars: number): number {
  return Math.min(HANGUP_GRACE_MAX_MS, HANGUP_GRACE_BASE_MS + Math.max(0, spokenChars) * HANGUP_GRACE_PER_CHAR_MS);
}

/**
 * The agent said `[hangup]`. The reply is still being spoken by the provider
 * when the stream closes, so the end is asked for after an estimate of that
 * speech; a caller who keeps talking meanwhile simply gets another turn.
 */
export function scheduleTelephonyHangup(params: {
  session: VoiceSessionRecord;
  spokenChars: number;
  deps?: Partial<TelephonyExitDeps>;
  graceMs?: number;
}): ReturnType<typeof setTimeout> {
  const timer = setTimeout(
    () => {
      void endTelephonyCall({ session: params.session, reason: "hangup", askProvider: true, deps: params.deps });
    },
    params.graceMs ?? hangupGraceMs(params.spokenChars),
  );
  timer.unref?.();
  return timer;
}

/**
 * Boot: whichever exit ends a telephone call (the lease included), close the
 * durable row if the trigger did not. A prepared call that never connected
 * closes as unanswered; a connected one as idle.
 */
export function installTelephonyExits(deps: Partial<TelephonyExitDeps> = {}): () => void {
  const resolved: TelephonyExitDeps = { ...DEFAULT_DEPS, ...deps };
  return onVoiceCallEnded((session) => {
    if (!isTelephonySession(session)) {
      return;
    }
    const open = findOpenCall({ providerCallId: session.callId }) ?? findOpenCall({ callToken: session.callId });
    if (!open) {
      return;
    }
    const reason: TelephonyEndReason = open.providerCallId ? "idle" : "unanswered";
    resolved.endCallRecord({ id: open.id }, reason);
    log.info(`telephone call ${session.callId} row closed at exit (${reason})`);
  });
}
