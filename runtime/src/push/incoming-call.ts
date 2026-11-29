import { randomUUID } from "node:crypto";
import type { PushRegistration } from "../infra/push-registrations.js";
import type { PushVoipToken } from "../infra/push-voip-tokens.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { type ApnsPushMessage, type FcmPushMessage, previewLine, type PushInstanceFacts } from "./notification.js";
import type { PushProviders, PushSendOutcome, PushSendTarget } from "./providers.js";

/**
 * Ringing the person: an agent (the `call_user` tool), an operator
 * (`push.ringUser`) or the instance's notification system rings the person's
 * phones like a phone call, even locked. Answering starts the phone's
 * existing voice call on that chat (`voice.session.start`), so nothing here
 * knows about audio.
 *
 * `ringUser` is the one way in, and it is meant to be called as a `call`
 * channel by whatever decides that the person must be reached now:
 *
 * 1. The reason is written into the chat first, as a system notice the agent
 *    and the person both see, so the call that follows has its context. An
 *    agent ringing from its own turn already has it there (its tool call), and
 *    says so with `reasonInChat`.
 * 2. Every iPhone with a PushKit VoIP token (`infra/push-voip-tokens.ts`) gets
 *    an APNs `voip` push on `<app id>.voip` at priority 10 that expires in
 *    thirty seconds (a ring nobody can answer any more is worse than none),
 *    and every Android phone a high-priority FCM data message with `kind`
 *    `call` and the same short life. The phones ring for thirty seconds.
 * 3. PRIVACY AS FOR EVERY PUSH (`notification.ts`): the payload names the
 *    instance, the chat, the call and the agent, and carries the reason only
 *    when the phone asked for previews and the instance allows them.
 *
 * The phone answers a decline or a ring that ran out with `push.declineCall`,
 * which writes that into the chat (`declined`), so the agent knows the person
 * did not take it.
 */

/** How long a ring lasts on the phones, and how long Apple and Google keep it for a phone that is off. */
export const CALL_RING_SECONDS = 30;
/** How long a ring is remembered, so a decline for it can be written into its chat. */
const CALL_REMEMBER_MS = 10 * 60_000;
const CALL_REMEMBER_MAX = 200;

/** Who may be rung: an agent from its own turn is held to the limits below; the others are not. */
export type RingSource = "agent" | "operator" | "notification";

export type RingUserRequest = {
  /**
   * The person to ring: only their phones, and the phones whose person the
   * instance could not tell. Left out: every phone registered here, which on
   * an instance with one person is that person's.
   */
  userId?: string | null;
  /** The chat the call joins: its session key. */
  chatId: string;
  /** The agent calling. Left out: the chat's own agent. */
  agentId?: string;
  /** Why the agent calls, in the person's words: written into the chat, and on the phone only with previews. */
  reason: string;
  /** The reason is already in the chat (an agent's own tool call shows it): it is not written again. */
  reasonInChat?: boolean;
  source: RingSource;
};

export type RingUserResult =
  | {
      ok: true;
      callId: string;
      /** Phones the providers took the ring for. */
      rung: number;
      /** Phones a ring was tried on. */
      phones: number;
      reasonWritten: boolean;
    }
  | { ok: false; reason: "no-phone" | "rate-limited" | "invalid"; error: string; retryAfterMs?: number };

export type IncomingCallLogger = {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
};

export type IncomingCallDeps = {
  /** Every phone's own registration: the Android phones are rung through theirs. */
  listRegistrations: () => Promise<PushRegistration[]>;
  listVoipTokens: () => Promise<PushVoipToken[]>;
  pruneToken: (registration: Pick<PushRegistration, "token" | "kind">) => Promise<boolean>; // secret-scan-ok: the caller's value passed on, no literal
  pruneVoipToken: (token: string) => Promise<boolean>; // secret-scan-ok: a parameter name, no value
  providers: PushProviders;
  /** The agent's name, the title of the call. */
  agentName: (agentId: string) => string;
  agentIdOf: (chatId: string) => string;
  /** Write a line into the chat without starting a turn; false when the chat is not there. */
  writeToChat: (entry: {
    chatId: string;
    text: string;
    event: "ringing" | "declined" | "missed";
    callId: string;
  }) => Promise<boolean>;
  instanceOrigin: () => string | undefined;
  allowPreviews: () => boolean;
  now: () => number;
  newCallId?: () => string;
  log: IncomingCallLogger;
};

/** The calls an agent may make from its own turns: one per chat a minute, and so many an hour on the instance. */
export const AGENT_RING_LIMITS = { perChatMs: 60_000, perHour: 10 } as const;

const MAX_REASON_CHARS = 500;

export type IncomingCallFields = {
  kind: "call";
  instance?: string;
  chatId: string;
  callId: string;
  agentId: string;
  agentName: string;
  reason?: string;
};

/** The fields both phones read (`parse_incoming_call` in the engine), all strings as FCM requires. */
export function incomingCallFields(
  call: { chatId: string; callId: string; agentId: string; agentName: string; reason: string },
  row: Pick<PushRegistration, "preview">,
  facts: Pick<PushInstanceFacts, "instanceOrigin" | "allowPreviews">,
): IncomingCallFields {
  const reason = facts.allowPreviews && row.preview ? previewLine(call.reason) : "";
  return {
    kind: "call",
    ...(facts.instanceOrigin ? { instance: facts.instanceOrigin } : {}),
    chatId: call.chatId,
    callId: call.callId,
    agentId: call.agentId,
    agentName: call.agentName,
    ...(reason ? { reason } : {}),
  };
}

/** The VoIP push for one iPhone: no `aps` (PushKit wants none), priority 10, gone after the ring. */
export function buildVoipCallPush(fields: IncomingCallFields, nowMs: number): ApnsPushMessage {
  return {
    family: "apns",
    pushType: "voip",
    payload: { ...fields },
    expiresAtSec: Math.floor(nowMs / 1000) + CALL_RING_SECONDS,
  };
}

/** The FCM data message for one Android phone: data only, so the app draws the call itself. */
export function buildFcmCallPush(fields: IncomingCallFields, token: string): FcmPushMessage {
  return {
    family: "fcm",
    message: {
      token, // secret-scan-ok: the caller's value passed on, no literal
      data: { ...fields },
      android: { priority: "HIGH", ttl: `${CALL_RING_SECONDS}s` },
    },
  };
}

function byPerson<T extends { userId: string | null }>(rows: readonly T[], userId: string | null | undefined): T[] {
  return userId ? rows.filter((row) => row.userId === userId || row.userId === null) : [...rows];
}

export type IncomingCalls = {
  ringUser: (request: RingUserRequest) => Promise<RingUserResult>;
  /** The phone said no, or let it ring out. False for a call this instance does not remember ringing. */
  declined: (params: { chatId: string; callId: string; missed: boolean }) => Promise<boolean>;
};

export function createIncomingCalls(deps: IncomingCallDeps): IncomingCalls {
  /** callId -> the chat it rang for, and when. */
  const recent = new Map<string, { chatId: string; agentName: string; at: number }>();
  /** When an agent last rang each chat, and every agent ring in the last hour. */
  const agentRingsByChat = new Map<string, number>();
  let agentRings: number[] = [];

  const remember = (callId: string, chatId: string, agentName: string, at: number) => {
    for (const [id, entry] of recent) {
      if (at - entry.at > CALL_REMEMBER_MS || recent.size >= CALL_REMEMBER_MAX) {
        recent.delete(id);
      }
    }
    recent.set(callId, { chatId, agentName, at });
  };

  /** Undefined when an agent may ring this chat now; otherwise how long until it may. */
  const agentWait = (chatId: string, now: number): number | undefined => {
    agentRings = agentRings.filter((at) => now - at < 3_600_000);
    const last = agentRingsByChat.get(chatId);
    if (last !== undefined && now - last < AGENT_RING_LIMITS.perChatMs) {
      return AGENT_RING_LIMITS.perChatMs - (now - last);
    }
    if (agentRings.length >= AGENT_RING_LIMITS.perHour) {
      return 3_600_000 - (now - (agentRings[0] ?? now));
    }
    return undefined;
  };

  const sendOne = async (
    target: PushSendTarget,
    message: ApnsPushMessage | FcmPushMessage,
    prune: () => Promise<boolean>,
  ): Promise<boolean> => {
    const sender = await deps.providers.resolve(message.family);
    if (!sender.ok) {
      deps.log.warn("incoming call not sent: no provider", { evt: "call-unconfigured", family: message.family });
      return false;
    }
    let outcome: PushSendOutcome;
    try {
      outcome = await sender.value.send(target, message);
    } catch (err) {
      deps.log.warn("incoming call failed", {
        evt: "call-failed",
        device: target.deviceId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    if (!outcome.ok) {
      const pruned = outcome.gone ? await prune() : false;
      deps.log.warn("incoming call refused by the provider", {
        evt: "call-refused",
        device: target.deviceId,
        kind: target.kind,
        status: outcome.status,
        reason: (outcome.reason ?? "").slice(0, 120),
        pruned,
      });
    }
    return outcome.ok;
  };

  return {
    ringUser: async (request) => {
      const chatId = request.chatId.trim();
      const reason = request.reason.trim().slice(0, MAX_REASON_CHARS);
      if (!chatId || !reason) {
        return { ok: false, reason: "invalid", error: "a call needs a chat and a reason" };
      }
      const now = deps.now();
      if (request.source === "agent") {
        const wait = agentWait(chatId, now);
        if (wait !== undefined) {
          return {
            ok: false,
            reason: "rate-limited",
            error: `the person was rung too recently; try again in ${Math.ceil(wait / 1000)} seconds`,
            retryAfterMs: wait,
          };
        }
      }
      const [registrations, voipTokens] = await Promise.all([deps.listRegistrations(), deps.listVoipTokens()]);
      const androids = byPerson(
        registrations.filter((row) => row.kind === "fcm"),
        request.userId,
      );
      const iphones = byPerson(voipTokens, request.userId);
      if (androids.length + iphones.length === 0) {
        return { ok: false, reason: "no-phone", error: "no phone here can be rung: none has registered for calls" };
      }
      if (request.source === "agent") {
        agentRingsByChat.set(chatId, now);
        agentRings.push(now);
      }
      const agentId = request.agentId?.trim() || deps.agentIdOf(chatId);
      const agentName = deps.agentName(agentId);
      const callId = (deps.newCallId ?? randomUUID)();
      remember(callId, chatId, agentName, now);
      // The reason first, so the call has its context however it ends.
      let reasonWritten = false;
      if (!request.reasonInChat) {
        reasonWritten = await deps
          .writeToChat({ chatId, callId, event: "ringing", text: `${agentName} is calling you: ${reason}` })
          .catch(() => false);
      }
      const facts = { instanceOrigin: deps.instanceOrigin(), allowPreviews: deps.allowPreviews() };
      const call = { chatId, callId, agentId, agentName, reason };
      const sends = [
        ...iphones.map(
          async (row) =>
            await sendOne(row, buildVoipCallPush(incomingCallFields(call, row, facts), now), () =>
              deps.pruneVoipToken(row.token),
            ),
        ),
        ...androids.map(
          async (row) =>
            await sendOne(row, buildFcmCallPush(incomingCallFields(call, row, facts), row.token), () =>
              deps.pruneToken(row),
            ),
        ),
      ];
      const rung = (await Promise.all(sends)).filter(Boolean).length;
      // Never the reason, the chat or a token: a chat's key can carry a person's words.
      deps.log.info("incoming call rung", {
        evt: "call-rung",
        source: request.source,
        phones: sends.length,
        rung,
        written: reasonWritten,
      });
      return { ok: true, callId, rung, phones: sends.length, reasonWritten };
    },

    declined: async ({ chatId, callId, missed }) => {
      const call = recent.get(callId);
      if (!call || call.chatId !== chatId) {
        return false;
      }
      recent.delete(callId);
      const text = missed
        ? `The call from ${call.agentName} was not answered.`
        : `The person declined the call from ${call.agentName}.`;
      await deps.writeToChat({ chatId, callId, event: missed ? "missed" : "declined", text }).catch(() => false);
      return true;
    },
  };
}

const slot = resolveGlobalSingleton<{ calls: IncomingCalls | null }>(
  Symbol.for("player-one.push.incoming-calls"),
  () => ({ calls: null }),
);

/** The gateway's one ringer, for the callers that cannot be handed it: the `push.*` handlers and `call_user`. */
export function setProcessIncomingCalls(calls: IncomingCalls | null): void {
  slot.calls = calls;
}

export function peekProcessIncomingCalls(): IncomingCalls | null {
  return slot.calls;
}
