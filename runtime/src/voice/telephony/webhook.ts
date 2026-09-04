/**
 * What arrives on a line's `/webhooks/<lineId>` endpoint. The ingress hands
 * the consumer callback the raw request; this module turns it into a typed
 * event and decides whether to trust it. End-of-call handling (build step 5)
 * hangs off `handlePhoneLineWebhook`.
 */
import type { ConsumerCallbackArgs } from "../../flowdown/ingress/subscription-consumers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getVoiceSession } from "../sessions.js";
import { readTelephonyCallMetadata } from "./entries.js";
import { endTelephonyCall, notifyProviderEndedCall } from "./exit.js";
import type { PhoneLineRecord } from "./line-store.js";
import { firstString } from "./request.js";
import { readPhoneLineSecret } from "./secrets.js";

const log = createSubsystemLogger("phone-lines");

export type PhoneLineWebhookEvent = {
  lineId: string;
  headers: Record<string, string>;
  body: unknown;
  sourceIp?: string;
  receivedAt: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Read the ingress payload (`payload.webhook.{headers, bodyParsed, bodyRaw, sourceIp}`) into one event. */
export function readPhoneLineWebhookEvent(lineId: string, args: ConsumerCallbackArgs): PhoneLineWebhookEvent {
  const webhook = isRecord(args.payload.webhook) ? args.payload.webhook : {};
  const headers: Record<string, string> = {};
  if (isRecord(webhook.headers)) {
    for (const [name, value] of Object.entries(webhook.headers)) {
      if (typeof value === "string") {
        headers[name.toLowerCase()] = value;
      }
    }
  }
  const body = webhook.bodyParsed !== undefined ? webhook.bodyParsed : webhook.bodyRaw;
  return {
    lineId,
    headers,
    body,
    ...(typeof webhook.sourceIp === "string" ? { sourceIp: webhook.sourceIp } : {}),
    receivedAt: typeof webhook.receivedAt === "string" ? webhook.receivedAt : new Date().toISOString(),
  };
}

/**
 * Does the request carry the line's webhook secret? The value is read from
 * the vault at use time through the line's integration principal, never kept
 * on the row. Providers name the header differently (Vapi sends
 * `x-vapi-secret`; others use a bearer), so any header whose value is the
 * secret, or a bearer of it, counts. A line whose secret cannot be read
 * answers false.
 */
export async function presentsPhoneLineWebhookSecret(
  line: PhoneLineRecord,
  event: PhoneLineWebhookEvent,
  readSecret: (lineId: string, itemId: string | undefined) => Promise<string | undefined> = readPhoneLineSecret,
): Promise<boolean> {
  const secret = await readSecret(line.lineId, line.webhookSecretVaultItemId);
  if (!secret) {
    return false;
  }
  for (const [name, value] of Object.entries(event.headers)) {
    if (value === secret) {
      return true;
    }
    if (name === "authorization" && value.replace(/^bearer\s+/i, "") === secret) {
      return true;
    }
  }
  return false;
}

/** Where an end-of-call event names its call; Vapi nests the call under `message`. */
export const END_OF_CALL_ID_PATHS = ["message.call.id", "call.id", "message.callId", "callId", "call_id"] as const;
const EVENT_TYPE_PATHS = ["message.type", "type", "event", "message.event"] as const;
const EVENT_STATUS_PATHS = ["message.status", "status", "message.call.status", "call.status"] as const;

export type EndOfCallEvent = { callId: string; kind: string; reason?: string };

/**
 * Is this an end-of-call event, and for which call? Vapi sends
 * `message.type: "end-of-call-report"` (and a `status-update` with status
 * `ended`); any provider whose event type says "end" or whose status says
 * ended is read the same way. Anything else (transcripts, status updates
 * mid-call, tool calls) is not an end.
 */
export function readEndOfCallEvent(body: unknown): EndOfCallEvent | undefined {
  const callId = firstString(body, END_OF_CALL_ID_PATHS)?.value;
  if (!callId) {
    return undefined;
  }
  const type = firstString(body, EVENT_TYPE_PATHS)?.value.toLowerCase();
  const status = firstString(body, EVENT_STATUS_PATHS)?.value.toLowerCase();
  const reason = firstString(body, ["message.endedReason", "endedReason", "message.reason", "reason"])?.value;
  if (type && /\b(end|ended|hangup|hang-up|completed)\b|end-of-call/.test(type)) {
    return { callId, kind: type, ...(reason ? { reason } : {}) };
  }
  if (status && /^(ended|completed|hangup|finished)$/.test(status)) {
    return { callId, kind: `status:${status}`, ...(reason ? { reason } : {}) };
  }
  return undefined;
}

/** The top-level keys of the body, for a log line that never carries content. */
export function describePhoneLineWebhookBody(body: unknown): string {
  if (isRecord(body)) {
    return `keys=${Object.keys(body).slice(0, 20).join(",")}`;
  }
  return `type=${Array.isArray(body) ? "array" : typeof body}`;
}

export type PhoneLineWebhookDeps = {
  getVoiceSession: typeof getVoiceSession;
  endTelephonyCall: typeof endTelephonyCall;
  /** Hands the event to an exit already waiting for it (exit.ts); true when one was. */
  notifyProviderEndedCall: typeof notifyProviderEndedCall;
  readSecret: typeof readPhoneLineSecret;
};

const DEFAULT_WEBHOOK_DEPS: PhoneLineWebhookDeps = {
  getVoiceSession,
  endTelephonyCall,
  notifyProviderEndedCall,
  readSecret: readPhoneLineSecret,
};

/**
 * The line's webhook consumer. An end-of-call event ends the call through the
 * one exit, without asking the provider (it has already ended it). Trust is
 * either the line's secret on the request, or a call id that resolves to a
 * live call on this very line: that id is known only to the provider and to
 * us, and the worst a guess could do is end a call early.
 */
export async function handlePhoneLineWebhook(params: {
  line: PhoneLineRecord | undefined;
  lineId: string;
  args: ConsumerCallbackArgs;
  deps?: Partial<PhoneLineWebhookDeps>;
}): Promise<{ handled: "ended" | "ignored" | "refused" | "unknown-line" }> {
  const deps: PhoneLineWebhookDeps = { ...DEFAULT_WEBHOOK_DEPS, ...params.deps };
  const event = readPhoneLineWebhookEvent(params.lineId, params.args);
  if (!params.line) {
    log.warn(`phone-line webhook for unknown line ${params.lineId} (${describePhoneLineWebhookBody(event.body)})`);
    return { handled: "unknown-line" };
  }
  const authentic = await presentsPhoneLineWebhookSecret(params.line, event, deps.readSecret);
  const end = readEndOfCallEvent(event.body);
  log.info(
    `phone-line webhook ${params.lineId}: ${describePhoneLineWebhookBody(event.body)} secret=${authentic ? "ok" : "absent"} end=${end ? end.kind : "no"}`,
  );
  if (!end) {
    return { handled: "ignored" };
  }
  const session = deps.getVoiceSession({ callId: end.callId });
  const meta = session ? readTelephonyCallMetadata(session) : undefined;
  if (!session || !meta || meta.lineId !== params.line.lineId) {
    // No live call by that id on this line: nothing to end, and an outsider
    // learns nothing from the refusal.
    return { handled: authentic ? "ignored" : "refused" };
  }
  if (deps.notifyProviderEndedCall(session.callId, { kind: end.kind, ...(end.reason ? { reason: end.reason } : {}) })) {
    // An exit that asked the provider to end is waiting for exactly this
    // event; it ends the call with its own reason.
    log.info(`phone-line webhook ${params.lineId}: end of call ${end.callId} handed to the waiting exit`);
    return { handled: "ended" };
  }
  await deps.endTelephonyCall({
    session,
    reason: "webhook",
    askProvider: false,
    ...(end.reason ? { providerReason: end.reason } : {}),
  });
  return { handled: "ended" };
}
