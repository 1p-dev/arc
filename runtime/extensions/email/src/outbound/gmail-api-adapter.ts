// Gmail API outbound transport (HTTPS).
//
// Sends email through Gmail's REST API (`users.messages.send`) using the same
// RFC 822 message nodemailer builds for SMTP, so threading headers, multipart
// text+HTML bodies, attachments and inline `cid:` pictures are identical while
// avoiding outbound SMTP ports (permanently blocked on hosted installs).

import { randomBytes } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { fetchWithSsrFGuard } from "player-one/plugin-sdk/infra-runtime";
import { EmailOAuthTokenError } from "../auth/access-token.js";
import type { EmailAccessTokenProvider, ResolvedEmailAccount } from "../types.js";
import {
  buildMailOptions,
  type OutboundTransport,
  type OutboundTransportSendInput,
  type OutboundTransportSendResult,
} from "./smtp-adapter.js";

export const GMAIL_API_SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
export const GMAIL_API_UPLOAD_URL = "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send";
export const GMAIL_API_MESSAGES_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages";

/**
 * Gmail scopes that allow `users.messages.get?format=metadata` so we can read
 * back the RFC Message-ID Gmail actually delivered (Gmail may replace our
 * generated Message-ID with `<...@mail.gmail.com>`). A `gmail.send`-only
 * connection (future one-click brokered Google) cannot call `messages.get`, so
 * it keeps our generated Message-ID without making a metadata request.
 */
const GMAIL_METADATA_READ_SCOPES = new Set([
  "https://mail.google.com/",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.metadata",
]);

/**
 * Raw RFC 822 size threshold above which we switch from the JSON `raw` endpoint
 * (5 MB request payload ceiling after ~33% base64url expansion) to the media
 * upload endpoint (`/upload/gmail/v1/users/me/messages/send`, up to 35 MB).
 */
export const GMAIL_API_JSON_MAX_BYTES = Math.floor(3.5 * 1024 * 1024);

const SEND_TIMEOUT_MS = 60_000;
const METADATA_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BODY_BYTES = 64 * 1024;

export type GmailApiSendErrorCode =
  | "GMAIL_SCOPE_MISSING"
  | "GMAIL_AUTH_FAILED"
  | "GMAIL_API_DISABLED"
  | "GMAIL_RATE_LIMITED"
  | "GMAIL_BAD_REQUEST"
  | "GMAIL_NOT_FOUND"
  | "GMAIL_MESSAGE_TOO_LARGE"
  | "GMAIL_REQUEST_FAILED"
  | "GMAIL_SERVER_ERROR"
  | "GMAIL_NETWORK_ERROR"
  | "GMAIL_TIMEOUT"
  | "GMAIL_TOKEN_UNAVAILABLE";

/**
 * Typed error surfaced to agents and channel status when a Gmail API send or
 * probe fails. Messages are fixed plain sentences naming what failed — never
 * Google's raw response body, never an access token, and never SMTP wording.
 */
export class GmailApiSendError extends Error {
  readonly code: GmailApiSendErrorCode;
  readonly status?: number;

  constructor(code: GmailApiSendErrorCode, message: string, status?: number) {
    super(message);
    this.name = "GmailApiSendError";
    this.code = code;
    if (status !== undefined) {
      this.status = status;
    }
  }
}

export type GmailApiTransportDeps = {
  accessToken?: EmailAccessTokenProvider;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  jsonMaxBytes?: number;
};

/**
 * True when an email account signs in with a Google Workspace connection and
 * therefore sends over the Gmail HTTPS API rather than SMTP.
 */
export function isGmailApiOutboundAccount(account: Pick<ResolvedEmailAccount, "auth">): boolean {
  return account.auth?.mode === "oauth2" && account.auth.provider === "google-workspace";
}

/**
 * Compose an RFC 822 message buffer with nodemailer's MailComposer using the
 * exact same Mail.Options as the SMTP adapter, keeping `Bcc` headers so Gmail's
 * API delivers to Bcc recipients and strips `Bcc` for To/Cc recipients itself.
 */
export async function composeRawRfc822(input: OutboundTransportSendInput): Promise<{ raw: Buffer; messageId: string }> {
  const compiled = new MailComposer(buildMailOptions(input)).compile();
  compiled.keepBcc = true;
  const messageId = input.headers["Message-ID"] || compiled.messageId();
  const raw = await new Promise<Buffer>((resolve, reject) => {
    compiled.build((err, message) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(Buffer.isBuffer(message) ? message : Buffer.from(message));
    });
  });
  return { raw, messageId };
}

type GmailRequestPayload = {
  url: string;
  contentType: string;
  body: string | Uint8Array<ArrayBuffer>;
};

function buildGmailSendRequest(raw: Buffer, threadId: string | undefined, jsonMaxBytes: number): GmailRequestPayload {
  if (raw.length <= jsonMaxBytes) {
    return {
      url: GMAIL_API_SEND_URL,
      contentType: "application/json; charset=UTF-8",
      body: JSON.stringify({
        raw: raw.toString("base64url"),
        ...(threadId ? { threadId } : {}),
      }),
    };
  }
  if (threadId) {
    const boundary = `p1_gmail_${randomBytes(24).toString("hex")}`;
    const preamble = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
        `${JSON.stringify({ threadId })}\r\n` +
        `--${boundary}\r\n` +
        `Content-Type: message/rfc822\r\n\r\n`,
      "utf8",
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    const combined = Buffer.concat([preamble, raw, epilogue]);
    return {
      url: `${GMAIL_API_UPLOAD_URL}?uploadType=multipart`,
      contentType: `multipart/related; boundary=${boundary}`,
      body: new Uint8Array(combined),
    };
  }
  return {
    url: `${GMAIL_API_UPLOAD_URL}?uploadType=media`,
    contentType: "message/rfc822",
    body: new Uint8Array(raw),
  };
}

/** Extract only Google's structured error reason/status internally for classification; never echo it. */
function extractGoogleErrorCodes(bodyText: string): { reason?: string; status?: string } {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: {
        status?: unknown;
        errors?: Array<{ reason?: unknown }>;
        details?: Array<{ reason?: unknown }>;
      };
    };
    const error = parsed?.error;
    if (!error || typeof error !== "object") return {};
    const reason =
      (typeof error.errors?.[0]?.reason === "string" ? error.errors[0].reason : undefined) ??
      (typeof error.details?.[0]?.reason === "string" ? error.details[0].reason : undefined);
    const status = typeof error.status === "string" ? error.status : undefined;
    return { reason, status };
  } catch {
    return {};
  }
}

function classifyGmailHttpError(status: number, bodyText: string): GmailApiSendError {
  if (status === 401) {
    return new GmailApiSendError(
      "GMAIL_AUTH_FAILED",
      "Gmail refused the send: the Google connection needs to be reconnected.",
      status,
    );
  }
  if (status === 403) {
    const { reason, status: gStatus } = extractGoogleErrorCodes(bodyText);
    const normReason = (reason ?? "").toLowerCase();
    const normStatus = (gStatus ?? "").toUpperCase();
    if (
      normReason === "insufficientpermissions" ||
      normReason === "access_token_scope_insufficient" ||
      (normStatus === "PERMISSION_DENIED" && normReason.includes("scope"))
    ) {
      return new GmailApiSendError(
        "GMAIL_SCOPE_MISSING",
        "Gmail refused the send: the connection lacks permission to send; reconnect Google with sending allowed.",
        status,
      );
    }
    if (normReason === "accessnotconfigured" || normReason === "service_disabled") {
      return new GmailApiSendError(
        "GMAIL_API_DISABLED",
        "Gmail refused the send: the Gmail API is not enabled on the Google Cloud project.",
        status,
      );
    }
    if (
      normReason === "ratelimitexceeded" ||
      normReason === "userratelimitexceeded" ||
      normReason === "dailylimitexceeded" ||
      normReason === "quotaexceeded"
    ) {
      return new GmailApiSendError(
        "GMAIL_RATE_LIMITED",
        "Gmail refused the send: Gmail's rate limit or sending quota was exceeded (HTTP 403); try again later.",
        status,
      );
    }
    return new GmailApiSendError(
      "GMAIL_AUTH_FAILED",
      "Gmail refused the send: permission was denied (HTTP 403); reconnect Google with sending allowed.",
      status,
    );
  }
  if (status === 429) {
    return new GmailApiSendError(
      "GMAIL_RATE_LIMITED",
      "Gmail refused the send: Gmail's rate limit was exceeded (HTTP 429); try again later.",
      status,
    );
  }
  if (status === 400) {
    return new GmailApiSendError(
      "GMAIL_BAD_REQUEST",
      "Gmail refused the send: the message was rejected as invalid (HTTP 400).",
      status,
    );
  }
  if (status === 404) {
    return new GmailApiSendError(
      "GMAIL_NOT_FOUND",
      "Gmail refused the send: the mailbox or thread was not found (HTTP 404).",
      status,
    );
  }
  if (status === 413) {
    return new GmailApiSendError(
      "GMAIL_MESSAGE_TOO_LARGE",
      "Gmail refused the send: the message exceeds Gmail's size limit (HTTP 413).",
      status,
    );
  }
  if (status >= 400 && status < 500) {
    return new GmailApiSendError("GMAIL_REQUEST_FAILED", `Gmail refused the send (HTTP ${status}).`, status);
  }
  return new GmailApiSendError(
    "GMAIL_SERVER_ERROR",
    `Gmail's API returned a temporary server error (HTTP ${status}); try again later.`,
    status,
  );
}

/** Extract only a safe POSIX errno token (e.g. ENETUNREACH), never raw error text. */
function safeErrnoCode(err: unknown): string | undefined {
  const candidates = [(err as { cause?: { code?: unknown } })?.cause?.code, (err as { code?: unknown })?.code];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && /^E[A-Z0-9_]+$/.test(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function classifyNetworkError(err: unknown, timedOut: boolean): GmailApiSendError {
  const causeName = (err as { cause?: { name?: unknown } })?.cause?.name;
  if (
    timedOut ||
    (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) ||
    causeName === "AbortError" ||
    causeName === "TimeoutError"
  ) {
    return new GmailApiSendError("GMAIL_TIMEOUT", "Gmail's API timed out before responding.");
  }
  const errno = safeErrnoCode(err);
  if (errno) {
    return new GmailApiSendError("GMAIL_NETWORK_ERROR", `Gmail's API could not be reached (network error ${errno}).`);
  }
  return new GmailApiSendError("GMAIL_NETWORK_ERROR", "Gmail's API could not be reached due to a network error.");
}

function mapTokenAcquisitionError(err: unknown): GmailApiSendError {
  const code =
    err instanceof EmailOAuthTokenError
      ? err.code
      : typeof (err as { code?: unknown })?.code === "string"
        ? (err as { code: string }).code
        : undefined;
  if (code === "OAUTH_SEND_SCOPE_MISSING" || code === "missing_capability") {
    return new GmailApiSendError(
      "GMAIL_SCOPE_MISSING",
      "Gmail refused the send: the connection lacks permission to send; reconnect Google with sending allowed.",
    );
  }
  if (code === "OAUTH_RECONNECT_REQUIRED" || code === "needs_reconnect" || code === "not_connected") {
    return new GmailApiSendError(
      "GMAIL_AUTH_FAILED",
      "Gmail refused the send: the Google connection needs to be reconnected.",
    );
  }
  return new GmailApiSendError(
    "GMAIL_TOKEN_UNAVAILABLE",
    "Gmail send failed: a sign-in token could not be obtained from the Google connection.",
  );
}

async function readBoundedText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, MAX_RESPONSE_BODY_BYTES);
  } catch {
    return "";
  }
}

function canReadGmailMessageMetadata(scopes: readonly string[] | undefined): boolean {
  return Boolean(scopes?.some((scope) => GMAIL_METADATA_READ_SCOPES.has(scope)));
}

/**
 * Gmail returns 404 when a stored `threadId` no longer exists in the mailbox
 * (deleted thread, or the account now points at another Google connection), and
 * may return 400 naming `threadId`/`thread` for an invalid thread id.
 */
function isStaleThreadError(status: number, bodyText: string): boolean {
  if (status === 404) return true;
  if (status === 400) {
    return /\bthread(?:id)?\b/i.test(bodyText);
  }
  return false;
}

function extractDeliveredMessageId(bodyText: string): string | undefined {
  try {
    const parsed = JSON.parse(bodyText) as {
      payload?: { headers?: Array<{ name?: unknown; value?: unknown }> };
    };
    const headers = parsed?.payload?.headers;
    if (!Array.isArray(headers)) return undefined;
    for (const header of headers) {
      if (typeof header?.name !== "string" || header.name.toLowerCase() !== "message-id") {
        continue;
      }
      if (typeof header.value !== "string") continue;
      const trimmed = header.value.trim();
      // oxlint-disable-next-line no-control-regex -- reject CR/LF/NUL in a Message-ID header value.
      if (trimmed && trimmed.length <= 1_024 && !/[\r\n\0]/u.test(trimmed)) {
        return trimmed;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

type AcquiredSendToken = {
  accessToken: string; // secret-scan-ok: short-lived token handed to the Gmail API request
  scopes?: string[];
};

export function createGmailApiTransport(
  _account: ResolvedEmailAccount,
  deps?: GmailApiTransportDeps,
): OutboundTransport {
  const fetchOverride = deps?.fetch;
  const timeoutMs = deps?.timeoutMs ?? SEND_TIMEOUT_MS;
  const jsonMaxBytes = deps?.jsonMaxBytes ?? GMAIL_API_JSON_MAX_BYTES;
  const accessTokenProvider = deps?.accessToken;

  async function acquireSendToken(renew: boolean): Promise<AcquiredSendToken> {
    if (!accessTokenProvider) {
      throw new GmailApiSendError(
        "GMAIL_TOKEN_UNAVAILABLE",
        "Gmail send failed: no Google connection token source is configured for this account.",
      );
    }
    let token: { accessToken: string; expiresAt: number; scopes?: string[] };
    try {
      token = await accessTokenProvider({ renew, purpose: "send" });
    } catch (err) {
      throw mapTokenAcquisitionError(err);
    }
    if (!token?.accessToken) {
      throw new GmailApiSendError(
        "GMAIL_TOKEN_UNAVAILABLE",
        "Gmail send failed: a sign-in token could not be obtained from the Google connection.",
      );
    }
    return {
      accessToken: token.accessToken, // secret-scan-ok: short-lived token handed to the Gmail API request
      ...(token.scopes ? { scopes: token.scopes } : {}),
    };
  }

  async function requestOnce(
    url: string,
    init: RequestInit,
    reqTimeoutMs: number,
    auditContext: string,
  ): Promise<{ ok: boolean; status: number; bodyText: string }> {
    if (fetchOverride) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, reqTimeoutMs);
      timer.unref?.();
      try {
        const response = await fetchOverride(url, { ...init, signal: controller.signal });
        const bodyText = await readBoundedText(response);
        return { ok: response.ok, status: response.status, bodyText };
      } catch (err) {
        throw classifyNetworkError(err, timedOut);
      } finally {
        clearTimeout(timer);
      }
    }

    let guarded: Awaited<ReturnType<typeof fetchWithSsrFGuard>>;
    try {
      guarded = await fetchWithSsrFGuard({
        url,
        init,
        timeoutMs: reqTimeoutMs,
        maxRedirects: 0,
        auditContext,
      });
    } catch (err) {
      throw classifyNetworkError(err, false);
    }
    try {
      const bodyText = await readBoundedText(guarded.response);
      return { ok: guarded.response.ok, status: guarded.response.status, bodyText };
    } finally {
      await guarded.release();
    }
  }

  async function postOnce(
    payload: GmailRequestPayload,
    token: string,
  ): Promise<{ ok: boolean; status: number; bodyText: string }> {
    return await requestOnce(
      payload.url,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`, // secret-scan-ok: short-lived request header
          "Content-Type": payload.contentType,
        },
        body: payload.body,
        redirect: "error",
      },
      timeoutMs,
      "email-gmail-api-send",
    );
  }

  async function fetchDeliveredMessageId(gmailId: string, token: string): Promise<string | undefined> {
    try {
      const url = `${GMAIL_API_MESSAGES_URL}/${encodeURIComponent(gmailId)}?format=metadata&metadataHeaders=Message-ID`;
      const res = await requestOnce(
        url,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`, // secret-scan-ok: short-lived request header
          },
          redirect: "error",
        },
        Math.min(timeoutMs, METADATA_TIMEOUT_MS),
        "email-gmail-api-message-metadata",
      );
      if (!res.ok) return undefined;
      return extractDeliveredMessageId(res.bodyText);
    } catch {
      // The message is already delivered; never fail a send on a best-effort metadata lookup.
      return undefined;
    }
  }

  return {
    async send(input: OutboundTransportSendInput): Promise<OutboundTransportSendResult> {
      // Acquire and scope-check the token before composing or hitting Gmail, so a
      // missing send scope is refused without any network call.
      let token = await acquireSendToken(false); // secret-scan-ok: short-lived token for Gmail API send
      let refreshed = false;
      const { raw, messageId } = await composeRawRfc822(input);
      const payload = buildGmailSendRequest(raw, input.threadId, jsonMaxBytes);

      const postWithSingleAuthRetry = async (req: GmailRequestPayload) => {
        let res = await postOnce(req, token.accessToken);
        if (res.status === 401 && !refreshed) {
          refreshed = true;
          token = await acquireSendToken(true); // secret-scan-ok: forced-refresh retry after 401
          res = await postOnce(req, token.accessToken);
        }
        return res;
      };

      let response = await postWithSingleAuthRetry(payload);
      // A stale or foreign threadId (deleted thread, or account switched to another
      // Google connection) would otherwise wedge every subsequent send to this peer.
      // Retry once without threadId; RFC In-Reply-To/References stay in `raw`.
      if (!response.ok && input.threadId && isStaleThreadError(response.status, response.bodyText)) {
        const fallbackPayload = buildGmailSendRequest(raw, undefined, jsonMaxBytes);
        response = await postWithSingleAuthRetry(fallbackPayload);
      }

      if (!response.ok) {
        throw classifyGmailHttpError(response.status, response.bodyText);
      }

      let gmailId: string | undefined;
      let gmailThreadId: string | undefined;
      try {
        const parsed = JSON.parse(response.bodyText) as { id?: unknown; threadId?: unknown };
        if (typeof parsed?.id === "string" && parsed.id.trim()) {
          gmailId = parsed.id.trim();
        }
        if (typeof parsed?.threadId === "string" && parsed.threadId.trim()) {
          gmailThreadId = parsed.threadId.trim();
        }
      } catch {
        // 2xx already accepted the message; do not fail after delivery.
      }

      // Gmail may replace our generated Message-ID with its own `<...@mail.gmail.com>`
      // id. When the connection holds a Gmail read scope (`gmail.modify`, `gmail.readonly`,
      // `gmail.metadata`, or `mail.google.com`), read back the delivered Message-ID so
      // later In-Reply-To/References match what recipients received. A `gmail.send`-only
      // connection (such as one-click brokered Google) cannot read messages, so keep our
      // generated Message-ID without issuing a metadata GET.
      const deliveredMessageId =
        gmailId && canReadGmailMessageMetadata(token.scopes)
          ? await fetchDeliveredMessageId(gmailId, token.accessToken)
          : undefined;

      const accepted = [
        ...input.to.map((r) => r.address),
        ...(input.cc?.map((r) => r.address) ?? []),
        ...(input.bcc?.map((r) => r.address) ?? []),
      ];
      return {
        messageId: deliveredMessageId ?? messageId,
        accepted,
        rejected: [],
        response: gmailId ? `250 Gmail API id=${gmailId}` : "250 Gmail API",
        ...(gmailThreadId ? { threadId: gmailThreadId } : {}),
      };
    },

    async probe(): Promise<void> {
      // Obtaining a send-purpose token verifies the connection exists, holds a
      // send-capable scope, and can refresh with Google without requiring read
      // scopes (a `gmail.send`-only brokered connection gets 403 on users/me/profile).
      await acquireSendToken(false);
    },

    async close(): Promise<void> {
      // Stateless HTTPS transport; nothing to tear down.
    },
  };
}
