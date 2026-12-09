import nodemailer, { type Transporter } from "nodemailer";
import type Mail from "nodemailer/lib/mailer/index.js";
// The gateway resolves under NodeNext, which takes no directory imports: the
// explicit index.js maps onto @types/nodemailer's lib/smtp-transport/index.d.ts.
import type SMTPTransport from "nodemailer/lib/smtp-transport/index.js";
import type { EmailAccessTokenProvider, ResolvedEmailAccount } from "../types.js";

export type SmtpSendInput = {
  from: string;
  to: Array<{ address: string; name?: string }>;
  cc?: Array<{ address: string; name?: string }>;
  bcc?: Array<{ address: string; name?: string }>;
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
  /** Provider-side thread ID (used by Gmail API transport; ignored by SMTP). */
  threadId?: string;
  attachments?: Array<{
    filename: string;
    contentType: string;
    content: Buffer | string;
    /** Set for a picture embedded in the body (`<img src="cid:…">`): sent inline with this Content-ID. */
    cid?: string;
  }>;
};

export type SmtpSendResult = {
  messageId: string;
  accepted: string[];
  rejected: string[];
  response: string;
  /** Provider-side thread ID returned by the transport (Gmail API), when available. */
  threadId?: string;
};

export interface SmtpTransport {
  send(input: SmtpSendInput): Promise<SmtpSendResult>;
  probe(): Promise<void>;
  close(): Promise<void>;
}

export type OutboundTransportSendInput = SmtpSendInput;
export type OutboundTransportSendResult = SmtpSendResult;
export type OutboundTransport = SmtpTransport;

/** Build nodemailer Mail.Options shared by both the SMTP and Gmail API transports. */
export function buildMailOptions(input: SmtpSendInput): Mail.Options {
  return {
    from: input.from,
    to: addressList(input.to),
    cc: input.cc ? addressList(input.cc) : undefined,
    bcc: input.bcc ? addressList(input.bcc) : undefined,
    subject: input.subject,
    text: input.text,
    html: input.html,
    headers: input.headers,
    attachments: input.attachments?.map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      content: a.content,
      ...(a.cid ? { cid: a.cid, contentDisposition: "inline" as const } : {}),
    })),
  };
}

// Bounded waits so a blocked egress path fails in seconds with a classifiable
// error instead of hanging on OS-level TCP retries (#130: ENETUNREACH to
// smtp.gmail.com:465 surfaced only after minutes as a raw errno in chat).
const CONNECTION_TIMEOUT_MS = 20_000;
const GREETING_TIMEOUT_MS = 20_000;
const SOCKET_TIMEOUT_MS = 60_000;

/** Errors that mean "could not reach/establish the connection" -- the class
 *  that justifies retrying on the submission port (587/STARTTLS). Auth or
 *  policy failures must NOT trigger the fallback: the server was reached. */
const CONNECT_ERROR_CODES = new Set([
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNECTION",
  "ETLS",
]);

function errCode(err: unknown): string {
  const raw = (err as { code?: unknown })?.code;
  return typeof raw === "string" ? raw : "";
}

function isConnectClassError(err: unknown): boolean {
  const code = errCode(err);
  if (CONNECT_ERROR_CODES.has(code)) return true;
  // nodemailer wraps some socket-level failures with code ESOCKET; treat as
  // connect-class unless the message clearly points at TLS certificates.
  if (code === "ESOCKET") return true;
  const msg = String((err as { message?: unknown })?.message ?? "");
  return /ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|Greeting never received/i.test(msg);
}

function isDnsError(err: unknown): boolean {
  const code = errCode(err);
  return code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EDNS";
}

function isAuthError(err: unknown): boolean {
  if (errCode(err) === "EAUTH") return true;
  const responseCode = (err as { responseCode?: unknown })?.responseCode;
  return responseCode === 535 || responseCode === 534 || responseCode === 530;
}

function isTlsCertError(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? "");
  return /certificate|self.signed|unable to verify|wrong version number/i.test(msg);
}

/**
 * Wrap an SMTP failure in an actionable, email-specific message (#113/#130):
 * the raw nodemailer/socket error (e.g. `connect ENETUNREACH 64.233.x.x:465`)
 * told the operator nothing about WHAT to fix or even which subsystem failed.
 * The original error rides along as `cause`.
 */
export function describeSmtpError(
  err: unknown,
  ctx: { host: string; port: number; user: string; triedStartTlsFallback?: boolean; oauth?: boolean },
): Error {
  const raw = String((err as { message?: unknown })?.message ?? err);
  let hint: string;
  if (isAuthError(err) && ctx.oauth) {
    hint =
      `SMTP sign-in with the mailbox connection was refused for ${ctx.user} at ${ctx.host}. ` +
      "Check that the mailbox has Authenticated SMTP (SMTP AUTH) enabled in Exchange Online and that the connection is still authorised; reconnect it if needed.";
  } else if (isAuthError(err)) {
    hint =
      `SMTP authentication failed for ${ctx.user} at ${ctx.host}. ` +
      "Check the SMTP username and password; Gmail and Google Workspace require an app password, not the account password.";
  } else if (isDnsError(err)) {
    hint = `DNS lookup failed for ${ctx.host}. Check the SMTP host name in the email account settings.`;
  } else if (isTlsCertError(err)) {
    hint =
      `TLS negotiation with ${ctx.host}:${ctx.port} failed. ` +
      "Check the port/secure combination (465 expects implicit TLS, 587 expects STARTTLS) and the server's certificate.";
  } else if (isConnectClassError(err)) {
    hint =
      `Can't reach ${ctx.host}:${ctx.port} from this instance. ` +
      (ctx.triedStartTlsFallback ? "Port 587 (STARTTLS) was also unreachable. " : "") +
      "Outbound SMTP is likely blocked by the instance's network or egress policy; " +
      "if self-hosted, check the firewall, otherwise contact support.";
  } else {
    hint = `Sending via ${ctx.host}:${ctx.port} failed.`;
  }
  const wrapped = new Error(`Email (SMTP) send failed: ${hint} (${raw})`);
  (wrapped as { cause?: unknown }).cause = err;
  return wrapped;
}

type CreateTransportFn = (options: SMTPTransport.Options) => Transporter<SMTPTransport.SentMessageInfo>;

/**
 * Build a nodemailer-backed transport for a resolved account.
 * Kept as a plain factory so tests can substitute a mock via sendEmail();
 * `deps.createTransport` is a test seam for the fallback logic below.
 *
 * Fallback (#130): when the account uses the DEFAULT wire settings
 * (465/implicit TLS) and the connection cannot be established, retry once on
 * the mail submission port (587) with mandatory STARTTLS -- some networks
 * block 465 but allow 587. Never downgrades to plaintext (requireTLS), never
 * fires for auth/DNS/TLS-certificate failures, and never fires when the
 * operator explicitly configured a non-default port. A fallback that works
 * sticks for the rest of this transport's life.
 */
export function createNodemailerTransport(
  account: ResolvedEmailAccount,
  deps?: { createTransport?: CreateTransportFn; accessToken?: EmailAccessTokenProvider },
): SmtpTransport {
  const createTransport: CreateTransportFn =
    deps?.createTransport ?? ((options) => nodemailer.createTransport(options));
  const smtp = account.outbound.smtp;
  if (!smtp) {
    throw new Error("Email (SMTP) send failed: SMTP settings are not configured for this account.");
  }
  const oauth = account.auth?.mode === "oauth2";
  const auth = oauth
    ? smtpOAuth2Auth(smtp.user, account.address, deps?.accessToken)
    : { user: smtp.user, pass: account.resolvedSecrets.outboundPass };
  const errorContext = { host: smtp.host, user: smtp.user, oauth };
  const baseOptions: SMTPTransport.Options = {
    host: smtp.host,
    auth,
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    greetingTimeout: GREETING_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
  };
  const primaryPort = smtp.port;
  const primaryOptions: SMTPTransport.Options = { ...baseOptions, port: primaryPort, secure: smtp.secure };
  const fallbackEligible = primaryPort === 465 && smtp.secure === true;
  const fallbackOptions: SMTPTransport.Options = {
    ...baseOptions,
    port: 587,
    secure: false,
    requireTLS: true,
  };

  let transporter = createTransport(primaryOptions);
  let usingFallback = false;

  async function withFallback<T>(run: (t: Transporter<SMTPTransport.SentMessageInfo>) => Promise<T>): Promise<T> {
    try {
      return await run(transporter);
    } catch (err) {
      if (usingFallback || !fallbackEligible || !isConnectClassError(err) || isAuthError(err) || isDnsError(err)) {
        throw describeSmtpError(err, {
          ...errorContext,
          port: usingFallback ? 587 : primaryPort,
          triedStartTlsFallback: usingFallback,
        });
      }
      const primaryTransporter = transporter;
      const fallbackTransporter = createTransport(fallbackOptions);
      try {
        const result = await run(fallbackTransporter);
        // 587 works where 465 does not: stick with it.
        transporter = fallbackTransporter;
        usingFallback = true;
        primaryTransporter.close();
        return result;
      } catch (fallbackErr) {
        fallbackTransporter.close();
        throw describeSmtpError(isConnectClassError(fallbackErr) ? err : fallbackErr, {
          ...errorContext,
          port: primaryPort,
          triedStartTlsFallback: true,
        });
      }
    }
  }

  return {
    async send(input) {
      const info = await withFallback((t) => t.sendMail(buildMailOptions(input)));
      return {
        messageId: info.messageId ?? "",
        accepted: info.accepted.map(addrToString),
        rejected: info.rejected.map(addrToString),
        response: info.response ?? "",
      };
    },
    async probe() {
      await withFallback((t) => t.verify());
    },
    async close() {
      transporter.close();
    },
  };
}

/**
 * XOAUTH2 for SMTP. nodemailer builds the SASL string and drives the AUTH
 * exchange; it asks `provisionCallback` for a token the first time it needs
 * one and again with `renew` set after the server refuses the one it has, so
 * an expired token costs one refresh, not a failed send.
 */
function smtpOAuth2Auth(
  user: string,
  address: string,
  provider: EmailAccessTokenProvider | undefined,
): SMTPTransport.Options["auth"] {
  return {
    type: "OAuth2",
    user,
    provisionCallback: (_user, renew, callback) => {
      if (!provider) {
        callback(new Error(`no sign-in token source for the mailbox connection of ${address}`), "", 0);
        return;
      }
      provider({ renew }).then(
        (token) => callback(null, token.accessToken, Math.max(0, Math.floor((token.expiresAt - Date.now()) / 1000))),
        (err: unknown) => callback(err instanceof Error ? err : new Error(String(err)), "", 0),
      );
    },
  };
}

function addressList(entries: Array<{ address: string; name?: string }>): string[] {
  return entries.map((e) => (e.name ? `${escapeName(e.name)} <${e.address}>` : e.address));
}

function escapeName(name: string): string {
  const needsQuotes = /[",.<>@;:\\()[\]]/.test(name);
  if (!needsQuotes) return name;
  return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function addrToString(addr: string | { address?: string }): string {
  if (typeof addr === "string") return addr;
  return addr.address ?? "";
}
