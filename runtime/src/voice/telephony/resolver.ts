/**
 * The telephony resolver: one provider request on /v1/chat/completions, one
 * plan for the turn. It wakes only when the request's key is a line key
 * (gateway/openai-http.ts), and it decides the chat the way the plan says
 * (private-repo/1p/plans/voice/sections/03-telephony-bridge.md, "Mechanism"):
 *
 *   first turn   no voice session for the call id. A prepare token names the
 *                chat the agent placed the call from; an operator number
 *                joins the agent's main chat; anyone else gets a per-call
 *                chat. startVoiceSession with transport telephony, the
 *                started entry appended, the call recorded.
 *   every turn   touch the session, stamp the call, re-arm the idle lease,
 *                run ONLY the newest caller utterance, as an ordinary user
 *                turn carrying the untrusted-sender envelope (caller-turn.ts).
 *                The provider sends the whole history each time; the bridge
 *                never re-appends it.
 *   greeting     no user message is not a 400: the call has just connected
 *                and the agent speaks first.
 *   barge-in     the provider's copy of our last reply is shorter than what
 *                we said: the existing voice interruption entry is written
 *                before the caller's words.
 *
 * Routing identifiers are only the provider's call id and our token, both
 * resolved through the voice session registry; a session key never enters
 * provider metadata (operator rule, 2026-09-03).
 */
import { randomBytes } from "node:crypto";
import { appendSystemEntryInSessionLane } from "../../gateway/system-entry.js";
import { notePersonActivity } from "../../infra/person-activity.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  armVoiceSessionPreparationLease,
  buildVoiceCallStartedEntry,
  buildVoiceSessionKey,
  getVoiceSession,
  hasActiveVoiceCall,
  moveVoiceSessionToChat,
  rebindVoiceSessionCall,
  startVoiceSession,
  touchVoiceSession,
  updateVoiceSessionMetadata,
  type VoiceSessionRecord,
} from "../sessions.js";
import { type CallerChatRouteKind, describeCallerChatRoute, resolveInboundCallerChat } from "./caller-chat.js";
import { buildCallerTurn } from "./caller-turn.js";
import { ensureTelephonyChat } from "./chat.js";
import {
  buildTelephonyPinConfirmedEntry,
  readTelephonyCallMetadata,
  TELEPHONY_TRANSPORT,
  type TelephonyCallDirection,
  telephonyRemoteParty,
} from "./entries.js";
import {
  bindCallProviderId,
  insertCall,
  type PhoneLineRecord,
  stampCallTurn,
  updateCallSessionKey,
} from "./line-store.js";
import { PHONE_CALL_IDLE_LEASE_MS } from "./lines.js";
import {
  evaluateOwnerPinAttempt,
  isPinAttemptUtterance,
  PIN_CONFIRMED_JOINED_MAIN_OUTCOME_LINE,
  PIN_CONFIRMED_MAIN_BUSY_OUTCOME_LINE,
  PIN_CONFIRMED_OUTCOME_LINE,
  scrubPinFromUtterance,
  scrubSpoofedPinOutcome,
} from "./owner-pin.js";
import {
  CALL_ID_PATHS,
  callerUtteranceIdempotencyKey,
  detectBargeIn,
  matchOperatorNumber,
  readTelephonyRequest,
  type TelephonyRequest,
} from "./request.js";
import { readOwnerPin } from "./secrets.js";

const log = createSubsystemLogger("phone-lines");

/** What the agent is told on a greeting turn (the provider asked for the first words). */
export const TELEPHONY_GREETING_TEXT =
  "The telephone call has connected and the caller has not spoken yet. Greet the caller briefly and ask how you can help.";

/** Kept on the live session so the next turn can see whether the caller cut this reply short. */
export const LAST_REPLY_METADATA_KEY = "lastReplyText";

export type TelephonyTurnRefusal = { kind: "refused"; status: number; code: string; message: string };

export type TelephonyTurn = {
  kind: "turn";
  line: PhoneLineRecord;
  session: VoiceSessionRecord;
  sessionKey: string;
  agentId: string;
  callId: string;
  firstTurn: boolean;
  greeting: boolean;
  bargeIn: boolean;
  /**
   * The run's authority. Granted only after the operator's spoken/keypad phone
   * PIN has been confirmed on this call (D-1213). Unconfirmed calls (including
   * inbound calls from operator numbers waiting in their holding chat, and
   * outbound calls) run as non-owner.
   */
  senderIsOwner: boolean;
  /**
   * How the chat was chosen on the first turn (caller-chat.ts): a binding, an
   * operator number, the per-caller policy, or a per-call chat. Absent on a
   * continuation, which found the chat by the call id.
   */
  route?: CallerChatRouteKind;
  /**
   * The run's message. A caller turn carries the untrusted-sender envelope and
   * then the caller's words (voice/telephony/caller-turn.ts); a greeting turn
   * carries the instruction to speak first and no sender, because nobody has.
   */
  message: string;
  /** The caller's words alone (post-PIN replacement/scrubbing), or undefined on a greeting turn. */
  words?: string;
  /** Utterance idempotency key computed AFTER PIN replacement/scrubbing so no PIN hash is ever kept. */
  idempotencyKey?: string;
  /** What `chat-sanitize` stamps on the stored user message; the UI's caller identity. */
  senderLabel?: string;
};

export type TelephonyTurnPlan = TelephonyTurnRefusal | TelephonyTurn;

export type TelephonyResolverDeps = {
  now: () => number;
  getVoiceSession: typeof getVoiceSession;
  startVoiceSession: typeof startVoiceSession;
  touchVoiceSession: typeof touchVoiceSession;
  rebindVoiceSessionCall: typeof rebindVoiceSessionCall;
  updateVoiceSessionMetadata: typeof updateVoiceSessionMetadata;
  moveVoiceSessionToChat: typeof moveVoiceSessionToChat;
  hasActiveVoiceCall: typeof hasActiveVoiceCall;
  armVoiceSessionPreparationLease: typeof armVoiceSessionPreparationLease;
  appendSystemEntryInSessionLane: typeof appendSystemEntryInSessionLane;
  /** Bring the call's chat into being before anything is written to it (chat.ts). */
  ensureChat: typeof ensureTelephonyChat;
  insertCall: typeof insertCall;
  bindCallProviderId: typeof bindCallProviderId;
  stampCallTurn: typeof stampCallTurn;
  updateCallSessionKey: typeof updateCallSessionKey;
  readOwnerPin: typeof readOwnerPin;
  evaluateOwnerPinAttempt: typeof evaluateOwnerPinAttempt;
  /** The agent's main chat key segment; the config default when absent. */
  mainKey?: string;
};

const DEFAULT_DEPS: TelephonyResolverDeps = {
  now: () => Date.now(),
  getVoiceSession,
  startVoiceSession,
  touchVoiceSession,
  rebindVoiceSessionCall,
  updateVoiceSessionMetadata,
  moveVoiceSessionToChat,
  hasActiveVoiceCall,
  armVoiceSessionPreparationLease,
  appendSystemEntryInSessionLane,
  ensureChat: ensureTelephonyChat,
  insertCall,
  bindCallProviderId,
  stampCallTurn,
  updateCallSessionKey,
  readOwnerPin,
  evaluateOwnerPinAttempt,
};

function refuse(status: number, code: string, message: string): TelephonyTurnRefusal {
  return { kind: "refused", status, code, message };
}

/** Which number is whose, from the provider's two fields and the direction. */
function callNumbers(request: TelephonyRequest, direction: TelephonyCallDirection): { from?: string; to?: string } {
  // The provider names the far party (customer) and the line (phoneNumber);
  // "from" and "to" follow the direction.
  const customer = request.callerNumber;
  const lineNumber = request.lineNumber;
  return direction === "inbound"
    ? { ...(customer ? { from: customer } : {}), ...(lineNumber ? { to: lineNumber } : {}) }
    : { ...(lineNumber ? { from: lineNumber } : {}), ...(customer ? { to: customer } : {}) };
}

async function appendStartedEntry(deps: TelephonyResolverDeps, session: VoiceSessionRecord): Promise<void> {
  const entry = buildVoiceCallStartedEntry(session);
  try {
    const result = await deps.appendSystemEntryInSessionLane({ sessionKey: session.sessionKey, ...entry });
    if (!result.ok) {
      log.warn(`telephone call ${session.callId}: started entry not written (${result.error ?? "unknown"})`);
    }
  } catch (error) {
    log.warn(
      `telephone call ${session.callId}: started entry failed (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/**
 * Mark the holding chat as exited when a verified call moves to the main chat.
 * Written directly via `appendSystemEntryInSessionLane` rather than
 * `recordVoiceCallEnded` so the call-ended listeners do not close the durable
 * call row in `phone-lines.db` (the call is still live, now in main).
 */
async function appendHoldingChatTransferredEntry(
  deps: TelephonyResolverDeps,
  session: VoiceSessionRecord,
): Promise<void> {
  try {
    const result = await deps.appendSystemEntryInSessionLane({
      sessionKey: session.sessionKey,
      type: "mode-change",
      severity: "info",
      text: "Telephone call confirmed with phone PIN and joined the main chat.",
      rollupKey: "voice:call-state",
      modelContextLimit: 1,
      data: {
        source: "conversation-mode",
        surface: "voice",
        instanceId: session.instanceId,
        mode: "live-voice",
        enabled: false,
        event: "call-ended",
        callId: session.callId,
        transport: TELEPHONY_TRANSPORT,
        outcome: "joined-main",
      },
      idempotencyKey: `voice-end-holding:${session.instanceId}`,
    });
    if (!result.ok) {
      log.warn(`telephone call ${session.callId}: holding-chat exit entry not written (${result.error ?? "unknown"})`);
    }
  } catch (error) {
    log.warn(
      `telephone call ${session.callId}: holding-chat exit entry failed (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

async function appendPinConfirmedEntry(
  deps: TelephonyResolverDeps,
  session: VoiceSessionRecord,
  lineId: string,
  joinedFromHolding: boolean,
): Promise<void> {
  const entry = buildTelephonyPinConfirmedEntry({
    callId: session.callId,
    instanceId: session.instanceId,
    lineId,
    joinedFromHolding,
  });
  try {
    const result = await deps.appendSystemEntryInSessionLane({ sessionKey: session.sessionKey, ...entry });
    if (!result.ok) {
      log.warn(`telephone call ${session.callId}: PIN confirmed entry not written (${result.error ?? "unknown"})`);
    }
  } catch (error) {
    log.warn(
      `telephone call ${session.callId}: PIN confirmed entry failed (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/**
 * The same entry the browser path records for an interruption
 * (`voice.event.record` in gateway/server-methods/voice.ts): type
 * system-notice, data { source: "voice", event: "interrupted" }. The model
 * adapter keys its duplicate suppression on exactly that data.
 */
async function appendInterruptionEntry(
  deps: TelephonyResolverDeps,
  session: VoiceSessionRecord,
  spoken: string,
): Promise<void> {
  const heard = spoken.length > 200 ? `${spoken.slice(0, 200)}…` : spoken;
  try {
    await deps.appendSystemEntryInSessionLane({
      sessionKey: session.sessionKey,
      type: "system-notice",
      severity: "info",
      text: `Caller interrupted the assistant while it was saying: "${heard}"`,
      rollupKey: "voice:interrupted",
      data: {
        source: "voice",
        event: "interrupted",
        callId: session.callId,
        instanceId: session.instanceId,
        transport: TELEPHONY_TRANSPORT,
      },
      idempotencyKey: `voice-interrupt:${session.instanceId}:${deps.now()}`,
    });
  } catch (error) {
    log.warn(
      `telephone call ${session.callId}: interruption entry failed (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

export async function resolveTelephonyTurn(params: {
  line: PhoneLineRecord;
  body: unknown;
  deps?: Partial<TelephonyResolverDeps>;
}): Promise<TelephonyTurnPlan> {
  const deps: TelephonyResolverDeps = { ...DEFAULT_DEPS, ...params.deps };
  const { line } = params;
  const request = readTelephonyRequest(params.body);
  const callId = request.callId;
  if (!callId) {
    return refuse(
      400,
      "telephony_call_id_missing",
      `The request carries no call id; looked at ${CALL_ID_PATHS.join(", ")}. The bridge needs the provider's stable call id on every turn.`,
    );
  }

  let session: VoiceSessionRecord | undefined;
  let firstTurn = false;
  let route: CallerChatRouteKind | undefined;

  const existing = deps.getVoiceSession({ callId });
  if (existing) {
    const meta = readTelephonyCallMetadata(existing);
    if (!meta || meta.lineId !== line.lineId) {
      return refuse(
        409,
        "telephony_call_on_other_line",
        `Call ${callId} is registered on another line or transport; this key cannot continue it.`,
      );
    }
    session = deps.touchVoiceSession(existing.sessionKey) ?? existing;
    if (request.controlUrl && existing.metadata?.controlUrl !== request.controlUrl) {
      session = deps.updateVoiceSessionMetadata(session.sessionKey, { controlUrl: request.controlUrl }) ?? session;
    }
    deps.stampCallTurn(callId, deps.now());
  } else {
    firstTurn = true;
    const prepared = request.callToken ? deps.getVoiceSession({ callId: request.callToken }) : undefined;
    if (prepared) {
      const preparedMeta = readTelephonyCallMetadata(prepared);
      if (!preparedMeta || preparedMeta.lineId !== line.lineId) {
        return refuse(
          409,
          "telephony_token_on_other_line",
          "The call token belongs to a call prepared on another line; this key cannot connect it.",
        );
      }
      const numbers = callNumbers(request, "outbound");
      // Scope outbound PIN eligibility to operator numbers once the dialed callee
      // is known, so third-party callees (e.g. a restaurant) cannot spend the
      // install's hourly PIN lockout budget (P3-6).
      const outboundEligible =
        preparedMeta.ownerNumber === true && matchOperatorNumber(numbers.to, line.operatorNumbers) !== undefined;
      session = deps.rebindVoiceSessionCall({
        sessionKey: prepared.sessionKey,
        callId,
        metadata: {
          direction: "outbound",
          ...numbers,
          ownerNumber: outboundEligible ? true : undefined,
          ...(request.controlUrl ? { controlUrl: request.controlUrl } : {}),
          ...(request.providerSpokeFirst ? { providerGreeted: true } : {}),
        },
      });
      if (!session) {
        return refuse(
          409,
          "telephony_prepared_call_gone",
          "The prepared call lapsed before the provider connected it.",
        );
      }
      try {
        deps.bindCallProviderId({ callToken: request.callToken!, providerCallId: callId, ...numbers, now: deps.now() });
      } catch (error) {
        log.warn(
          `telephone call ${callId}: call row not bound (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    } else {
      const direction: TelephonyCallDirection = request.direction ?? "inbound";
      const numbers = callNumbers(request, direction);
      // Where the words go: a binding, an operator number, the line's policy,
      // a per-call chat (caller-chat.ts). An unprepared outbound call has no
      // caller to route by and gets a chat of its own.
      const chat =
        direction === "inbound"
          ? resolveInboundCallerChat({ line, callerNumber: numbers.from, callId, mainKey: deps.mainKey })
          : undefined;
      const targetSessionKey = chat?.sessionKey ?? buildVoiceSessionKey(line.agentId, callId);
      route = chat?.kind ?? "per-call";
      // Authority requires a spoken/keypad PIN (D-1213). Matching an operator
      // number marks the call PIN-eligible (`ownerNumber: true`) and holds an
      // inbound call in a separate per-call holding chat with no view of the
      // main chat until the PIN is confirmed.
      const matchedOperator =
        direction === "inbound" ? matchOperatorNumber(numbers.from, line.operatorNumbers) : undefined;
      const operator = matchedOperator !== undefined;
      const holdingSessionKey = buildVoiceSessionKey(line.agentId, callId);
      const useHoldingChat = operator && targetSessionKey !== holdingSessionKey;
      const sessionKey = useHoldingChat ? holdingSessionKey : targetSessionKey;
      // One line a live call proves both decisions with (mai, 12:09 on
      // 2026-09-04: nothing in the journal said whether the operator's number
      // had matched).
      log.info(
        `telephone call ${callId}: caller ${numbers.from ?? "withheld"}, ` +
          `${chat ? describeCallerChatRoute(chat) : `unprepared outbound call, per-call chat ${sessionKey}`}; ` +
          (operator
            ? `matched operator number ${matchedOperator}, awaiting phone PIN` +
              (useHoldingChat ? ` in holding chat ${sessionKey} (target ${targetSessionKey})` : "")
            : `matched none of ${line.operatorNumbers.length} operator number(s), non-owner`),
      );
      if (deps.hasActiveVoiceCall(sessionKey)) {
        const live = deps.getVoiceSession({ sessionKey });
        return refuse(
          409,
          "telephony_chat_busy",
          `A call is already live on this chat (transport ${live?.transport ?? "unknown"}); one call per chat, so this one is refused rather than merged.`,
        );
      }
      // A stranger's or holding chat is new here; an existing chat is not. Either
      // way the chat must exist before the started marker is written to it and
      // before a turn is queued for it (voice/telephony/chat.ts).
      try {
        await deps.ensureChat({
          sessionKey,
          agentId: line.agentId,
          ...(line.projectId ? { projectId: line.projectId } : {}),
        });
      } catch (error) {
        log.warn(
          `telephone call ${callId}: chat ${sessionKey} could not be created (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      session = deps.startVoiceSession({
        agentId: line.agentId,
        sessionKey,
        callId,
        transport: TELEPHONY_TRANSPORT,
        // A phone line is outside, the operator's own number included (T-inside-rule, item 26).
        startedByOrigin: "phone",
        metadata: {
          lineId: line.lineId,
          direction,
          ...numbers,
          provider: line.provider,
          // Caller ID alone never grants ownerAuthority (D-1213); mark PIN-eligible and holding target only.
          ...(operator ? { ownerNumber: true } : {}),
          ...(useHoldingChat ? { holdingTargetSessionKey: targetSessionKey } : {}),
          ...(request.controlUrl ? { controlUrl: request.controlUrl } : {}),
          // The started marker's instruction block tells the model not to greet
          // again when the provider already did (Vapi's firstMessage precedes
          // the caller's first words in the first request).
          ...(request.providerSpokeFirst ? { providerGreeted: true } : {}),
        },
      });
      try {
        const now = deps.now();
        deps.insertCall({
          id: `call_${randomBytes(8).toString("hex")}`,
          providerCallId: callId,
          lineId: line.lineId,
          sessionKey,
          transport: TELEPHONY_TRANSPORT,
          direction,
          ...numbers,
          startedAt: now,
          lastTurnAt: now,
        });
      } catch (error) {
        log.warn(
          `telephone call ${callId}: call row not written (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
    await appendStartedEntry(deps, session);
  }

  // The idle lease is armed on every turn; the same helper closes the call
  // when three minutes pass without one (build step 5 wires the exit).
  deps.armVoiceSessionPreparationLease(session, PHONE_CALL_IDLE_LEASE_MS);

  let bargeIn = false;
  if (!firstTurn) {
    const ours = session.metadata?.[LAST_REPLY_METADATA_KEY];
    if (typeof ours === "string" && detectBargeIn(ours, request.providerLastAssistantText)) {
      bargeIn = true;
      await appendInterruptionEntry(deps, session, request.providerLastAssistantText ?? "");
    }
  }

  let meta = readTelephonyCallMetadata(session);
  const utterance = request.utterance;
  if (utterance) {
    // A caller speaking on the line, the operator or anyone else: a person using the install.
    notePersonActivity();
    // Intercept armed PIN attempts and scrub any PIN digit/word runs from EVERY
    // caller utterance before `buildCallerTurn` and before idempotency hashing,
    // so the raw PIN never reaches the model, transcript, logs, or hashes.
    const expectedPin = await deps.readOwnerPin();
    let effectiveWords: string;
    if (
      meta?.ownerNumber === true &&
      meta.ownerAuthority !== true &&
      isPinAttemptUtterance(utterance, meta.pinArmed === true)
    ) {
      // Provider retries resend the exact same `userMessageCount`. Reuse the
      // already-recorded fixed outcome line without re-evaluating or double-counting
      // the attempt (never stores or hashes PIN digits, P3-6).
      if (
        meta.lastPinCheckUserMessageCount !== undefined &&
        meta.lastPinCheckUserMessageCount === request.userMessageCount &&
        meta.lastPinCheckOutcomeText
      ) {
        effectiveWords = meta.lastPinCheckOutcomeText;
      } else {
        if (meta.pinArmed) {
          session = deps.updateVoiceSessionMetadata(session.sessionKey, { pinArmed: false }) ?? session;
        }
        const pinCheck = await deps.evaluateOwnerPinAttempt({
          utterance,
          lineId: line.lineId,
          callId,
          callerNumber: telephonyRemoteParty(meta),
          expectedPin,
        });
        if (pinCheck.status === "confirmed") {
          const targetKey = meta.holdingTargetSessionKey;
          if (targetKey && targetKey !== session.sessionKey) {
            if (!deps.hasActiveVoiceCall(targetKey)) {
              const holdingSession = session;
              try {
                await deps.ensureChat({
                  sessionKey: targetKey,
                  agentId: line.agentId,
                  ...(line.projectId ? { projectId: line.projectId } : {}),
                });
              } catch (error) {
                log.warn(
                  `telephone call ${callId}: target chat ${targetKey} could not be ensured (${error instanceof Error ? error.message : String(error)})`,
                );
              }
              const moved = deps.moveVoiceSessionToChat({
                sessionKey: holdingSession.sessionKey,
                callId,
                targetSessionKey: targetKey,
                metadataPatch: {
                  ownerAuthority: true,
                  pinArmed: false,
                  holdingTargetSessionKey: undefined,
                  holdingFromSessionKey: holdingSession.sessionKey,
                  lastPinCheckUserMessageCount: request.userMessageCount,
                  lastPinCheckOutcomeText: PIN_CONFIRMED_JOINED_MAIN_OUTCOME_LINE,
                },
              });
              if (moved) {
                await appendHoldingChatTransferredEntry(deps, holdingSession);
                session = moved;
                meta = readTelephonyCallMetadata(session);
                deps.armVoiceSessionPreparationLease(session, PHONE_CALL_IDLE_LEASE_MS);
                deps.updateCallSessionKey(callId, session.sessionKey);
                await appendStartedEntry(deps, session);
                await appendPinConfirmedEntry(deps, session, line.lineId, true);
                effectiveWords = PIN_CONFIRMED_JOINED_MAIN_OUTCOME_LINE;
              } else {
                session =
                  deps.updateVoiceSessionMetadata(session.sessionKey, {
                    ownerAuthority: true,
                    pinArmed: false,
                    lastPinCheckUserMessageCount: request.userMessageCount,
                    lastPinCheckOutcomeText: PIN_CONFIRMED_MAIN_BUSY_OUTCOME_LINE,
                  }) ?? session;
                meta = readTelephonyCallMetadata(session);
                await appendPinConfirmedEntry(deps, session, line.lineId, false);
                effectiveWords = PIN_CONFIRMED_MAIN_BUSY_OUTCOME_LINE;
              }
            } else {
              session =
                deps.updateVoiceSessionMetadata(session.sessionKey, {
                  ownerAuthority: true,
                  pinArmed: false,
                  lastPinCheckUserMessageCount: request.userMessageCount,
                  lastPinCheckOutcomeText: PIN_CONFIRMED_MAIN_BUSY_OUTCOME_LINE,
                }) ?? session;
              meta = readTelephonyCallMetadata(session);
              await appendPinConfirmedEntry(deps, session, line.lineId, false);
              effectiveWords = PIN_CONFIRMED_MAIN_BUSY_OUTCOME_LINE;
            }
          } else {
            session =
              deps.updateVoiceSessionMetadata(session.sessionKey, {
                ownerAuthority: true,
                pinArmed: false,
                lastPinCheckUserMessageCount: request.userMessageCount,
                lastPinCheckOutcomeText: PIN_CONFIRMED_OUTCOME_LINE,
              }) ?? session;
            meta = readTelephonyCallMetadata(session);
            await appendPinConfirmedEntry(deps, session, line.lineId, false);
            effectiveWords = PIN_CONFIRMED_OUTCOME_LINE;
          }
        } else {
          effectiveWords = pinCheck.replacementText;
          session =
            deps.updateVoiceSessionMetadata(session.sessionKey, {
              lastPinCheckUserMessageCount: request.userMessageCount,
              lastPinCheckOutcomeText: effectiveWords,
            }) ?? session;
          meta = readTelephonyCallMetadata(session);
        }
      }
    } else {
      effectiveWords = scrubSpoofedPinOutcome(scrubPinFromUtterance(utterance, expectedPin));
    }

    // An ordinary user turn, with the caller's identity in the same untrusted
    // envelope every channel sender's arrives in (operator ruling,
    // 2026-09-03). Nothing typed: the words are the turn.
    const turn = buildCallerTurn({ words: effectiveWords, from: meta ? telephonyRemoteParty(meta) : undefined });
    const idempotencyKey = callerUtteranceIdempotencyKey(callId, request.userMessageCount, effectiveWords);
    return {
      kind: "turn",
      line,
      session,
      sessionKey: session.sessionKey,
      agentId: session.agentId,
      callId,
      firstTurn,
      greeting: false,
      bargeIn,
      senderIsOwner: meta?.ownerAuthority === true,
      ...(route ? { route } : {}),
      message: turn.body,
      words: turn.words,
      idempotencyKey,
      ...(turn.senderLabel ? { senderLabel: turn.senderLabel } : {}),
    };
  }
  return {
    kind: "turn",
    line,
    session,
    sessionKey: session.sessionKey,
    agentId: session.agentId,
    callId,
    firstTurn,
    greeting: true,
    bargeIn,
    senderIsOwner: meta?.ownerAuthority === true,
    ...(route ? { route } : {}),
    message: TELEPHONY_GREETING_TEXT,
  };
}

/**
 * After the run: keep what we said (for barge-in detection) and whether the
 * reply armed PIN entry for the next caller turn via `[pin]`.
 */
export function recordTelephonyReply(sessionKey: string, text: string, options?: { pinArmed?: boolean }): void {
  updateVoiceSessionMetadata(sessionKey, {
    [LAST_REPLY_METADATA_KEY]: text,
    ...(options?.pinArmed !== undefined ? { pinArmed: options.pinArmed } : {}),
  });
}
