import type { EasyConfig } from "../../config/config.js";
import { buildChannelSummary } from "../../infra/channel-summary.js";
import { drainSystemEventEntries, type SystemEventRunAuthority } from "../../infra/system-events.js";
import type { InboundSystemEntry } from "../../sessions/system-entry.js";
import { formatEnvelopeZonedTime, resolveEnvelopeFormatOptions } from "../envelope.js";

/** Drain queued system events, format as `System:` lines, return the block (or undefined). */
export async function drainFormattedSystemEvents(params: {
  cfg: EasyConfig;
  sessionKey: string;
  isMainSession: boolean;
  isNewSession: boolean;
  runAuthority?: SystemEventRunAuthority;
}): Promise<string | undefined> {
  const compactSystemEvent = (line: string): string | null => {
    const trimmed = line.trim();
    if (!trimmed) {
      return null;
    }
    const lower = trimmed.toLowerCase();
    if (lower.includes("reason periodic")) {
      return null;
    }
    // Filter out the actual heartbeat prompt, but not cron jobs that mention "heartbeat".
    // The heartbeat prompt starts with "Read HEARTBEAT.md" - cron payloads won't match this.
    if (lower.startsWith("read heartbeat.md")) {
      return null;
    }
    if (lower.includes("heartbeat poll") || lower.includes("heartbeat wake")) {
      return null;
    }
    if (trimmed.startsWith("Node:")) {
      return trimmed.replace(/ · last input [^·]+/i, "").trim();
    }
    return trimmed;
  };

  // Printed like an inbound envelope: the operator's zone for their own
  // agent, else UTC, never the host's (`resolveEnvelopeFormatOptions`).
  const envelope = resolveEnvelopeFormatOptions(params.cfg, { sessionKey: params.sessionKey });
  const formatSystemEventTimestamp = (ts: number) => {
    const date = new Date(ts);
    if (Number.isNaN(date.getTime())) {
      return "unknown-time";
    }
    return formatEnvelopeZonedTime(date, envelope, { displaySeconds: true }) ?? "unknown-time";
  };

  const systemLines: string[] = [];
  const queued = drainSystemEventEntries(params.sessionKey, {
    runAuthority: params.runAuthority,
  });
  systemLines.push(
    ...queued
      .map((event) => {
        const compacted = compactSystemEvent(event.text);
        if (!compacted) {
          return null;
        }
        return `[${formatSystemEventTimestamp(event.ts)}] ${compacted}`;
      })
      .filter((v): v is string => Boolean(v)),
  );
  if (params.isMainSession && params.isNewSession) {
    const summary = await buildChannelSummary(params.cfg);
    if (summary.length > 0) {
      systemLines.unshift(...summary);
    }
  }
  if (systemLines.length === 0) {
    return undefined;
  }

  // Format events as trusted System: lines for the message timeline.
  // Inbound sanitization rewrites any user-supplied "System:" to "System (untrusted):",
  // so these gateway-originated lines are distinguishable by the model.
  // Each sub-line of a multi-line event gets its own System: prefix so continuation
  // lines can't be mistaken for user content.
  return systemLines.flatMap((line) => line.split("\n").map((subline) => `System: ${subline}`)).join("\n");
}

/**
 * The drained block as the typed entry written immediately before the turn.
 * The events are the runtime's, never the sender's: prefixed to the message,
 * the transcript stored them as the sender's words and the web chat drew the
 * whole message as a system card showing only the first event.
 */
export function buildSystemEventsEntry(block: string | undefined): InboundSystemEntry | undefined {
  if (!block) {
    return undefined;
  }
  return { type: "system-events", text: block, idempotencyKey: "system-events" };
}
