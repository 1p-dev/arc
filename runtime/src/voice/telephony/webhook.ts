/**
 * What arrives on a line's `/webhooks/<lineId>` endpoint. The ingress hands
 * the consumer callback the raw request; this module turns it into a typed
 * event and decides whether to trust it. End-of-call handling (build step 5)
 * hangs off `handlePhoneLineWebhook`.
 */
import type { ConsumerCallbackArgs } from "../../flowdown/ingress/subscription-consumers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PhoneLineRecord } from "./line-store.js";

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
 * Does the request carry the line's webhook secret? Providers name the header
 * differently (Vapi sends `x-vapi-secret`; others use a bearer), so any header
 * whose value is the secret, or a bearer of it, counts. A line without a
 * secret cannot be authenticated this way and answers false.
 */
export function presentsPhoneLineWebhookSecret(line: PhoneLineRecord, event: PhoneLineWebhookEvent): boolean {
  const secret = line.webhookSecret;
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

/** The top-level keys of the body, for a log line that never carries content. */
export function describePhoneLineWebhookBody(body: unknown): string {
  if (isRecord(body)) {
    return `keys=${Object.keys(body).slice(0, 20).join(",")}`;
  }
  return `type=${Array.isArray(body) ? "array" : typeof body}`;
}

/**
 * The line's webhook consumer. Build step 3 takes delivery and says so in the
 * log; build step 5 adds the end-of-call trigger.
 */
export async function handlePhoneLineWebhook(params: {
  line: PhoneLineRecord | undefined;
  lineId: string;
  args: ConsumerCallbackArgs;
}): Promise<void> {
  const event = readPhoneLineWebhookEvent(params.lineId, params.args);
  if (!params.line) {
    log.warn(`phone-line webhook for unknown line ${params.lineId} (${describePhoneLineWebhookBody(event.body)})`);
    return;
  }
  const authentic = presentsPhoneLineWebhookSecret(params.line, event);
  log.info(
    `phone-line webhook ${params.lineId}: ${describePhoneLineWebhookBody(event.body)} secret=${authentic ? "ok" : "absent"}`,
  );
}
