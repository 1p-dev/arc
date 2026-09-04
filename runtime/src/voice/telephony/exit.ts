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
/** How long the exit waits for the provider's end-of-call event before its next step. */
export const PROVIDER_END_CONFIRMATION_MS = 5_000;
/** What the terminator speaks; the provider ends the call after it. */
export const TERMINATOR_MESSAGE = "Goodbye.";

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

/** Close the durable row for a session, whichever locator it was recorded under. */
function closeCallRow(deps: TelephonyExitDeps, session: VoiceSessionRecord, reason: TelephonyEndReason): boolean {
  return (
    deps.endCallRecord({ providerCallId: session.callId }, reason) ||
    deps.endCallRecord({ callToken: session.callId }, reason)
  );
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

const pendingProviderEnds = new Map<string, (signal: ProviderEndSignal) => void>();

/**
 * The webhook consumer's side of the wait. When an exit is waiting for this
 * call's end-of-call event, the event is handed to it and the answer is
 * true: the waiter ends the call with its own reason, and the consumer ends
 * nothing itself. False when nobody is waiting.
 */
export function notifyProviderEndedCall(callId: string, signal: ProviderEndSignal = {}): boolean {
  const waiter = pendingProviderEnds.get(callId);
  if (!waiter) {
    return false;
  }
  pendingProviderEnds.delete(callId);
  waiter(signal);
  return true;
}

function waitForProviderEnd(callId: string, ms: number): Promise<ProviderEndSignal | undefined> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (signal: ProviderEndSignal) => {
      if (timer) {
        clearTimeout(timer);
      }
      resolve(signal);
    };
    timer = setTimeout(() => {
      if (pendingProviderEnds.get(callId) === settle) {
        pendingProviderEnds.delete(callId);
      }
      resolve(undefined);
    }, ms);
    timer.unref?.();
    pendingProviderEnds.set(callId, settle);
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
  const post = async (action: PhoneLineControlAction, message?: string): Promise<PhoneLineControlOutcome> => {
    // The freshest control URL the registry holds, not the one captured when
    // the hang-up was scheduled: every turn refreshes it from the request.
    const live = deps.getVoiceSession({ callId }) ?? session;
    const controlUrl = typeof live.metadata?.controlUrl === "string" ? live.metadata.controlUrl : undefined;
    const outcome = await deps.runPhoneLineControl({
      recipe,
      action,
      vars: { callId, ...(controlUrl ? { controlUrl } : {}), ...(message ? { message } : {}) },
    });
    if (!outcome.ok) {
      log.warn(`telephone call ${callId}: provider ${action} failed (${describeFailure(outcome)})`);
    }
    return outcome;
  };
  const confirmed = (signal: ProviderEndSignal, after: string): ProviderEndSettlement => {
    log.info(
      `telephone call ${callId}: provider ended it first (${signal.kind ?? "end-of-call"}` +
        `${signal.reason ? `, ${signal.reason}` : ""}) within ${waitMs} ms of ${after}`,
    );
    return { provider, end: "confirmed", ...(signal.reason ? { reason: signal.reason } : {}) };
  };

  let provider = await post("end");
  if (provider.ok) {
    return { provider, end: "accepted" };
  }
  let signal = await waitForProviderEnd(callId, waitMs);
  if (signal) {
    return confirmed(signal, "the refused end");
  }
  provider = await post("end");
  if (provider.ok) {
    return { provider, end: "accepted-on-retry" };
  }
  if (recipe.actions["say-and-end"] === undefined) {
    log.warn(`telephone call ${callId}: the recipe has no say-and-end action, so the terminator cannot be posted`);
    return { provider, end: "refused" };
  }
  provider = await post("say-and-end", TERMINATOR_MESSAGE);
  signal = await waitForProviderEnd(callId, waitMs);
  if (signal) {
    return confirmed(signal, "the terminator");
  }
  if (provider.ok) {
    log.warn(
      `telephone call ${callId}: the terminator was accepted and no end-of-call event arrived within ${waitMs} ms; taking the acceptance`,
    );
    return { provider, end: "terminator" };
  }
  return { provider, end: "refused" };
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
  if (!ended) {
    // Already gone (a race between two triggers). Make sure the row agrees.
    closeCallRow(deps, session, reason);
    return { ended: false, ...detail };
  }
  closeCallRow(deps, session, reason);
  // The chat's ended card must not report a clean end the provider refused:
  // the phone stayed up on mai after "operator-hung-up" was recorded. A call
  // the provider ended itself, confirmed by its event, is the agent's own
  // hang-up.
  const outcome = settled?.end === "refused" ? TELEPHONY_OUTCOME_PROVIDER_REFUSED : TELEPHONY_OUTCOME_BY_REASON[reason];
  deps.recordVoiceCallEnded(ended, { outcome });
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
