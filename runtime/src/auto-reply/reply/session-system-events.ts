import type { PlayerOneConfig } from "../../config/config.js";
import { buildChannelSummary } from "../../infra/channel-summary.js";
import type { SystemEventOriginClass } from "../../infra/system-event-origin.js";
import { drainSystemEventEntries, type SystemEvent, type SystemEventRunAuthority } from "../../infra/system-events.js";
import { sessionSettingsSlot } from "../../sessions/settings-change.js";
import type { InboundSystemEntry } from "../../sessions/system-entry.js";
import { formatEnvelopeZonedTime, resolveEnvelopeFormatOptions } from "../envelope.js";

/**
 * A queued event as the web chat shows it, beside the turn it was drained
 * into: when it happened and what happened, never inside the person's bubble.
 */
export type SystemEventsEntryEvent = { at: number; text: string };

/**
 * Whether an event's own marker already shows it in the chat. A model switch
 * and an effort change are drawn as dividers from the transcript's
 * `model_change` and `thinking_level_change` records, so their queued events
 * (keyed `model:<ref>` and `mode:thinking` by `sessions/settings-change.ts`)
 * reach the model only.
 */
function isShownByItsOwnMarker(contextKey: string | null | undefined): boolean {
  return typeof contextKey === "string" && (contextKey.startsWith("model:") || contextKey === "mode:thinking");
}

/**
 * Drain queued system events once, as the typed entry written just before the
 * turn: `text` is the `System:` block the model reads, `data.events` the
 * events the web chat shows as lines of their own. Undefined when there is
 * nothing to tell.
 */
export async function drainSystemEventsEntry(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  isMainSession: boolean;
  isNewSession: boolean;
  runAuthority?: SystemEventRunAuthority;
  originClass?: SystemEventOriginClass;
  where?: (event: SystemEvent) => boolean;
}): Promise<InboundSystemEntry | undefined> {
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

  const systemLines: Array<{ text: string; untrusted: boolean }> = [];
  const shown: SystemEventsEntryEvent[] = [];
  const queued = drainSystemEventEntries(params.sessionKey, {
    runAuthority: params.runAuthority,
    originClass: params.originClass,
    ...(params.where ? { where: params.where } : {}),
  });
  // A setting changed several times before this turn: the model reads only its
  // newest change, the chat shows each. Earlier turns' notices stay in the
  // model's history, which is never cut (agents/system-message-context.ts).
  const newestOfSetting = new Map<string, number>();
  queued.forEach((event, index) => {
    const slot = sessionSettingsSlot(event.contextKey);
    if (slot) {
      newestOfSetting.set(slot, index);
    }
  });
  queued.forEach((event, index) => {
    const compacted = compactSystemEvent(event.text);
    if (!compacted) {
      return;
    }
    if (!isShownByItsOwnMarker(event.contextKey)) {
      shown.push({ at: event.ts, text: compacted });
    }
    const slot = sessionSettingsSlot(event.contextKey);
    if (slot === undefined || newestOfSetting.get(slot) === index) {
      const untrusted = event.origin !== undefined && event.origin !== "operator";
      systemLines.push({
        text: `[${formatSystemEventTimestamp(event.ts)}] ${compacted}`,
        untrusted,
      });
    }
  });
  if (params.isMainSession && params.isNewSession && params.originClass !== "outside") {
    const summary = await buildChannelSummary(params.cfg);
    if (summary.length > 0) {
      systemLines.unshift(...summary.map((line) => ({ text: line, untrusted: false })));
    }
  }
  if (systemLines.length === 0) {
    return undefined;
  }

  // Format gateway-originated events as trusted System: lines for the model.
  // Any event carrying a non-operator origin (e.g. a software caller's `wake`,
  // origin "api") is rendered as "System (untrusted):" — the same prefix
  // inbound sanitization uses — so outside words never enter an owner turn
  // with the gateway's trust. Each sub-line of a multi-line event gets its own
  // prefix so continuation lines can't be mistaken for anyone's words.
  const text = systemLines
    .flatMap((entry) => {
      const prefix = entry.untrusted ? "System (untrusted):" : "System:";
      return entry.text.split("\n").map((subline) => `${prefix} ${subline}`);
    })
    .join("\n");
  return { type: "system-events", text, data: { events: shown }, idempotencyKey: "system-events" };
}

/** Drain queued system events, format as `System:` lines, return the block (or undefined). */
export async function drainFormattedSystemEvents(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  isMainSession: boolean;
  isNewSession: boolean;
  runAuthority?: SystemEventRunAuthority;
  originClass?: SystemEventOriginClass;
  where?: (event: SystemEvent) => boolean;
}): Promise<string | undefined> {
  return (await drainSystemEventsEntry(params))?.text;
}
