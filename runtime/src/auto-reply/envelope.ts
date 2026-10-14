import { operatorTimeZoneForTurn } from "../agents/prompt/operator-section.js";
import { normalizeChatType } from "../channels/chat-type.js";
import { resolveSenderLabel, type SenderLabelParams } from "../channels/sender-label.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  type FormatTimestampOptions,
  formatUtcTimestamp,
  formatZonedTimestamp,
  resolveTimezone,
} from "../infra/format-time/format-datetime.ts";
import { formatTimeAgo } from "../infra/format-time/format-relative.ts";

export type AgentEnvelopeParams = {
  channel: string;
  from?: string;
  timestamp?: number | Date;
  host?: string;
  ip?: string;
  body: string;
  previousTimestamp?: number | Date;
  envelope?: EnvelopeFormatOptions;
};

export type EnvelopeFormatOptions = {
  /**
   * The zone the timestamp is printed in: an IANA zone, else UTC. Filled by
   * `resolveEnvelopeFormatOptions` from the turn; anything that is not a zone
   * this runtime knows ("local", "user", unset) prints UTC, never the host's.
   */
  timezone?: string;
  /**
   * Include absolute timestamps in the envelope (default: true).
   */
  includeTimestamp?: boolean;
  /**
   * Include elapsed time suffix when previousTimestamp is provided (default: true).
   */
  includeElapsed?: boolean;
};

/** The turn an inbound message is routed to: its agent and session key. */
export type EnvelopeTurn = { agentId?: string; sessionKey?: string };

type NormalizedEnvelopeOptions = {
  timezone?: string;
  includeTimestamp: boolean;
  includeElapsed: boolean;
};

type ResolvedEnvelopeTimezone = { mode: "utc" } | { mode: "iana"; timeZone: string };

function sanitizeEnvelopeHeaderPart(value: string): string {
  // Header parts are metadata and must not be able to break the bracketed prefix.
  // Keep ASCII; collapse newlines/whitespace; neutralize brackets.
  return value
    .replace(/\r\n|\r|\n/g, " ")
    .replaceAll("[", "(")
    .replaceAll("]", ")")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The envelope options for a message routed to `turn`. The timestamp is in
 * the zone every time the model reads is in (`operatorTimeZoneForTurn`): the
 * operator's for their own agents; UTC for a sandboxed agent, a chat another
 * instance started, and a caller that names no turn. Never the host's, which
 * is where the machine runs, usually a cloud region, not where the operator
 * is (operator, 2026-09-23). `agents.defaults.envelopeTimezone: "utc"` pins
 * UTC for every turn; its other values follow the same rule.
 */
export function resolveEnvelopeFormatOptions(cfg?: PlayerOneConfig, turn?: EnvelopeTurn): EnvelopeFormatOptions {
  const defaults = cfg?.agents?.defaults;
  const pinnedUtc = isUtcName(defaults?.envelopeTimezone);
  return {
    timezone: (turn && !pinnedUtc ? operatorTimeZoneForTurn(turn) : undefined) ?? "utc",
    includeTimestamp: defaults?.envelopeTimestamp !== "off",
    includeElapsed: defaults?.envelopeElapsed !== "off",
  };
}

function isUtcName(value: string | undefined): boolean {
  const lowered = value?.trim().toLowerCase();
  return lowered === "utc" || lowered === "gmt";
}

function normalizeEnvelopeOptions(options?: EnvelopeFormatOptions): NormalizedEnvelopeOptions {
  return {
    timezone: options?.timezone,
    includeTimestamp: options?.includeTimestamp !== false,
    includeElapsed: options?.includeElapsed !== false,
  };
}

function resolveEnvelopeTimezone(timezone: string | undefined): ResolvedEnvelopeTimezone {
  const trimmed = timezone?.trim();
  const explicit = trimmed && !isUtcName(trimmed) ? resolveTimezone(trimmed) : undefined;
  return explicit ? { mode: "iana", timeZone: explicit } : { mode: "utc" };
}

/**
 * `date` in the envelope's zone, the zone named: `2025-01-02T03:04Z` in UTC,
 * `2025-01-02 16:04 GMT+13` elsewhere. Undefined when Intl cannot format it.
 */
export function formatEnvelopeZonedTime(
  date: Date,
  options?: EnvelopeFormatOptions,
  format?: FormatTimestampOptions,
): string | undefined {
  const zone = resolveEnvelopeTimezone(options?.timezone);
  return zone.mode === "utc"
    ? formatUtcTimestamp(date, format)
    : formatZonedTimestamp(date, { ...format, timeZone: zone.timeZone });
}

export function formatEnvelopeTimestamp(
  ts: number | Date | undefined,
  options?: EnvelopeFormatOptions,
): string | undefined {
  if (!ts) {
    return undefined;
  }
  const resolved = normalizeEnvelopeOptions(options);
  if (!resolved.includeTimestamp) {
    return undefined;
  }
  const date = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  const zone = resolveEnvelopeTimezone(resolved.timezone);
  // Include a weekday prefix so models do not need to derive DOW from the date
  // (small models are notoriously unreliable at that).
  const weekday = (() => {
    try {
      return new Intl.DateTimeFormat("en-US", {
        timeZone: zone.mode === "utc" ? "UTC" : zone.timeZone,
        weekday: "short",
      }).format(date);
    } catch {
      return undefined;
    }
  })();

  const formatted = formatEnvelopeZonedTime(date, resolved);
  if (!formatted) {
    return undefined;
  }
  return weekday ? `${weekday} ${formatted}` : formatted;
}

export function formatAgentEnvelope(params: AgentEnvelopeParams): string {
  const channel = sanitizeEnvelopeHeaderPart(params.channel?.trim() || "Channel");
  const parts: string[] = [channel];
  const resolved = normalizeEnvelopeOptions(params.envelope);
  let elapsed: string | undefined;
  if (resolved.includeElapsed && params.timestamp && params.previousTimestamp) {
    const currentMs = params.timestamp instanceof Date ? params.timestamp.getTime() : params.timestamp;
    const previousMs =
      params.previousTimestamp instanceof Date ? params.previousTimestamp.getTime() : params.previousTimestamp;
    const elapsedMs = currentMs - previousMs;
    elapsed = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? formatTimeAgo(elapsedMs, { suffix: false }) : undefined;
  }
  if (params.from?.trim()) {
    const from = sanitizeEnvelopeHeaderPart(params.from.trim());
    parts.push(elapsed ? `${from} +${elapsed}` : from);
  } else if (elapsed) {
    parts.push(`+${elapsed}`);
  }
  if (params.host?.trim()) {
    parts.push(sanitizeEnvelopeHeaderPart(params.host.trim()));
  }
  if (params.ip?.trim()) {
    parts.push(sanitizeEnvelopeHeaderPart(params.ip.trim()));
  }
  const ts = formatEnvelopeTimestamp(params.timestamp, resolved);
  if (ts) {
    parts.push(ts);
  }
  const header = `[${parts.join(" ")}]`;
  return `${header} ${params.body}`;
}

export function formatInboundEnvelope(params: {
  channel: string;
  from: string;
  body: string;
  timestamp?: number | Date;
  chatType?: string;
  senderLabel?: string;
  sender?: SenderLabelParams;
  previousTimestamp?: number | Date;
  envelope?: EnvelopeFormatOptions;
  fromMe?: boolean;
}): string {
  const chatType = normalizeChatType(params.chatType);
  const isDirect = !chatType || chatType === "direct";
  const resolvedSenderRaw = params.senderLabel?.trim() || resolveSenderLabel(params.sender ?? {});
  const resolvedSender = resolvedSenderRaw ? sanitizeEnvelopeHeaderPart(resolvedSenderRaw) : "";
  const body =
    isDirect && params.fromMe
      ? `(self): ${params.body}`
      : !isDirect && resolvedSender
        ? `${resolvedSender}: ${params.body}`
        : params.body;
  return formatAgentEnvelope({
    channel: params.channel,
    from: params.from,
    timestamp: params.timestamp,
    previousTimestamp: params.previousTimestamp,
    envelope: params.envelope,
    body,
  });
}

export function formatInboundFromLabel(params: {
  isGroup: boolean;
  groupLabel?: string;
  groupId?: string;
  directLabel: string;
  directId?: string;
  groupFallback?: string;
}): string {
  // Keep envelope headers compact: group labels include id, DMs only add id when it differs.
  if (params.isGroup) {
    const label = params.groupLabel?.trim() || params.groupFallback || "Group";
    const id = params.groupId?.trim();
    return id ? `${label} id:${id}` : label;
  }

  const directLabel = params.directLabel.trim();
  const directId = params.directId?.trim();
  if (!directId || directId === directLabel) {
    return directLabel;
  }
  return `${directLabel} id:${directId}`;
}

export function formatThreadStarterEnvelope(params: {
  channel: string;
  author?: string;
  timestamp?: number | Date;
  body: string;
  envelope?: EnvelopeFormatOptions;
}): string {
  return formatAgentEnvelope({
    channel: params.channel,
    from: params.author,
    timestamp: params.timestamp,
    envelope: params.envelope,
    body: params.body,
  });
}
