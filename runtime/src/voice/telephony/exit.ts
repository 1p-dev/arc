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
 *
 * Asking the provider to end is a protocol, not one request (mai, 2026-09-04
 * 08:55, calls 01a06b32 and 01a06b33). Vapi ends the call itself the moment
 * the assistant speaks one of its end-call phrases, so the end request that
 * follows the goodbye is usually answered 400 "Not Active" for a call that
 * is already down, while the handset can take seconds more to drop; and the
 * same 400 is what a provider that will not end a live call answers. A 4xx
 * proves nothing on its own. The exit confirms the end through the line's
 * end-of-call event within a window, retries once, posts the terminator
 * (the recipe's `say-and-end`: the provider speaks one word and ends the
 * call after it), and records a refusal only when all of that fails.
 */
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  endVoiceSession,
  getVoiceSession,
  onVoiceCallEnded,
  recordVoiceCallEnded,
  type VoiceSessionRecord,
} from "../sessions.js";
import {
  type PhoneLineControlAction,
  type PhoneLineControlOutcome,
  type PhoneLineControlRecipe,
  runPhoneLineControl,
} from "./control.js";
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
/**
 * How long the exit waits for the provider's end-of-call event before its
 * next step. Vapi's report reached mai 6.3 s after the goodbye (call
 * 01a06b6a, 09:56); five seconds let it arrive to nobody, and the exit went
 * on to retry and to post the terminator at a dead call.
 */
export const PROVIDER_END_CONFIRMATION_MS = 15_000;
/** What the terminator speaks; the provider ends the call after it. */
export const TERMINATOR_MESSAGE = "Goodbye.";

/** The provider ended the call at its own time limit. */
export const TELEPHONY_OUTCOME_TIME_LIMIT = "time-limit";
/** The provider ended the call for a reason of its own; the ended entry carries it verbatim. */
export const TELEPHONY_OUTCOME_PROVIDER_ENDED = "provider-ended";

/**
 * The outcome for a provider-ended call, from the words in its end reason,
 * not one vendor's exact strings. Vapi's are the pinned examples:
 * `customer-ended-call` is the caller; `assistant-said-end-call-phrase`,
 * `assistant-ended-call` and `assistant-ended-call-after-message-spoken` the
 * agent; `silence-timed-out` a silence; `exceeded-max-duration` the time
 * limit. Anything else, and no reason at all, is the provider's own end
 * (mai, 13:33 on 2026-09-04: a silence timeout was carded as the caller
 * hanging up, because every webhook exit read as one).
 */
export function outcomeForProviderReason(reason: string | undefined): string {
  // Separators become spaces so "caller_disconnected" and "hung-up" read as words.
  const words = (reason ?? "").toLowerCase().replace(/[_-]+/g, " ").trim();
  if (!words) {
    return TELEPHONY_OUTCOME_PROVIDER_ENDED;
  }
  const ended = /\b(ended|end call|hung|hungup|hangup|hang up|disconnected)\b/.test(words);
  if (/\b(customer|user|caller)\b/.test(words) && ended) {
    return "caller-hung-up";
  }
  if (/\b(assistant|agent)\b/.test(words) && ended) {
    return "agent-hung-up";
  }
  if (/silence/.test(words)) {
    return "idle";
  }
  if (/max duration|duration exceeded|time limit/.test(words)) {
    return TELEPHONY_OUTCOME_TIME_LIMIT;
  }
  return TELEPHONY_OUTCOME_PROVIDER_ENDED;
}

export const TELEPHONY_OUTCOME_BY_REASON: Record<TelephonyEndReason, string> = {
  /** A provider end with no reason to read; `outcomeForProviderReason` decides from the reason when there is one. */
  webhook: TELEPHONY_OUTCOME_PROVIDER_ENDED,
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
  /** The live registry row, read at each post for the freshest control URL. */
  getVoiceSession: typeof getVoiceSession;
};

const DEFAULT_DEPS: TelephonyExitDeps = {
  getPhoneLine,
  runPhoneLineControl,
  endVoiceSession,
  recordVoiceCallEnded,
  endCallRecord,
  getVoiceSession,
};

/**
 * Close the durable row for a session, whichever locator it was recorded
 * under, with the resolved outcome the ended entry gets and the provider's
 * reason, so the Phone lines page and the card read one fact.
 */
function closeCallRow(
  deps: TelephonyExitDeps,
  session: VoiceSessionRecord,
  outcome: string,
  providerReason?: string,
): boolean {
  const close = (locator: { providerCallId?: string; callToken?: string }) =>
    providerReason
      ? deps.endCallRecord(locator, outcome, undefined, providerReason)
      : deps.endCallRecord(locator, outcome);
  return close({ providerCallId: session.callId }) || close({ callToken: session.callId });
}

/**
 * How the provider's side of an exit was settled: `accepted` (end answered
 * 2xx), `confirmed` (a refused end, then the provider's own end-of-call event
 * within the window), `accepted-on-retry`, `terminator` (say-and-end answered
 * 2xx, the event still to come), or `refused` (all of it failed).
 */
export type ProviderEndOutcome = "accepted" | "confirmed" | "accepted-on-retry" | "terminator" | "refused";

export type TelephonyExitResult = {
  ended: boolean;
  /** The provider's last answer, when it was asked. */
  provider?: PhoneLineControlOutcome;
  /** How the provider's end was settled, when it was asked. */
  providerEnd?: ProviderEndOutcome;
  /** The provider's own end reason, when its end-of-call event confirmed the end. */
  providerReason?: string;
};

/** What the webhook consumer hands an exit waiting for the provider's end-of-call event. */
export type ProviderEndSignal = { kind?: string; reason?: string };

/**
 * An exit in the middle of asking the provider to end. The entry lives for
 * the whole protocol, not only while a wait is open, so an event that lands
 * between two steps (mai, call 01a06b6a: the report arrived 1.3 s after the
 * first window closed, while the retry was in flight) still reaches it.
 */
type PendingProviderEnd = {
  signal?: ProviderEndSignal;
  waiter?: (signal: ProviderEndSignal) => void;
};

const pendingProviderEnds = new Map<string, PendingProviderEnd>();

/**
 * The webhook consumer's side. When an exit is asking the provider to end
 * this call, the event is handed to it and the answer is true: that exit
 * concludes "the provider ended it" at its next step and ends the call with
 * its own reason, and the consumer ends nothing itself. False when no exit
 * is asking, and the consumer ends the call as it always did. One
 * conclusion, whichever side sees the end first.
 */
export function notifyProviderEndedCall(callId: string, signal: ProviderEndSignal = {}): boolean {
  const pending = pendingProviderEnds.get(callId);
  if (!pending) {
    return false;
  }
  pending.signal = signal;
  const waiter = pending.waiter;
  pending.waiter = undefined;
  waiter?.(signal);
  return true;
}

function waitForProviderEnd(pending: PendingProviderEnd, ms: number): Promise<ProviderEndSignal | undefined> {
  if (pending.signal) {
    return Promise.resolve(pending.signal);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.waiter = undefined;
      resolve(undefined);
    }, ms);
    timer.unref?.();
    pending.waiter = (signal) => {
      clearTimeout(timer);
      resolve(signal);
    };
  });
}

/** The provider's answer to a failed control post: status and body, bounded, always. */
function describeFailure(outcome: PhoneLineControlOutcome): string {
  if (outcome.ok) {
    return `status=${outcome.status}`;
  }
  const body = outcome.response?.trim().slice(0, CONTROL_FAILURE_BODY_CHARS);
  return `${outcome.error}${outcome.status ? ` status=${outcome.status}` : ""}${body ? ` body=${JSON.stringify(body)}` : ""}`;
}

type ProviderEndSettlement = { provider: PhoneLineControlOutcome; end: ProviderEndOutcome; reason?: string };

/**
 * Ask the provider to end, and settle what happened: end; on a refusal, the
 * end-of-call event within the window; a second end; the terminator; then
 * the event again. Every failed post logs the provider's status and body,
 * because the body names the call the provider thinks we mean.
 */
async function askProviderToEnd(params: {
  deps: TelephonyExitDeps;
  session: VoiceSessionRecord;
  lineId: string;
  control: PhoneLineControlRecipe;
  waitMs: number;
}): Promise<ProviderEndSettlement> {
  const { deps, session, waitMs } = params;
  const callId = session.callId;
  const recipe: PhoneLineControlRecipe = {
    ...params.control,
    headers: await resolveVaultRefsInHeaders(params.lineId, params.control.headers),
  };
  const pending: PendingProviderEnd = {};
  pendingProviderEnds.set(callId, pending);
  let provider: PhoneLineControlOutcome = { ok: false, error: "The provider was not asked." };
  const post = async (action: PhoneLineControlAction, message?: string): Promise<PhoneLineControlOutcome> => {
    // The freshest control URL the registry holds, not the one captured when
    // the hang-up was scheduled: every turn refreshes it from the request.
    const live = deps.getVoiceSession({ callId }) ?? session;
    const controlUrl = typeof live.metadata?.controlUrl === "string" ? live.metadata.controlUrl : undefined;
    provider = await deps.runPhoneLineControl({
      recipe,
      action,
      vars: { callId, ...(controlUrl ? { controlUrl } : {}), ...(message ? { message } : {}) },
    });
    if (!provider.ok) {
      log.warn(`telephone call ${callId}: provider ${action} failed (${describeFailure(provider)})`);
    }
    return provider;
  };
  /**
   * Has the end been observed by someone else meanwhile: the provider's
   * event handed over by the webhook consumer, or the call gone from the
   * registry (another trigger ended it)? Then this exit concludes and stops.
   */
  const concluded = (step: string): ProviderEndSettlement | undefined => {
    if (pending.signal) {
      const signal = pending.signal;
      log.info(
        `telephone call ${callId}: provider ended it first (${signal.kind ?? "end-of-call"}` +
          `${signal.reason ? `, ${signal.reason}` : ""}), seen ${step}`,
      );
      return { provider, end: "confirmed", ...(signal.reason ? { reason: signal.reason } : {}) };
    }
    if (!deps.getVoiceSession({ callId })) {
      log.info(`telephone call ${callId}: the call was ended elsewhere ${step}; nothing more is asked of the provider`);
      return { provider, end: "confirmed" };
    }
    return undefined;
  };

  try {
    if ((await post("end")).ok) {
      return { provider, end: "accepted" };
    }
    await waitForProviderEnd(pending, waitMs);
    let done = concluded("within the window after the refused end");
    if (done) {
      return done;
    }
    if ((await post("end")).ok) {
      return { provider, end: "accepted-on-retry" };
    }
    done = concluded("while the end was retried");
    if (done) {
      return done;
    }
    if (recipe.actions["say-and-end"] === undefined) {
      log.warn(`telephone call ${callId}: the recipe has no say-and-end action, so the terminator cannot be posted`);
      return { provider, end: "refused" };
    }
    const terminator = await post("say-and-end", TERMINATOR_MESSAGE);
    await waitForProviderEnd(pending, waitMs);
    done = concluded("after the terminator");
    if (done) {
      return done;
    }
    if (terminator.ok) {
      log.warn(
        `telephone call ${callId}: the terminator was accepted and no end-of-call event arrived within ${waitMs} ms; taking the acceptance`,
      );
      return { provider, end: "terminator" };
    }
    return { provider, end: "refused" };
  } finally {
    if (pendingProviderEnds.get(callId) === pending) {
      pendingProviderEnds.delete(callId);
    }
  }
}

/**
 * End a telephone call. `askProvider` runs the end protocol above (the agent
 * hung up, or the operator did); a webhook-triggered exit does not, because
 * the provider has already ended the call. The session stays registered
 * while the provider is asked, so a caller who keeps talking gets a turn and
 * the end-of-call event finds its waiter.
 */
export async function endTelephonyCall(params: {
  session: VoiceSessionRecord;
  reason: TelephonyEndReason;
  askProvider?: boolean;
  deps?: Partial<TelephonyExitDeps>;
  /** The end-of-call confirmation window; tests shorten it. */
  providerEndWaitMs?: number;
  /** The provider's own end reason from its event, when the webhook triggered this exit. */
  providerReason?: string;
}): Promise<TelephonyExitResult> {
  const deps: TelephonyExitDeps = { ...DEFAULT_DEPS, ...params.deps };
  const { session, reason } = params;
  const meta = readTelephonyCallMetadata(session);
  let settled: ProviderEndSettlement | undefined;
  if (params.askProvider && meta) {
    const line = deps.getPhoneLine(meta.lineId);
    if (line?.control) {
      settled = await askProviderToEnd({
        deps,
        session,
        lineId: line.lineId,
        control: line.control,
        waitMs: params.providerEndWaitMs ?? PROVIDER_END_CONFIRMATION_MS,
      });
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
  const detail: Omit<TelephonyExitResult, "ended"> = settled
    ? {
        provider: settled.provider,
        providerEnd: settled.end,
        ...(settled.reason ? { providerReason: settled.reason } : {}),
      }
    : {};
  // The chat's ended card must not report a clean end the provider refused:
  // the phone stayed up on mai after "operator-hung-up" was recorded. A call
  // the provider ended itself, confirmed by its event, is the agent's own
  // hang-up. The row gets the same outcome as the entry.
  const outcome =
    settled?.end === "refused"
      ? TELEPHONY_OUTCOME_PROVIDER_REFUSED
      : reason === "webhook"
        ? outcomeForProviderReason(params.providerReason)
        : TELEPHONY_OUTCOME_BY_REASON[reason];
  const providerReason = params.providerReason ?? settled?.reason;
  if (!ended) {
    // Already gone (a race between two triggers). Make sure the row agrees.
    closeCallRow(deps, session, outcome, providerReason);
    return { ended: false, ...detail };
  }
  closeCallRow(deps, session, outcome, providerReason);
  deps.recordVoiceCallEnded(ended, { outcome, ...(providerReason ? { providerReason } : {}) });
  log.info(
    `telephone call ${session.callId} ended (${reason}${settled ? `, provider ${settled.end}` : ""}) on ${session.sessionKey}`,
  );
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
 * speech; a caller who keeps talking meanwhile simply gets another turn. A
 * provider that ends the call on the goodbye itself answers the end with a
 * refusal, which the exit settles through the end-of-call event.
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
