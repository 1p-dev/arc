import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import nodemailer, { type Transporter } from "nodemailer";
import type Mail from "nodemailer/lib/mailer/index.js";
// The gateway resolves under NodeNext, which takes no directory imports: the
// explicit index.js maps onto @types/nodemailer's lib/smtp-transport/index.d.ts.
import type SMTPTransport from "nodemailer/lib/smtp-transport/index.js";
import type { EmailAccessTokenProvider, ResolvedEmailAccount } from "../types.js";

export type SmtpAddressFamily = 4 | 6;

export type SmtpConnectAttempt = {
  family?: SmtpAddressFamily;
  address?: string;
  port: number;
  code: string;
  message: string;
  durationMs?: number;
};

export type SmtpLookupAddress = {
  address: string;
  family: number;
};

export type SmtpLookupFn = (host: string) => Promise<SmtpLookupAddress[]>;

export type SmtpConnectSocketFn = (options: {
  host: string;
  port: number;
  family: SmtpAddressFamily;
  timeoutMs: number;
}) => Promise<net.Socket>;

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

/** Exact agent-facing line for hosted installs when every SMTP connect attempt times out or is unreachable. */
export const HOSTED_SMTP_BLOCKED_MESSAGE = "The mail ports are blocked on this hosting; use Google sign-in instead.";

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

/** TCP connect failures where no peer answered: unreachable route or timeout. */
const UNREACHABLE_OR_TIMEOUT_CODES = new Set(["ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT"]);

/** Same control-plane credential check as `getPlayerOneAdminConfig` / `platform-link.ts`:
 *  true on a platform-hosted install, false on self-hosted. */
export function isHostedInstall(env: NodeJS.ProcessEnv = process.env): boolean {
  const adminUrl =
    env.PLAYER_ONE_ADMIN_API_URL?.trim() || env.Sidecar__AdminApiUrl?.trim() || env.SIDECAR_ADMIN_API_URL?.trim();
  const instanceToken =
    /* secret-scan-ok: runtime environment lookup */ env.PLAYER_ONE_ADMIN_INSTANCE_TOKEN?.trim() ||
    env.Sidecar__InstanceToken?.trim() ||
    env.SIDECAR_INSTANCE_TOKEN?.trim() ||
    env.Sidecar__AdminInstanceToken?.trim() ||
    env.SIDECAR_ADMIN_INSTANCE_TOKEN?.trim();
  return Boolean(adminUrl && instanceToken);
}

/**
 * Aggregated socket-level connection failure across every resolved address
 * attempted for one host:port. nodemailer's built-in `_fallbackAddresses` loop
 * discards every earlier failure and surfaces only the last attempt's error,
 * which hid an IPv4 timeout behind a trailing IPv6 ENETUNREACH.
 */
export class SmtpConnectError extends Error {
  readonly code: string;
  readonly host: string;
  readonly port: number;
  readonly attempts: readonly SmtpConnectAttempt[];

  constructor(host: string, port: number, attempts: readonly SmtpConnectAttempt[]) {
    super(formatRawAttemptList(host, attempts));
    this.name = "SmtpConnectError";
    this.host = host;
    this.port = port;
    this.attempts = attempts;
    this.code = pickPrimaryConnectCode(attempts);
  }
}

function errCode(err: unknown): string {
  const raw = (err as { code?: unknown })?.code;
  return typeof raw === "string" ? raw : "";
}

function isGreetingTimeout(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? "");
  return /Greeting never received/i.test(msg);
}

function isConnectClassError(err: unknown): boolean {
  if (err instanceof SmtpConnectError) return true;
  const code = errCode(err);
  if (CONNECT_ERROR_CODES.has(code)) return true;
  // nodemailer wraps some socket-level failures with code ESOCKET; treat as
  // connect-class unless the message clearly points at TLS certificates.
  if (code === "ESOCKET") return true;
  const errors = (err as { errors?: unknown })?.errors;
  if (Array.isArray(errors) && errors.length > 0 && errors.every((entry) => isConnectClassError(entry))) {
    return true;
  }
  const msg = String((err as { message?: unknown })?.message ?? "");
  return /ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|Connection timeout|Greeting never received/i.test(
    msg,
  );
}

function isDnsError(err: unknown): boolean {
  const code = errCode(err);
  return code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EDNS" || code === "ENODATA";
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

function pickPrimaryConnectCode(attempts: readonly SmtpConnectAttempt[]): string {
  for (const attempt of attempts) {
    if (CONNECT_ERROR_CODES.has(attempt.code)) return attempt.code;
  }
  return "ECONNECTION";
}

function normaliseConnectCode(err: unknown): string {
  const raw = errCode(err).toUpperCase();
  if (raw && raw !== "ESOCKET" && raw !== "ECONNECTION") return raw;
  const msg = String((err as { message?: unknown })?.message ?? "");
  const match = msg.match(/\b(ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT)\b/i);
  if (match) return match[1]!.toUpperCase();
  if (/Connection timeout|Greeting never received/i.test(msg)) return "ETIMEDOUT";
  return raw || "ECONNECTION";
}

function parseAddressFromError(err: unknown): { address?: string; family?: SmtpAddressFamily; port?: number } {
  const errObj = err as { address?: unknown; port?: unknown; message?: unknown } | null;
  const directPort = typeof errObj?.port === "number" && errObj.port > 0 ? errObj.port : undefined;
  if (typeof errObj?.address === "string" && errObj.address.trim()) {
    const bare = stripIpBrackets(errObj.address.trim());
    const family = net.isIP(bare);
    if (family === 4 || family === 6) {
      return { address: bare, family, port: directPort };
    }
  }
  const msg = String(errObj?.message ?? "");
  // Match `[ipv6]:port` first.
  const bracketed = msg.match(/\[([0-9a-fA-F:]+)\](?::(\d+))?/);
  if (bracketed && net.isIPv6(bracketed[1]!)) {
    const parsedPort = bracketed[2] ? Number(bracketed[2]) : directPort;
    return { address: bracketed[1]!, family: 6, port: parsedPort };
  }
  // Match IPv4 with optional `:port`.
  const ipv4 = msg.match(/\b(\d{1,3}(?:\.\d{1,3}){3})(?::(\d+))?\b/);
  if (ipv4 && net.isIPv4(ipv4[1]!)) {
    const parsedPort = ipv4[2] ? Number(ipv4[2]) : directPort;
    return { address: ipv4[1]!, family: 4, port: parsedPort };
  }
  // Match unbracketed IPv6 as Node formats `connect ENETUNREACH 2607:...:6c:465`.
  for (const token of msg.split(/\s+/)) {
    const cleaned = token.replace(/[),.;]+$/, "");
    if (!cleaned.includes(":")) continue;
    const lastColon = cleaned.lastIndexOf(":");
    const maybePort = lastColon > 0 ? cleaned.slice(lastColon + 1) : "";
    if (/^\d+$/.test(maybePort)) {
      const candidate = cleaned.slice(0, lastColon);
      if (net.isIPv6(candidate)) {
        return { address: candidate, family: 6, port: Number(maybePort) };
      }
    }
    if (net.isIPv6(cleaned)) {
      return { address: cleaned, family: 6, port: directPort };
    }
  }
  return { port: directPort };
}

function stripIpBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function extractConnectAttempts(err: unknown, defaultPort: number): SmtpConnectAttempt[] {
  if (err instanceof SmtpConnectError) {
    return [...err.attempts];
  }
  const nested = (err as { errors?: unknown })?.errors;
  if (Array.isArray(nested) && nested.length > 0) {
    return nested.flatMap((entry) => extractConnectAttempts(entry, defaultPort));
  }
  const code = normaliseConnectCode(err);
  const parsed = parseAddressFromError(err);
  const message = String((err as { message?: unknown })?.message ?? err);
  return [
    {
      family: parsed.family,
      address: parsed.address,
      port: parsed.port ?? defaultPort,
      code,
      message,
    },
  ];
}

function formatDuration(durationMs: number | undefined): string | null {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  if (durationMs >= 1000) return `${Math.round(durationMs / 1000)}s`;
  return `${Math.max(1, Math.round(durationMs))}ms`;
}

function familyLabel(family: SmtpAddressFamily | undefined): string | null {
  return family === 4 ? "IPv4" : family === 6 ? "IPv6" : null;
}

function formatRawAttempt(host: string, attempt: SmtpConnectAttempt): string {
  const fam = familyLabel(attempt.family);
  const addr = attempt.address ? ` (${attempt.address})` : "";
  const prefix = fam ? `${fam} ` : "";
  const after = formatDuration(attempt.durationMs);
  let outcome: string;
  if (attempt.code === "ETIMEDOUT" && /Greeting never received/i.test(attempt.message)) {
    outcome = "greeting timed out";
  } else if (attempt.code === "ENETUNREACH") {
    outcome = "network unreachable";
  } else if (attempt.code === "EHOSTUNREACH") {
    outcome = "host unreachable";
  } else if (attempt.code === "ETIMEDOUT") {
    outcome = after ? `timed out after ${after}` : "timed out";
  } else if (attempt.code === "ECONNREFUSED") {
    outcome = "refused";
  } else if (attempt.code === "ECONNRESET") {
    outcome = "reset";
  } else if (attempt.code === "ETLS") {
    outcome = "TLS handshake failed";
  } else {
    outcome = "connect failed";
  }
  return `${prefix}${host}:${attempt.port}${addr} ${outcome} (${attempt.code})`;
}

function formatRawAttemptList(host: string, attempts: readonly SmtpConnectAttempt[]): string {
  return attempts.map((attempt) => formatRawAttempt(host, attempt)).join("; ");
}

function formatSelfHostedSummary(host: string, attempts: readonly SmtpConnectAttempt[]): string {
  type Group = {
    family?: SmtpAddressFamily;
    code: string;
    greetingTimeout: boolean;
    durationLabel: string | null;
    ports: number[];
  };
  const groups: Group[] = [];
  const byKey = new Map<string, Group>();
  for (const attempt of attempts) {
    const greetingTimeout = attempt.code === "ETIMEDOUT" && /Greeting never received/i.test(attempt.message);
    const durationLabel = attempt.code === "ETIMEDOUT" && !greetingTimeout ? formatDuration(attempt.durationMs) : null;
    const key = `${attempt.family ?? "any"}:${attempt.code}:${greetingTimeout ? "g" : "c"}:${durationLabel ?? ""}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        family: attempt.family,
        code: attempt.code,
        greetingTimeout,
        durationLabel,
        ports: [],
      };
      byKey.set(key, group);
      groups.push(group);
    }
    if (!group.ports.includes(attempt.port)) {
      group.ports.push(attempt.port);
    }
  }

  return groups
    .map((group) => {
      const target = `${host}:${group.ports.join(", ")}`;
      const fam = familyLabel(group.family);
      const prefix = fam ? `${fam}: ` : "";
      if (group.greetingTimeout) {
        return `${prefix}SMTP greeting from ${target} timed out`;
      }
      if (group.code === "ENETUNREACH") {
        return `${prefix}network unreachable (${target})`;
      }
      if (group.code === "EHOSTUNREACH") {
        return `${prefix}host unreachable (${target})`;
      }
      if (group.code === "ETIMEDOUT") {
        const after = group.durationLabel ? ` after ${group.durationLabel}` : "";
        return `${prefix}connection to ${target} timed out${after} (outbound SMTP may be blocked by your network)`;
      }
      if (group.code === "ECONNREFUSED") {
        return `${prefix}connection to ${target} refused`;
      }
      if (group.code === "ECONNRESET") {
        return `${prefix}connection to ${target} reset`;
      }
      if (group.code === "ETLS") {
        return `${prefix}TLS handshake with ${target} failed`;
      }
      return `${prefix}connection to ${target} failed (${group.code})`;
    })
    .join("; ");
}

function allAttemptsTimedOutOrUnreachable(attempts: readonly SmtpConnectAttempt[]): boolean {
  return (
    attempts.length > 0 &&
    attempts.every(
      (attempt) => UNREACHABLE_OR_TIMEOUT_CODES.has(attempt.code) && !/Greeting never received/i.test(attempt.message),
    )
  );
}

/**
 * Wrap an SMTP failure in a plain, actionable, email-specific message:
 * - On connect-class failures, preserves every per-family/per-port attempt beneath
 *   a plain summary. On hosted installs where every attempt timed out or was
 *   unreachable, states plainly that mail ports are blocked on this hosting. On
 *   self-hosted installs, distinguishes unreachable routes, timeouts ("may be
 *   blocked by your network"), and refusals per address family and port.
 * - The original error rides along as `cause`.
 */
export function describeSmtpError(
  err: unknown,
  ctx: {
    host: string;
    port: number;
    user: string;
    triedStartTlsFallback?: boolean;
    fallbackError?: unknown;
    fallbackPort?: number;
    oauth?: boolean;
    hosted?: boolean;
  },
): Error {
  const raw = String((err as { message?: unknown })?.message ?? err);
  let message: string;
  if (isAuthError(err) && ctx.oauth) {
    message =
      `Email (SMTP) send failed: SMTP sign-in with the mailbox connection was refused for ${ctx.user} at ${ctx.host}. ` +
      "Check that the mailbox has Authenticated SMTP (SMTP AUTH) enabled in Exchange Online and that the connection is still authorised; reconnect it if needed. " +
      `(${raw})`;
  } else if (isAuthError(err)) {
    message =
      `Email (SMTP) send failed: SMTP authentication failed for ${ctx.user} at ${ctx.host}. ` +
      "Check the SMTP username and password; Gmail and Google Workspace require an app password, not the account password. " +
      `(${raw})`;
  } else if (isDnsError(err)) {
    message = `Email (SMTP) send failed: DNS lookup failed for ${ctx.host}. Check the SMTP host name in the email account settings. (${raw})`;
  } else if (isTlsCertError(err)) {
    message =
      `Email (SMTP) send failed: TLS negotiation with ${ctx.host}:${ctx.port} failed. ` +
      "Check the port/secure combination (465 expects implicit TLS, 587 expects STARTTLS) and the server's certificate. " +
      `(${raw})`;
  } else if (isConnectClassError(err)) {
    const primaryAttempts = extractConnectAttempts(err, ctx.port);
    const fallbackAttempts =
      ctx.fallbackError !== undefined ? extractConnectAttempts(ctx.fallbackError, ctx.fallbackPort ?? 587) : [];
    const attempts = [...primaryAttempts, ...fallbackAttempts];
    const hosted = ctx.hosted ?? isHostedInstall();
    const headline =
      hosted && allAttemptsTimedOutOrUnreachable(attempts)
        ? HOSTED_SMTP_BLOCKED_MESSAGE
        : `${formatSelfHostedSummary(ctx.host, attempts)}.`;
    const details = formatRawAttemptList(ctx.host, attempts);
    message = `Email (SMTP) send failed: ${headline}\nAttempts: ${details}`;
  } else {
    message = `Email (SMTP) send failed: Sending via ${ctx.host}:${ctx.port} failed. (${raw})`;
  }
  const wrapped = new Error(message);
  (wrapped as { cause?: unknown }).cause = err;
  return wrapped;
}

async function defaultLookup(host: string): Promise<SmtpLookupAddress[]> {
  return await dnsLookup(host, { all: true });
}

function connectTcpSocket(options: {
  host: string;
  port: number;
  family: SmtpAddressFamily;
  timeoutMs: number;
}): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({
      host: options.host,
      port: options.port,
      family: options.family,
      autoSelectFamily: false,
    });

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("connect", onConnect);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.on("error", () => {});
      socket.destroy();
      reject(err);
    };

    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.setKeepAlive(true);
      resolve(socket);
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const onClose = () => {
      fail(Object.assign(new Error(`connect ECONNRESET ${options.host}:${options.port}`), { code: "ECONNRESET" }));
    };

    const timer = setTimeout(() => {
      fail(
        Object.assign(new Error(`Connection timeout connecting to ${options.host}:${options.port}`), {
          code: "ETIMEDOUT",
        }),
      );
    }, options.timeoutMs);
    timer.unref?.();

    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

async function resolveCandidates(
  host: string,
  lookup: SmtpLookupFn,
): Promise<Array<{ address: string; family: SmtpAddressFamily }>> {
  const bare = stripIpBrackets(host.trim());
  const literalFamily = net.isIP(bare);
  if (literalFamily === 4 || literalFamily === 6) {
    return [{ address: bare, family: literalFamily }];
  }
  const resolved = await lookup(bare);
  const seen = new Set<string>();
  const candidates: Array<{ address: string; family: SmtpAddressFamily }> = [];
  for (const entry of resolved) {
    const address = stripIpBrackets(entry.address.trim());
    if (!address || seen.has(address)) continue;
    const detected = net.isIP(address);
    const family: SmtpAddressFamily | null =
      detected === 4 || detected === 6 ? detected : entry.family === 4 || entry.family === 6 ? entry.family : null;
    if (!family) continue;
    seen.add(address);
    candidates.push({ address, family });
  }
  if (candidates.length === 0) {
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${bare}`), { code: "ENOTFOUND" });
  }
  return candidates;
}

/**
 * Connect to `host:port` trying each resolved address in resolver order and
 * recording every failed attempt (address family, IP, port, code, elapsed time).
 * Skips redundant addresses of the same family after a host-wide ENETUNREACH or
 * per-family ETIMEDOUT so a blocked port does not multiply timeouts.
 */
async function connectWithAttemptRecord(params: {
  host: string;
  port: number;
  timeoutMs: number;
  lookup: SmtpLookupFn;
  connectSocket: SmtpConnectSocketFn;
  now: () => number;
}): Promise<net.Socket> {
  const candidates = await resolveCandidates(params.host, params.lookup);
  const attempts: SmtpConnectAttempt[] = [];
  const skipFamily = new Set<SmtpAddressFamily>();

  for (const candidate of candidates) {
    if (skipFamily.has(candidate.family)) continue;
    const startedAt = params.now();
    try {
      return await params.connectSocket({
        host: candidate.address,
        port: params.port,
        family: candidate.family,
        timeoutMs: params.timeoutMs,
      });
    } catch (err) {
      const durationMs = Math.max(0, params.now() - startedAt);
      const code = normaliseConnectCode(err);
      const message = String((err as { message?: unknown })?.message ?? err);
      attempts.push({
        family: candidate.family,
        address: candidate.address,
        port: params.port,
        code,
        message,
        durationMs,
      });
      if (code === "ENETUNREACH" || code === "ETIMEDOUT") {
        skipFamily.add(candidate.family);
      }
    }
  }

  throw new SmtpConnectError(params.host, params.port, attempts);
}

type CreateTransportFn = (options: SMTPTransport.Options) => Transporter<SMTPTransport.SentMessageInfo>;

/**
 * Build a nodemailer-backed transport for a resolved account.
 * Kept as a plain factory so tests can substitute a mock via sendEmail();
 * `deps` provides test seams for transport creation, DNS lookup, socket connect,
 * timeouts, and hosted-install detection.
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
  deps?: {
    createTransport?: CreateTransportFn;
    accessToken?: EmailAccessTokenProvider;
    lookup?: SmtpLookupFn;
    connectSocket?: SmtpConnectSocketFn;
    connectionTimeoutMs?: number;
    now?: () => number;
    hosted?: boolean;
  },
): SmtpTransport {
  const createTransport: CreateTransportFn =
    deps?.createTransport ?? ((options) => nodemailer.createTransport(options));
  const lookup = deps?.lookup ?? defaultLookup;
  const connectSocket = deps?.connectSocket ?? connectTcpSocket;
  const connectionTimeoutMs = deps?.connectionTimeoutMs ?? CONNECTION_TIMEOUT_MS;
  const now = deps?.now ?? Date.now;
  const smtp = account.outbound.smtp;
  if (!smtp) {
    throw new Error("Email (SMTP) send failed: SMTP settings are not configured for this account.");
  }
  const primaryHost = smtp.host;
  const primaryPort = smtp.port;
  const oauth = account.auth?.mode === "oauth2";
  const auth = oauth
    ? smtpOAuth2Auth(smtp.user, account.address, deps?.accessToken)
    : { user: smtp.user, pass: account.resolvedSecrets.outboundPass };
  const errorContext = { host: primaryHost, user: smtp.user, oauth, hosted: deps?.hosted };
  const getSocket: NonNullable<SMTPTransport.Options["getSocket"]> = (options, callback) => {
    const targetHost = options.host ?? primaryHost;
    const parsedPort = typeof options.port === "number" ? options.port : Number(options.port);
    const targetPort = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : primaryPort;
    const timeoutMs = options.connectionTimeout ?? connectionTimeoutMs;
    connectWithAttemptRecord({
      host: targetHost,
      port: targetPort,
      timeoutMs,
      lookup,
      connectSocket,
      now,
    }).then(
      (connection) => callback(null, { connection, secured: false }),
      (err: unknown) => callback(err instanceof Error ? err : new Error(String(err)), undefined),
    );
  };
  const baseOptions: SMTPTransport.Options = {
    host: primaryHost,
    auth,
    connectionTimeout: connectionTimeoutMs,
    greetingTimeout: GREETING_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
    getSocket,
  };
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
      if (
        usingFallback ||
        !fallbackEligible ||
        !isConnectClassError(err) ||
        isGreetingTimeout(err) ||
        isTlsCertError(err) ||
        isAuthError(err) ||
        isDnsError(err)
      ) {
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
        if (isConnectClassError(fallbackErr)) {
          throw describeSmtpError(err, {
            ...errorContext,
            port: primaryPort,
            triedStartTlsFallback: true,
            fallbackError: fallbackErr,
            fallbackPort: 587,
          });
        }
        throw describeSmtpError(fallbackErr, {
          ...errorContext,
          port: 587,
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
