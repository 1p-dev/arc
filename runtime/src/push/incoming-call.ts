import { randomUUID } from "node:crypto";
import type { PushRegistration } from "../infra/push-registrations.js";
import type { PushVoipToken } from "../infra/push-voip-tokens.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  type ApnsPushMessage,
  type FcmPushMessage,
  previewLine,
  type PushInstanceFacts,
  pushChatRef,
} from "./notification.js";
import type { PushProviders, PushSendOutcome, PushSendTarget } from "./providers.js";

/**
 * Ringing the person's phones like a phone call, even locked. Answering starts
 * the phone's existing voice call on that chat (`voice.session.start`), so
 * nothing here knows about audio.
 *
 * THE ONE WAY IN is the phone notification channel (`notifications/phone.ts`):
 * an Urgent inbox item with its one-line reason that the operator's mode in
 * force routed to the phone. There is no agent tool and no RPC that rings; the
 * sender says how important a thing is and the person's mode decides whether
 * it rings, as for every notification.
 *
 * 1. Every iPhone with a PushKit VoIP token (`infra/push-voip-tokens.ts`) gets
 *    an APNs `voip` push on `<app id>.voip` at priority 10 that expires in
 *    thirty seconds (a ring nobody can answer any more is worse than none),
 *    and every Android phone a high-priority FCM data message with `kind`
 *    `call` and the same short life. The phones ring for thirty seconds.
 * 2. NO SESSION KEY LEAVES THE INSTANCE (as for every push, `notification.ts`):
 *    the chat is named by `chatRef`, the digest under the phone's own `refKey`.
 *    An iPhone's VoIP token is rung with the `refKey`, the relay device id and
 *    the preview choice of the same phone's own registration (same device and
 *    app). With no such registration (notifications off) it is rung with the
 *    key its own row holds, which only an app that asked for it (`callKey`)
 *    has; a VoIP token with neither is not rung, since the phone could not
 *    tell which chat the call is for.
 * 3. The reason rides only when the instance allows previews and the phone
 *    does, on both of an iPhone's tokens (`preview` is false when either is).
 * 4. Nothing is written into the chat before a provider took a ring. Then,
 *    and only when the reason was shown on a phone that took it, the chat gets
 *    "<agent> is calling you: <reason>" as a system notice; with previews off
 *    nothing is written (the inbox item is the record).
 *
 * The phone answers a decline or a ring that ran out with `push.declineCall`,
 * which writes that into the chat, so the agent knows the person did not take
 * it. Only a phone the call rang can say so.
 */

/** How long a ring lasts on the phones, and how long Apple and Google keep it for a phone that is off. */
export const CALL_RING_SECONDS = 30;
/** How long a ring is remembered, so a decline for it can be written into its chat. */
const CALL_REMEMBER_MS = 10 * 60_000;
const CALL_REMEMBER_MAX = 200;

export type RingRequest = {
  /** The inbox item that rings (Urgent, routed by the operator's mode). */
  itemId: string;
  /** The chat the call joins: its session key. Never sent: the phones get `chatRef`. */
  chatId: string;
  /** The agent calling. Left out: the chat's own agent. */
  agentId?: string;
  /** The item's one-line Urgent reason: on the phone only with previews. */
  reason: string;
};

export type RingResult =
  | {
      ok: true;
      callId: string;
      /** Phones the providers took the ring for. */
      rung: number;
      /** Phones a ring was tried on. */
      phones: number;
      reasonWritten: boolean;
    }
  | { ok: false; reason: "no-phone" | "invalid"; error: string };

export type IncomingCallLogger = {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
};

export type IncomingCallDeps = {
  /** Every phone's own registration: the Android phones are rung through theirs, the iPhones' keys come from theirs. */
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

export type IncomingCallFields = {
  kind: "call";
  instance?: string;
  chatRef: string;
  callId: string;
  itemId: string;
  level: "urgent";
  agentId: string;
  agentName: string;
  reason?: string;
};

/** One phone a call is sent to, with the registration facts its payload is built from. */
export type CallTarget = {
  send: PushSendTarget;
  /** The phone's own `refKey` (`push.register`'s answer), which `chatRef` is a digest under. */
  refKey: string;
  /** Previews allowed by the phone: on an iPhone, by both its registration and its VoIP token. */
  preview: boolean;
  family: "apns" | "fcm";
  prune: () => Promise<boolean>;
};

/** The fields both phones read (`parse_incoming_call` in the engine), all strings as FCM requires. */
export function incomingCallFields(
  call: { chatId: string; callId: string; itemId: string; agentId: string; agentName: string; reason: string },
  phone: Pick<CallTarget, "preview" | "refKey">,
  facts: Pick<PushInstanceFacts, "instanceOrigin" | "allowPreviews">,
): IncomingCallFields {
  const reason = facts.allowPreviews && phone.preview ? previewLine(call.reason) : "";
  return {
    kind: "call",
    ...(facts.instanceOrigin ? { instance: facts.instanceOrigin } : {}),
    chatRef: pushChatRef(phone.refKey, call.chatId),
    callId: call.callId,
    itemId: call.itemId,
    level: "urgent",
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

/**
 * The phones a call goes to. An Android phone through its own FCM
 * registration. An iPhone through its VoIP token, with the `refKey`, relay
 * device id and preview choice of its own APNs registration for the same app;
 * with none, only when the VoIP row holds a key of its own (its app keeps it,
 * `callKey`); else it is left out (fail closed: no key to name the chat by).
 */
export function callTargets(
  registrations: readonly PushRegistration[],
  voipTokens: readonly PushVoipToken[],
  prune: Pick<IncomingCallDeps, "pruneToken" | "pruneVoipToken">,
): CallTarget[] {
  const targets: CallTarget[] = [];
  for (const voip of voipTokens) {
    const own = registrations.find(
      (row) => row.deviceId === voip.deviceId && row.appId === voip.appId && row.kind !== "fcm",
    );
    // The phone's own key first (the two are one key); else the one its app asked for and keeps (`callKey`).
    const refKey = own?.refKey ?? voip.refKey;
    if (!refKey) {
      continue;
    }
    targets.push({
      send: {
        deviceId: voip.deviceId,
        token: voip.token, // secret-scan-ok: the caller's value passed on, no literal
        kind: voip.kind,
        appId: voip.appId,
        updatedAtMs: voip.updatedAtMs,
        ...(own?.platformDeviceId ? { platformDeviceId: own.platformDeviceId } : {}),
      },
      refKey,
      preview: (own?.preview ?? true) && voip.preview,
      family: "apns",
      prune: async () => await prune.pruneVoipToken(voip.token),
    });
  }
  for (const row of registrations) {
    if (row.kind !== "fcm") {
      continue;
    }
    targets.push({
      send: row,
      refKey: row.refKey,
      preview: row.preview,
      family: "fcm",
      prune: async () => await prune.pruneToken(row),
    });
  }
  return targets;
}

export type IncomingCalls = {
  ring: (request: RingRequest) => Promise<RingResult>;
  /**
   * The phone said no, or let it ring out. False for a call this instance does
   * not remember ringing, for another chat, or from a device it did not ring.
   */
  declined: (params: { chatId: string; callId: string; missed: boolean; deviceId: string }) => Promise<boolean>;
};

type RememberedCall = { chatId: string; agentName: string; at: number; devices: ReadonlySet<string> };

export function createIncomingCalls(deps: IncomingCallDeps): IncomingCalls {
  /** callId -> the chat it rang for, the phones that took it, and when. */
  const recent = new Map<string, RememberedCall>();

  const remember = (callId: string, call: RememberedCall) => {
    for (const [id, entry] of recent) {
      if (call.at - entry.at > CALL_REMEMBER_MS || recent.size >= CALL_REMEMBER_MAX) {
        recent.delete(id);
      }
    }
    recent.set(callId, call);
  };

  const sendOne = async (target: CallTarget, message: ApnsPushMessage | FcmPushMessage): Promise<boolean> => {
    const sender = await deps.providers.resolve(message.family);
    if (!sender.ok) {
      deps.log.warn("incoming call not sent: no provider", { evt: "call-unconfigured", family: message.family });
      return false;
    }
    let outcome: PushSendOutcome;
    try {
      outcome = await sender.value.send(target.send, message);
    } catch (err) {
      deps.log.warn("incoming call failed", {
        evt: "call-failed",
        device: target.send.deviceId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    if (!outcome.ok) {
      const pruned = outcome.gone ? await target.prune() : false;
      deps.log.warn("incoming call refused by the provider", {
        evt: "call-refused",
        device: target.send.deviceId,
        kind: target.send.kind,
        status: outcome.status,
        reason: (outcome.reason ?? "").slice(0, 120),
        pruned,
      });
    }
    return outcome.ok;
  };

  return {
    ring: async (request) => {
      const chatId = request.chatId.trim();
      const itemId = request.itemId.trim();
      const reason = request.reason.trim();
      if (!chatId || !itemId || !reason) {
        return { ok: false, reason: "invalid", error: "a call needs an item, a chat and a reason" };
      }
      const [registrations, voipTokens] = await Promise.all([deps.listRegistrations(), deps.listVoipTokens()]);
      const targets = callTargets(registrations, voipTokens, deps);
      if (targets.length === 0) {
        return { ok: false, reason: "no-phone", error: "no phone here can be rung: none has registered for calls" };
      }
      const now = deps.now();
      const agentId = request.agentId?.trim() || deps.agentIdOf(chatId);
      const agentName = deps.agentName(agentId);
      const callId = (deps.newCallId ?? randomUUID)();
      const facts = { instanceOrigin: deps.instanceOrigin(), allowPreviews: deps.allowPreviews() };
      const call = { chatId, callId, itemId, agentId, agentName, reason };
      const outcomes = await Promise.all(
        targets.map(async (target) => {
          const fields = incomingCallFields(call, target, facts);
          const message =
            target.family === "apns" ? buildVoipCallPush(fields, now) : buildFcmCallPush(fields, target.send.token); // secret-scan-ok: the caller's value passed on, no literal
          return { target, took: await sendOne(target, message), showedReason: fields.reason !== undefined };
        }),
      );
      const took = outcomes.filter((outcome) => outcome.took);
      let reasonWritten = false;
      if (took.length > 0) {
        remember(callId, {
          chatId,
          agentName,
          at: now,
          devices: new Set(took.map((outcome) => outcome.target.send.deviceId)),
        });
        // Only after a provider took it, and only when a phone that took it was shown the reason.
        if (took.some((outcome) => outcome.showedReason)) {
          reasonWritten = await deps
            .writeToChat({ chatId, callId, event: "ringing", text: `${agentName} is calling you: ${reason}` })
            .catch(() => false);
        }
      }
      // Never the reason, the chat or a token: a chat's key can carry a person's words.
      deps.log.info("incoming call rung", {
        evt: "call-rung",
        phones: targets.length,
        rung: took.length,
        written: reasonWritten,
      });
      return { ok: true, callId, rung: took.length, phones: targets.length, reasonWritten };
    },

    declined: async ({ chatId, callId, missed, deviceId }) => {
      const call = recent.get(callId);
      if (!call || call.chatId !== chatId || !call.devices.has(deviceId)) {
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

/** The gateway's one ringer, for the callers that cannot be handed it: the phone channel and `push.declineCall`. */
export function setProcessIncomingCalls(calls: IncomingCalls | null): void {
  slot.calls = calls;
}

export function peekProcessIncomingCalls(): IncomingCalls | null {
  return slot.calls;
}
