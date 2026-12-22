import { truncateUtf16Safe } from "../../utils.js";

const LOG_HEADER_MAX_LEN = 300;
// A user agent is the longest header the connection lines carry; a browser's
// runs to about 150 characters, so this keeps it whole while capping a hostile one.
const LOG_USER_AGENT_MAX_LEN = 160;
const LOG_HEADER_FORMAT_REGEX = /\p{Cf}/gu;

function replaceControlChars(value: string): string {
  let cleaned = "";
  for (const char of value) {
    const codePoint = char.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f))) {
      cleaned += " ";
      continue;
    }
    cleaned += char;
  }
  return cleaned;
}

/** One header or client-supplied value made safe for a single log line: no control or format characters, bounded. */
export function sanitizeLogValue(value: string | undefined, maxLen = LOG_HEADER_MAX_LEN): string | undefined {
  if (!value) {
    return undefined;
  }
  const cleaned = replaceControlChars(value).replace(LOG_HEADER_FORMAT_REGEX, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return undefined;
  }
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return truncateUtf16Safe(cleaned, maxLen);
}

/**
 * What the connect and close lines say about who is on a connection. Only
 * identifiers the client declared or the gateway assigned: never an address,
 * a token or anything from the auth block.
 */
export type WsClientLogFields = {
  connId: string;
  /** Webchat clients keep the `webchat connected` / `webchat disconnected` wording these lines had before. */
  webchat: boolean;
  clientId?: string;
  displayName?: string;
  mode?: string;
  version?: string;
  platform?: string;
  role?: string;
  deviceId?: string;
  userAgent?: string;
  origin?: string;
};

function quoteIfSpaced(value: string): string {
  return /\s/.test(value) ? JSON.stringify(value) : value;
}

function describeClient(fields: WsClientLogFields): string {
  const ua = sanitizeLogValue(fields.userAgent, LOG_USER_AGENT_MAX_LEN);
  const origin = sanitizeLogValue(fields.origin);
  const name = sanitizeLogValue(fields.displayName, 64);
  const parts = [
    `client=${sanitizeLogValue(fields.clientId, 64) ?? "?"}`,
    `mode=${sanitizeLogValue(fields.mode, 32) ?? "?"}`,
    `v=${sanitizeLogValue(fields.version, 64) ?? "?"}`,
    `platform=${sanitizeLogValue(fields.platform, 64) ?? "n/a"}`,
    `role=${sanitizeLogValue(fields.role, 32) ?? "n/a"}`,
    `device=${sanitizeLogValue(fields.deviceId, 128) ?? "none"}`,
  ];
  if (name) {
    parts.push(`name=${quoteIfSpaced(name)}`);
  }
  parts.push(`origin=${origin ? quoteIfSpaced(origin) : "n/a"}`);
  parts.push(`ua=${ua ? JSON.stringify(ua) : "n/a"}`);
  return parts.join(" ");
}

/** The one line a connection writes when its handshake succeeds. */
export function formatWsClientConnectedLine(fields: WsClientLogFields): string {
  const head = fields.webchat ? "webchat connected" : "client connected";
  return `${head} conn=${fields.connId} ${describeClient(fields)}`;
}

/** The one line a connected client writes when its socket closes. */
export function formatWsClientClosedLine(
  fields: WsClientLogFields & { code: number | undefined; reason?: string; durationMs: number; cause?: string },
): string {
  const reason = sanitizeLogValue(fields.reason) ?? "n/a";
  const head = fields.webchat ? "webchat disconnected" : "client disconnected";
  const cause = sanitizeLogValue(fields.cause, 64);
  // `code= reason= conn=` stay first and unquoted, as the webchat line always wrote them.
  return `${head} code=${fields.code ?? "n/a"} reason=${reason} conn=${fields.connId} durationMs=${fields.durationMs}${cause ? ` cause=${cause}` : ""} ${describeClient(fields)}`;
}
