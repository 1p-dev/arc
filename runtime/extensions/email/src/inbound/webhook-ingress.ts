// Webhook inbound.
//
// An account whose `inbound.mode` is "webhook" has no IMAP connection: mail
// reaches it over HTTP instead, as a raw RFC 5322 message posted by a provider
// relay (or by a probe). The body goes straight into the same pipeline IMAP
// feeds -- normalise, bounce classify, dedupe, filter, dispatch -- so a webhook
// account and an IMAP account behave identically from the filters onward.
//
// Raw RFC 5322 is the contract because it is the only body shape that carries
// Authentication-Results, Precedence, List-Id and the rest of the headers the
// filters gate on. A JSON envelope with `text` and `from` fields would arrive
// with those headers already thrown away, and every auth filter would read
// "none" for every message.
//
// AUTH. The route is registered with plugin auth, meaning the gateway does not
// authenticate it, so this handler must. It compares a shared secret, the
// account's `inbound.webhook.signingSecret`, against the `x-player-one-email-token`
// header (or its spelling from before the rename). An account with no signing secret accepts nothing: an open endpoint
// that injects mail into an agent is a remote-control surface, so it fails
// closed rather than open.

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveSecret } from "../accounts.js";
import { redactAddresses } from "../log-address.js";
import type { InboundOutcome } from "./pipeline.js";

/** Bigger than any message a filter would accept; the guard is against a hang, not a big mail. */
const MAX_BODY_BYTES = 15 * 1024 * 1024;

// A copy of the canon name, not a second opinion: an extension is a
// tenant-disableable package that the plugin-SDK boundary lints cut off from
// `src/`, and no seam re-exports `src/canon/wire-headers.ts`, so the name is
// spelled out here and pinned by `src/canon/wire-headers.extension-parity.test.ts`.
//
// wire-header-allow: no import path from an extension to the canon table.
export const EMAIL_WEBHOOK_TOKEN_HEADER = "x-player-one-email-token";

// The same header as a relay set up before the rename sends it, read after
// ours (operator ruling 45). A copy of the canon's `legacyWireHeaderNames`,
// pinned by the same parity test.
export const LEGACY_EMAIL_WEBHOOK_TOKEN_HEADERS = ["x-easy-email-token", "x-openclaw-email-token"] as const;

/** The path an account's webhook listens on when its config does not name one. */
export function defaultEmailWebhookPath(accountId: string): string {
  return accountId === "default" ? "/email/inbound" : `/email/inbound/${encodeURIComponent(accountId)}`;
}

function constantTimeEquals(left: string, right: string): boolean {
  // Hash first so the comparison is over equal-length buffers whatever the
  // inputs were, and the length itself leaks nothing.
  const a = createHash("sha256").update(left, "utf8").digest();
  const b = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(a, b);
}

function presentedToken(req: IncomingMessage): string {
  for (const name of [EMAIL_WEBHOOK_TOKEN_HEADER, ...LEGACY_EMAIL_WEBHOOK_TOKEN_HEADERS]) {
    const header = req.headers[name];
    const fromHeader = Array.isArray(header) ? header[0] : header;
    if (typeof fromHeader === "string" && fromHeader.trim()) {
      return fromHeader.trim();
    }
  }
  // A query token is accepted because some provider consoles cannot add a
  // header. It is the same secret and the same comparison.
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    return url.searchParams.get("token")?.trim() ?? "";
  } catch {
    return "";
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error(`body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Pull the RFC 5322 message out of the request body.
 *
 * A body posted as message/rfc822, text/plain or with no content type IS the
 * message. A JSON body is a small envelope around it: `{ "raw": "<message>" }`
 * or `{ "rawBase64": "<base64>" }`, which is what a provider relay that insists
 * on JSON can be configured to send.
 */
export function extractRawMessage(body: Buffer, contentType: string | undefined): Buffer {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (type !== "application/json") {
    return body;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    throw new Error("body is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JSON body must be an object with a raw or rawBase64 field");
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.raw === "string" && record.raw) {
    return Buffer.from(record.raw, "utf8");
  }
  if (typeof record.rawBase64 === "string" && record.rawBase64) {
    return Buffer.from(record.rawBase64, "base64");
  }
  throw new Error("JSON body must carry raw (RFC 5322 text) or rawBase64");
}

function respond(res: ServerResponse, status: number, payload: unknown): true {
  if (!res.headersSent) {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
  }
  res.end(JSON.stringify(payload));
  return true;
}

export type EmailWebhookHandlerOptions = {
  accountId: string;
  /** The configured signing secret, or undefined when the account has none. */
  signingSecret?: Parameters<typeof resolveSecret>[0];
  ingest: (accountId: string, raw: Buffer) => Promise<InboundOutcome>;
  log?: (message: string) => void;
};

export function createEmailWebhookHandler(options: EmailWebhookHandlerOptions) {
  return async function handleEmailWebhook(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if ((req.method ?? "GET").toUpperCase() !== "POST") {
      return respond(res, 405, { error: "method_not_allowed", message: "POST a raw RFC 5322 message" });
    }

    if (!options.signingSecret) {
      options.log?.(`email webhook rejected for account=${options.accountId}: no inbound.webhook.signingSecret`);
      return respond(res, 503, {
        error: "not_configured",
        message: "this account has no inbound.webhook.signingSecret, so the endpoint accepts nothing",
      });
    }
    let expected = "";
    try {
      expected = await resolveSecret(options.signingSecret);
    } catch (err) {
      options.log?.(
        `email webhook secret unresolved for account=${options.accountId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return respond(res, 503, { error: "not_configured", message: "signing secret could not be resolved" });
    }
    const presented = presentedToken(req);
    if (!expected || !presented || !constantTimeEquals(presented, expected)) {
      return respond(res, 401, { error: "unauthorized" });
    }

    let raw: Buffer;
    try {
      raw = extractRawMessage(await readBody(req), req.headers["content-type"]);
    } catch (err) {
      return respond(res, 400, { error: "bad_request", message: err instanceof Error ? err.message : String(err) });
    }
    if (raw.length === 0) {
      return respond(res, 400, { error: "bad_request", message: "empty message body" });
    }

    try {
      const outcome = await options.ingest(options.accountId, raw);
      const stage = (outcome as { stage?: string }).stage;
      const reason = (outcome as { reason?: string }).reason;
      // The reason carries the gate that fired; `stage` here is the coarse
      // pipeline stage (filter, security, dedupe), so a log without the reason
      // says a message was filtered without saying which rule filtered it.
      options.log?.(
        `email webhook account=${options.accountId} outcome=${outcome.outcome}` +
          `${stage ? ` stage=${stage}` : ""}${reason ? ` reason=${JSON.stringify(redactAddresses(reason))}` : ""}`,
      );
      return respond(res, 200, {
        accountId: options.accountId,
        outcome: outcome.outcome,
        ...(stage ? { stage } : {}),
        ...(reason ? { reason } : {}),
        messageId: outcome.message?.messageId,
      });
    } catch (err) {
      options.log?.(
        `email webhook ingest failed account=${options.accountId}: ${redactAddresses(err instanceof Error ? err.message : String(err))}`,
      );
      return respond(res, 500, { error: "ingest_failed", message: err instanceof Error ? err.message : String(err) });
    }
  };
}
