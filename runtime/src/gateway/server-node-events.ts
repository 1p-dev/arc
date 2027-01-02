import { createHash, randomUUID } from "node:crypto";
import { isAuthorizedSessionAgent } from "../agents/session-agent-authority.js";
import { deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";
import { maskStoredSecretsInOutput } from "../agents/tool-result-mask/output.js";
import { parseSidekickCdpEventPayload } from "../browser/cdp-relay/contract.js";
import { deliverCdpRelayEventForNode, failCdpRelayEndpointForNode } from "../browser/cdp-relay/registry.js";
import { normalizeChannelId } from "../channels/plugins/index.js";
import { createOutboundSendDeps } from "../cli/outbound-send-deps.js";
import { agentCommandFromIngress } from "../commands/agent.js";
import { loadConfig } from "../config/config.js";
import { CURRENT_PLAYER_ONE_SESSION_VERSION, updateSessionStoreKeys } from "../config/sessions.js";
import {
  resolveAgentIdFromSessionKey,
  resolveAgentMainSessionKey,
  resolveMainSessionKey,
} from "../config/sessions/main-session.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { renderExecApprovalCommandText } from "../infra/exec-approval-command-display.js";
import { deliverNodeProcessStreamEvent } from "../infra/node-process-streams.js";
import { holdNodeRunReport } from "../infra/node-run-reports.js";
import { deliverNodeShellExit, deliverNodeShellOutput } from "../infra/node-shell-runs.js";
import { deliverOutboundPayloads } from "../infra/outbound/deliver.js";
import { buildOutboundSessionContext } from "../infra/outbound/session-context.js";
import { resolveOutboundTarget } from "../infra/outbound/targets.js";
import { registerApnsRegistration } from "../infra/push-apns.js";
import {
  SIDEKICK_CDP_EVENT,
  SIDEKICK_DEFAULT_SURFACE,
  readSidekickSurfaceFromCaps,
  type SidekickSurface,
} from "../infra/sidekick-contract.js";
import {
  parseSidekickMode,
  parseSidekickTools,
  readSidekickModeFromCaps,
  readSidekickToolsFromCaps,
  sidekickToolList,
  sameSidekickTools,
  withSidekickAccessCaps,
  type SidekickMode,
  type SidekickSurfaceTool,
} from "../infra/sidekick-mode.js";
import {
  SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
  SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT,
  SIDEKICK_PROCESS_STREAM_RELAY_EVENT,
  SIDEKICK_STREAM_UNKNOWN,
} from "../infra/sidekick-process-stream.js";
import { isValidAgentId, normalizeAgentId, normalizeMainKey } from "../routing/session-key.js";
import { defaultRuntime } from "../runtime.js";
import { parseMessageWithAttachments } from "./chat-attachments.js";
import { normalizeRpcAttachmentsToChatAttachments } from "./server-methods/attachment-normalize.js";
import type { NodeEvent, NodeEventContext, NodeEventOutcome } from "./server-node-events-types.js";
import {
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  resolveGatewaySessionStoreTarget,
} from "./session-utils.js";
import { announceSidekickModeChange } from "./sidekick-mode-entry.js";
import { formatForLog } from "./ws-log.js";

const MAX_EXEC_EVENT_OUTPUT_CHARS = 180;
const MAX_NOTIFICATION_EVENT_TEXT_CHARS = 120;
const VOICE_TRANSCRIPT_DEDUPE_WINDOW_MS = 1500;
const MAX_RECENT_VOICE_TRANSCRIPTS = 200;

const recentVoiceTranscripts = new Map<string, { fingerprint: string; ts: number }>();

/**
 * A node exec event's command line, rendered for a surface that keeps it (#682).
 *
 * `renderExecApprovalCommandText` is the same function the approval record is
 * built with, so the `[#hash]` here and the one on the "Command approval
 * requested" entry name the same command: on the node-host path the node's
 * `commandText` and the plan's `commandText` are both `formatExecCommand` over
 * the same argv.
 */
function renderNodeExecCommand(command: string): string {
  return command ? renderExecApprovalCommandText(command) : "";
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeFiniteInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

function resolveVoiceTranscriptFingerprint(obj: Record<string, unknown>, text: string): string {
  const eventId =
    normalizeNonEmptyString(obj.eventId) ??
    normalizeNonEmptyString(obj.providerEventId) ??
    normalizeNonEmptyString(obj.transcriptId);
  if (eventId) {
    return `event:${eventId}`;
  }

  const callId = normalizeNonEmptyString(obj.providerCallId) ?? normalizeNonEmptyString(obj.callId);
  const sequence = normalizeFiniteInteger(obj.sequence) ?? normalizeFiniteInteger(obj.seq);
  if (callId && sequence !== null) {
    return `call-seq:${callId}:${sequence}`;
  }

  const eventTimestamp =
    normalizeFiniteInteger(obj.timestamp) ??
    normalizeFiniteInteger(obj.ts) ??
    normalizeFiniteInteger(obj.eventTimestamp);
  if (callId && eventTimestamp !== null) {
    return `call-ts:${callId}:${eventTimestamp}`;
  }

  if (eventTimestamp !== null) {
    return `timestamp:${eventTimestamp}|text:${text}`;
  }

  return `text:${text}`;
}

function shouldDropDuplicateVoiceTranscript(params: { sessionKey: string; fingerprint: string; now: number }): boolean {
  const previous = recentVoiceTranscripts.get(params.sessionKey);
  if (
    previous &&
    previous.fingerprint === params.fingerprint &&
    params.now - previous.ts <= VOICE_TRANSCRIPT_DEDUPE_WINDOW_MS
  ) {
    return true;
  }
  recentVoiceTranscripts.set(params.sessionKey, {
    fingerprint: params.fingerprint,
    ts: params.now,
  });

  if (recentVoiceTranscripts.size > MAX_RECENT_VOICE_TRANSCRIPTS) {
    const cutoff = params.now - VOICE_TRANSCRIPT_DEDUPE_WINDOW_MS * 2;
    for (const [key, value] of recentVoiceTranscripts) {
      if (value.ts < cutoff) {
        recentVoiceTranscripts.delete(key);
      }
      if (recentVoiceTranscripts.size <= MAX_RECENT_VOICE_TRANSCRIPTS) {
        break;
      }
    }
    while (recentVoiceTranscripts.size > MAX_RECENT_VOICE_TRANSCRIPTS) {
      const oldestKey = recentVoiceTranscripts.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      recentVoiceTranscripts.delete(oldestKey);
    }
  }

  return false;
}

function compactExecEventOutput(raw: string) {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  if (normalized.length <= MAX_EXEC_EVENT_OUTPUT_CHARS) {
    return normalized;
  }
  const safe = Math.max(1, MAX_EXEC_EVENT_OUTPUT_CHARS - 1);
  return `${normalized.slice(0, safe)}…`;
}

function compactNotificationEventText(raw: string) {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  if (normalized.length <= MAX_NOTIFICATION_EVENT_TEXT_CHARS) {
    return normalized;
  }
  const safe = Math.max(1, MAX_NOTIFICATION_EVENT_TEXT_CHARS - 1);
  return `${normalized.slice(0, safe)}…`;
}

type LoadedSessionEntry = ReturnType<typeof loadSessionEntry>;

async function touchSessionStore(params: {
  cfg: ReturnType<typeof loadConfig>;
  sessionKey: string;
  storePath: LoadedSessionEntry["storePath"];
  canonicalKey: LoadedSessionEntry["canonicalKey"];
  entry: LoadedSessionEntry["entry"];
  sessionId: string;
  now: number;
}) {
  const { storePath } = params;
  if (!storePath) {
    return undefined;
  }
  // Bounded, not whole-map (#735). The mutator touches the canonical key and the
  // legacy spellings `migrateAndPruneGatewaySessionStoreKey` prunes, so it stays
  // a multi-key write -- narrowing it to one entry would drop the prune -- but
  // the keys it can touch are resolved first and only those are read.
  const migrationTarget = resolveGatewaySessionStoreTarget({
    cfg: params.cfg,
    key: params.sessionKey,
  });
  return await updateSessionStoreKeys({
    storePath,
    caller: "gateway:node-events",
    sessionKeys: migrationTarget.storeKeys,
    mutate: (store) => {
      const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
        cfg: params.cfg,
        key: params.sessionKey,
        store,
      });
      const persisted = store[primaryKey];
      if (!persisted && params.entry) {
        return undefined;
      }
      if (persisted?.sessionId && persisted.sessionId !== params.sessionId) {
        return persisted;
      }
      const current = persisted ?? params.entry;
      const next = {
        ...current,
        sessionId: params.sessionId,
        playerOneSessionVersion: current ? current.playerOneSessionVersion : CURRENT_PLAYER_ONE_SESSION_VERSION,
        updatedAt: params.now,
      };
      store[primaryKey] = next;
      return next;
    },
  });
}

async function touchSessionStoreSafely(params: {
  ctx: NodeEventContext;
  cfg: ReturnType<typeof loadConfig>;
  sessionKey: string;
  storePath: LoadedSessionEntry["storePath"];
  canonicalKey: LoadedSessionEntry["canonicalKey"];
  entry: LoadedSessionEntry["entry"];
  sessionId: string;
  now: number;
}) {
  try {
    return await touchSessionStore({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
      canonicalKey: params.canonicalKey,
      entry: params.entry,
      sessionId: params.sessionId,
      now: params.now,
    });
  } catch (err) {
    params.ctx.logGateway.warn("voice session-store update failed: " + formatForLog(err));
    return undefined;
  }
}

function parseSessionKeyFromPayloadJSON(payloadJSON: string): string | null {
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJSON) as unknown;
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const obj = payload as Record<string, unknown>;
  const sessionKey = typeof obj.sessionKey === "string" ? obj.sessionKey.trim() : "";
  return sessionKey.length > 0 ? sessionKey : null;
}

function parsePayloadObject(payloadJSON?: string | null): Record<string, unknown> | null {
  if (!payloadJSON) {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJSON) as unknown;
  } catch {
    return null;
  }
  return typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : null;
}

async function sendReceiptAck(params: {
  cfg: ReturnType<typeof loadConfig>;
  deps: NodeEventContext["deps"];
  sessionKey: string;
  channel: string;
  to: string;
  text: string;
}) {
  const resolved = resolveOutboundTarget({
    channel: params.channel,
    to: params.to,
    cfg: params.cfg,
    mode: "explicit",
  });
  if (!resolved.ok) {
    throw new Error(String(resolved.error));
  }
  const session = buildOutboundSessionContext({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
  });
  await deliverOutboundPayloads({
    cfg: params.cfg,
    channel: params.channel,
    to: resolved.to,
    payloads: [{ text: params.text }],
    session,
    bestEffort: true,
    deps: createOutboundSendDeps(params.deps),
  });
}

/** One `place.event` from a Sidekick phone, as it reads. */
type PlaceEvent = {
  id: string;
  placeId: string;
  name: string;
  event: "arrived" | "left";
  at: string;
  radiusMeters?: number;
  agentId?: string;
  sessionKey?: string;
};

const MAX_PLACE_NAME_CHARS = 80;
// What place_watch takes (nodes-tool radiusMeters): a phone that reports outside it is not reporting a watched place.
const MIN_PLACE_RADIUS_M = 100;
const MAX_PLACE_RADIUS_M = 5000;
const PHONE_PLATFORMS = new Set(["ios", "android"]);

/** A place's name as one plain line: it is read into the agent's turn, so no newline or control character starts a line of its own. */
function placeName(raw: unknown): string | undefined {
  const text = normalizeNonEmptyString(raw);
  if (!text) {
    return undefined;
  }
  const oneLine = Array.from(text, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 ? " " : ch;
  }).join("");
  const name = oneLine.replace(/\s+/g, " ").trim().slice(0, MAX_PLACE_NAME_CHARS);
  return name || undefined;
}

function parsePlaceEvent(obj: Record<string, unknown>): PlaceEvent | null {
  const id = normalizeNonEmptyString(obj.id);
  const placeId = normalizeNonEmptyString(obj.placeId);
  const name = placeName(obj.name);
  const event = normalizeNonEmptyString(obj.event)?.toLowerCase();
  if (!id || !placeId || !name || (event !== "arrived" && event !== "left")) {
    return null;
  }
  const atRaw = normalizeNonEmptyString(obj.at);
  const atMs = atRaw ? Date.parse(atRaw) : Number.NaN;
  const radius =
    typeof obj.radiusMeters === "number" && Number.isFinite(obj.radiusMeters) && obj.radiusMeters > 0
      ? Math.min(Math.max(obj.radiusMeters, MIN_PLACE_RADIUS_M), MAX_PLACE_RADIUS_M)
      : undefined;
  return {
    id,
    placeId,
    name,
    event,
    at: new Date(Number.isNaN(atMs) ? Date.now() : atMs).toISOString(),
    ...(radius !== undefined ? { radiusMeters: Math.round(radius) } : {}),
    ...(normalizeNonEmptyString(obj.agentId) ? { agentId: normalizeNonEmptyString(obj.agentId) ?? undefined } : {}),
    ...(normalizeNonEmptyString(obj.sessionKey)
      ? { sessionKey: normalizeNonEmptyString(obj.sessionKey) ?? undefined }
      : {}),
  };
}

/**
 * Where a place event goes: the chat that asked the phone to watch the place, when it is a chat this instance has
 * and an agent may use (and belongs to the agent the event names, if it names one); else that agent's main chat;
 * else, when the event names no agent at all, the default agent's main chat; else nowhere.
 */
function resolvePlaceEventSession(cfg: ReturnType<typeof loadConfig>, place: PlaceEvent): string | null {
  if (place.sessionKey) {
    const { entry, canonicalKey } = loadSessionEntry(place.sessionKey);
    const sameAgent = !place.agentId || resolveAgentIdFromSessionKey(canonicalKey) === normalizeAgentId(place.agentId);
    if (entry && sameAgent && isAuthorizedSessionAgent({ cfg, sessionKey: canonicalKey, entry })) {
      return canonicalKey;
    }
  }
  if (place.agentId) {
    if (!isValidAgentId(place.agentId)) {
      return null;
    }
    const main = resolveAgentMainSessionKey({ cfg, agentId: normalizeAgentId(place.agentId) });
    const { entry, canonicalKey } = loadSessionEntry(main);
    return isAuthorizedSessionAgent({ cfg, sessionKey: canonicalKey, entry }) ? canonicalKey : null;
  }
  const { entry, canonicalKey } = loadSessionEntry(resolveMainSessionKey(cfg));
  return isAuthorizedSessionAgent({ cfg, sessionKey: canonicalKey, entry }) ? canonicalKey : null;
}

function placeEventText(place: PlaceEvent): string {
  const what = place.event === "arrived" ? "arrived at" : "left";
  const around = place.radiusMeters !== undefined ? `, within ${place.radiusMeters} m` : "";
  return `The person ${what} ${place.name} (a place you asked their phone to watch${around}) at ${place.at}.`;
}

export const handleNodeEvent = async (
  ctx: NodeEventContext,
  nodeId: string,
  evt: NodeEvent,
): Promise<NodeEventOutcome | undefined> => {
  switch (evt.event) {
    case "voice.transcript": {
      const obj = parsePayloadObject(evt.payloadJSON);
      if (!obj) {
        return;
      }
      const text = typeof obj.text === "string" ? obj.text.trim() : "";
      if (!text) {
        return;
      }
      if (text.length > 20_000) {
        return;
      }
      const sessionKeyRaw = typeof obj.sessionKey === "string" ? obj.sessionKey.trim() : "";
      const cfg = loadConfig();
      const rawMainKey = normalizeMainKey(cfg.session?.mainKey);
      const sessionKey = sessionKeyRaw.length > 0 ? sessionKeyRaw : rawMainKey;
      const { storePath, entry, canonicalKey } = loadSessionEntry(sessionKey);
      if (!isAuthorizedSessionAgent({ cfg, sessionKey, entry })) {
        ctx.logGateway.warn(`voice transcript rejected for unavailable session ${canonicalKey}`);
        return;
      }
      const now = Date.now();
      const fingerprint = resolveVoiceTranscriptFingerprint(obj, text);
      if (
        shouldDropDuplicateVoiceTranscript({
          sessionKey: canonicalKey,
          fingerprint,
          now,
        })
      ) {
        return;
      }
      const proposedSessionId = entry?.sessionId ?? randomUUID();
      await touchSessionStoreSafely({
        ctx,
        cfg,
        sessionKey,
        storePath,
        canonicalKey,
        entry,
        sessionId: proposedSessionId,
        now,
      });
      const runId = randomUUID();

      // Ensure chat UI clients refresh when this run completes (even though it wasn't started via chat.send).
      // This maps agent bus events (keyed by per-turn runId) to chat events (keyed by clientRunId).
      ctx.addChatRun(runId, {
        sessionKey: canonicalKey,
        clientRunId: `voice-${randomUUID()}`,
      });

      void agentCommandFromIngress(
        {
          runId,
          message: text,
          sessionKey: canonicalKey,
          thinking: "low",
          deliver: false,
          messageChannel: "node",
          inputProvenance: {
            kind: "external_user",
            sourceChannel: "voice",
            sourceTool: "gateway.voice.transcript",
          },
          senderIsOwner: false,
          allowModelOverride: false,
        },
        defaultRuntime,
        ctx.deps,
      ).catch((err) => {
        ctx.logGateway.warn(`agent failed node=${nodeId}: ${formatForLog(err)}`);
      });
      return;
    }
    case "agent.request": {
      if (!evt.payloadJSON) {
        return;
      }
      type AgentDeepLink = {
        message?: string;
        sessionKey?: string | null;
        thinking?: string | null;
        deliver?: boolean;
        attachments?: Array<{
          type?: string;
          mimeType?: string;
          fileName?: string;
          content?: unknown;
        }> | null;
        receipt?: boolean;
        receiptText?: string | null;
        to?: string | null;
        channel?: string | null;
        timeoutSeconds?: number | null;
        key?: string | null;
      };
      let link: AgentDeepLink | null = null;
      try {
        link = JSON.parse(evt.payloadJSON) as AgentDeepLink;
      } catch {
        return;
      }
      let message = (link?.message ?? "").trim();
      const normalizedAttachments = normalizeRpcAttachmentsToChatAttachments(link?.attachments ?? undefined);
      let images: Array<{ type: "image"; data: string; mimeType: string }> = [];
      if (normalizedAttachments.length > 0) {
        try {
          const parsed = await parseMessageWithAttachments(message, normalizedAttachments, {
            maxBytes: 5_000_000,
            log: ctx.logGateway,
          });
          message = parsed.message.trim();
          images = parsed.images;
        } catch {
          return;
        }
      }
      if (!message) {
        return;
      }
      if (message.length > 20_000) {
        return;
      }

      const channelRaw = typeof link?.channel === "string" ? link.channel.trim() : "";
      let channel = normalizeChannelId(channelRaw) ?? undefined;
      let to = typeof link?.to === "string" && link.to.trim() ? link.to.trim() : undefined;
      const deliverRequested = Boolean(link?.deliver);
      const wantsReceipt = Boolean(link?.receipt);
      const receiptTextRaw = typeof link?.receiptText === "string" ? link.receiptText.trim() : "";
      const receiptText = receiptTextRaw || "Just received your iOS share + request, working on it.";

      const sessionKeyRaw = (link?.sessionKey ?? "").trim();
      const sessionKey = sessionKeyRaw.length > 0 ? sessionKeyRaw : `node-${nodeId}`;
      const cfg = loadConfig();
      const { storePath, entry, canonicalKey } = loadSessionEntry(sessionKey);
      if (!isAuthorizedSessionAgent({ cfg, sessionKey, entry })) {
        ctx.logGateway.warn(`agent request rejected for unavailable session ${canonicalKey}`);
        return;
      }
      const now = Date.now();
      const proposedSessionId = entry?.sessionId ?? randomUUID();
      const liveEntry = await touchSessionStore({
        cfg,
        sessionKey,
        storePath,
        canonicalKey,
        entry,
        sessionId: proposedSessionId,
        now,
      });
      const sessionId = liveEntry?.sessionId;

      if (deliverRequested && (!channel || !to)) {
        const entryChannel =
          typeof liveEntry?.lastChannel === "string" ? normalizeChannelId(liveEntry.lastChannel) : undefined;
        const entryTo = typeof liveEntry?.lastTo === "string" ? liveEntry.lastTo.trim() : "";
        if (!channel && entryChannel) {
          channel = entryChannel;
        }
        if (!to && entryTo) {
          to = entryTo;
        }
      }
      const deliver = deliverRequested && Boolean(channel && to);
      const deliveryChannel = deliver ? channel : undefined;
      const deliveryTo = deliver ? to : undefined;
      if (deliverRequested && !deliver) {
        ctx.logGateway.warn(
          `agent delivery disabled node=${nodeId}: missing session delivery route (channel=${channel ?? "-"} to=${to ?? "-"})`,
        );
      }

      if (wantsReceipt && deliveryChannel && deliveryTo) {
        void sendReceiptAck({
          cfg,
          deps: ctx.deps,
          sessionKey: canonicalKey,
          channel: deliveryChannel,
          to: deliveryTo,
          text: receiptText,
        }).catch((err) => {
          ctx.logGateway.warn(`agent receipt failed node=${nodeId}: ${formatForLog(err)}`);
        });
      } else if (wantsReceipt) {
        ctx.logGateway.warn(
          `agent receipt skipped node=${nodeId}: missing delivery route (channel=${deliveryChannel ?? "-"} to=${deliveryTo ?? "-"})`,
        );
      }

      void agentCommandFromIngress(
        {
          runId: sessionId ?? randomUUID(),
          message,
          images,
          sessionKey: canonicalKey,
          thinking: link?.thinking ?? undefined,
          deliver,
          to: deliveryTo,
          channel: deliveryChannel,
          timeout: typeof link?.timeoutSeconds === "number" ? link.timeoutSeconds.toString() : undefined,
          messageChannel: "node",
          // Paired-node shares carry arbitrary external/pasted content (web pages,
          // relayed errors, documents), never operator chat commands. Keep inline
          // directives and Pi slash expansion off and preserve the "api" turn origin.
          inputProvenance: {
            kind: "internal_system",
            sourceChannel: "node",
            sourceTool: "gateway.node.agent.request",
            origin: "api",
          },
          parseInlineDirectives: false,
          senderIsOwner: false,
          allowModelOverride: false,
        },
        defaultRuntime,
        ctx.deps,
      ).catch((err) => {
        ctx.logGateway.warn(`agent failed node=${nodeId}: ${formatForLog(err)}`);
      });
      return;
    }
    case "notifications.changed": {
      const obj = parsePayloadObject(evt.payloadJSON);
      if (!obj) {
        return;
      }
      const change = normalizeNonEmptyString(obj.change)?.toLowerCase();
      if (change !== "posted" && change !== "removed") {
        return;
      }
      const key = normalizeNonEmptyString(obj.key);
      if (!key) {
        return;
      }
      const sessionKeyRaw = normalizeNonEmptyString(obj.sessionKey) ?? `node-${nodeId}`;
      const { canonicalKey: sessionKey } = loadSessionEntry(sessionKeyRaw);
      const packageName = normalizeNonEmptyString(obj.packageName);
      const title = compactNotificationEventText(normalizeNonEmptyString(obj.title) ?? "");
      const text = compactNotificationEventText(normalizeNonEmptyString(obj.text) ?? "");

      let summary = `Notification ${change} (node=${nodeId} key=${key}`;
      if (packageName) {
        summary += ` package=${packageName}`;
      }
      summary += ")";
      if (change === "posted") {
        const messageParts = [title, text].filter(Boolean);
        if (messageParts.length > 0) {
          summary += `: ${messageParts.join(" - ")}`;
        }
      }

      const fingerprint = createHash("sha256").update(summary).digest("hex").slice(0, 16);
      void deliverSystemSessionInput({
        sessionKey,
        idempotencyKey: `notification-event:${nodeId}:${key}:${change}:${fingerprint}`,
        input: {
          kind: "system",
          type: "notification-event",
          text: summary,
          // A phone notification's title and text can be anyone's: outside, so it never joins an inside turn and
          // the turn it starts is not the owner's, as with `agent.request` above.
          origin: "api",
          rollupKey: `notification:${nodeId}:${key}`,
          modelContextLimit: 1,
          data: {
            source: "node-notification",
            event: change,
            nodeId,
            key,
            ...(packageName ? { packageName } : {}),
          },
        },
      }).catch((error) => {
        ctx.logGateway.warn(`notification session input failed node=${nodeId}: ${formatForLog(error)}`);
      });
      return;
    }
    case "place.event": {
      // A place the person asked their Sidekick phone to watch for an agent
      // (the nodes tool's place_watch, or set up on the phone): they arrived
      // or left. It goes into that agent's chat as a typed system input, not
      // as a chat message: it is not the person's words, so it must not read
      // as something they typed; the per-session queue is durable, so an
      // arrival that lands mid-run or across a restart is not lost; it starts
      // a turn with the agent's ordinary tools (`place-event` is tool-capable
      // in engram/runtime-policy.ts), which is what the agent watched the
      // place for; and the phone's event id makes a resend harmless.
      // A refusal goes back to the phone, which logs it for the person.
      // Only a phone watches places: a desktop or headless node has no business starting a turn with one.
      const platform = ctx.nodePlatform?.(nodeId)?.toLowerCase();
      if (ctx.nodePlatform && (!platform || !PHONE_PLATFORMS.has(platform))) {
        ctx.logGateway.warn(`place event refused node=${nodeId}: not a phone (platform=${platform ?? "unknown"})`);
        return { refusal: { code: "FORBIDDEN", message: "only a phone node sends place events" } };
      }
      const obj = parsePayloadObject(evt.payloadJSON);
      const place = obj ? parsePlaceEvent(obj) : null;
      if (!place) {
        return { refusal: { code: "INVALID_REQUEST", message: "the place event is not one this instance reads" } };
      }
      const cfg = loadConfig();
      const target = resolvePlaceEventSession(cfg, place);
      if (!target) {
        ctx.logGateway.warn(`place event dropped node=${nodeId}: it names no chat or agent this instance has`);
        return { refusal: { code: "NOT_FOUND", message: "the agent that watches this place is not on this instance" } };
      }
      // Awaited, unlike the other node events: the phone keeps the event and
      // resends it until it is acked, so the ack must wait for the durable
      // enqueue (not the turn), and an enqueue that fails (the gateway is
      // draining, the store is down) must reach the phone as an error.
      try {
        await deliverSystemSessionInput({
          sessionKey: target,
          idempotencyKey: `place-event:${nodeId}:${place.id}`,
          input: {
            kind: "system",
            type: "place-event",
            text: placeEventText(place),
            data: {
              source: "sidekick-phone",
              event: place.event,
              nodeId,
              placeId: place.placeId,
              name: place.name,
              at: place.at,
              ...(place.radiusMeters !== undefined ? { radiusMeters: place.radiusMeters } : {}),
            },
          },
        });
      } catch (error) {
        ctx.logGateway.warn(`place event session input failed node=${nodeId}: ${formatForLog(error)}`);
        throw error;
      }
      return;
    }
    case "chat.subscribe": {
      if (!evt.payloadJSON) {
        return;
      }
      const sessionKey = parseSessionKeyFromPayloadJSON(evt.payloadJSON);
      if (!sessionKey) {
        return;
      }
      ctx.nodeSubscribe(nodeId, sessionKey);
      return;
    }
    case "chat.unsubscribe": {
      if (!evt.payloadJSON) {
        return;
      }
      const sessionKey = parseSessionKeyFromPayloadJSON(evt.payloadJSON);
      if (!sessionKey) {
        return;
      }
      ctx.nodeUnsubscribe(nodeId, sessionKey);
      return;
    }
    case "sidekick.mode.changed": {
      // The access rides in `caps`, so a change while the node stays connected
      // has to be written back into the live registry entry or `node.list` and
      // the exec tool keep answering with the access the computer had when it
      // connected. The local gate on the computer is still the boundary; this
      // only keeps what we tell the agent true.
      const obj = parsePayloadObject(evt.payloadJSON);
      const mode = parseSidekickMode(obj?.mode);
      if (!mode) {
        return;
      }
      // The ticks travel with the mode and are the other half of what a
      // connection admits since the ruling of 2026-09-07, so they are recorded
      // with it: a change that keeps the mode word is exactly a tick change,
      // and dropping it left the exec pre-check, node selection and the
      // standing line on the connect frame's set until the next reconnect
      // (#740). A companion older than the `tools` field says nothing, and its
      // ticks are left where the connect frame put them.
      // The registry's own capabilities are what the gateway last told the
      // agent, so they -- not the companion's claim -- decide whether anything
      // changed. Read them inside the update, which is the one place that sees
      // the caps before and after. A node the registry does not have falls back
      // to the access the event reports it had. The folder grants are not
      // touched: this payload carries none, and a grant the gateway invented or
      // dropped would have the model plan against folders nobody opened.
      let registryMode: SidekickMode | undefined;
      let registryTools: SidekickSurfaceTool[] | undefined;
      // The surface is the registry's as well, for the same reason: it says
      // which ticks the payload can name at all. A browser's `page` read
      // against a computer's boxes is dropped, and the standing line would then
      // offer acting on a page the agent cannot see. A node the registry does
      // not have is read as a desktop, which is what silence has always meant.
      let surface: SidekickSurface = SIDEKICK_DEFAULT_SURFACE;
      const updated =
        ctx.updateNodeCaps?.(nodeId, (caps) => {
          registryMode = readSidekickModeFromCaps(caps);
          registryTools = readSidekickToolsFromCaps(caps);
          surface = readSidekickSurfaceFromCaps(caps);
          return withSidekickAccessCaps(caps, mode, parseSidekickTools(obj?.tools, surface));
        }) ?? false;
      const tools = parseSidekickTools(obj?.tools, surface);
      const previousMode = updated ? registryMode : parseSidekickMode(obj?.previousMode);
      const previousTools = updated ? registryTools : parseSidekickTools(obj?.previousTools, surface);
      const closed = typeof obj?.closedShellSessions === "number" ? obj.closedShellSessions : undefined;
      // A repeated mode word with a different set of boxes is the case this log
      // line read as a no-op five times in the customer's timeline, so it names
      // the ticks whenever they are what moved.
      const movedTicks =
        tools && previousTools && previousMode === mode && !sameSidekickTools(tools, previousTools)
          ? { tools, previousTools }
          : undefined;
      ctx.logGateway.warn(
        `node ${nodeId} Sidekick mode is now ${mode}` +
          (typeof obj?.previousMode === "string" ? ` (was ${obj.previousMode})` : "") +
          (movedTicks
            ? `; ticks now ${sidekickToolList(movedTicks.tools)} (was ${sidekickToolList(movedTicks.previousTools)})`
            : "") +
          (closed ? `; ${closed} shell session(s) closed` : ""),
      );
      // Off, and Pause all access, detach the browser at the far end, so the
      // relay endpoint is holding a socket onto nothing. End it here with the
      // reason rather than leaving the next command to discover it.
      if (mode === "off") {
        void failCdpRelayEndpointForNode(nodeId, "the person turned access off");
      }
      // The standing prompt line only reaches a chat on its next turn, so the
      // sessions that were driving this computer are told directly.
      announceSidekickModeChange({
        nodeId,
        mode,
        surface,
        ...(previousMode ? { previousMode } : {}),
        ...(tools ? { tools } : {}),
        ...(previousTools ? { previousTools } : {}),
        ...(closed !== undefined ? { closedShellSessions: closed } : {}),
      });
      return;
    }
    case SIDEKICK_CDP_EVENT: {
      // One raw CDP event frame from the tab a person let the agent into, on
      // its way to the Playwright connected to this node's relay endpoint
      // (`browser/cdp-relay/`). Written straight out in the order it arrived:
      // the relay must not reorder what the browser sent, so there is no queue
      // and nothing awaited between here and the socket. A frame for a node
      // with no endpoint is dropped, which is what an event that overtook a
      // detach looks like.
      const frame = parseSidekickCdpEventPayload(parsePayloadObject(evt.payloadJSON));
      if (!frame) {
        return;
      }
      deliverCdpRelayEventForNode(nodeId, frame);
      return;
    }
    case SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT:
    case SIDEKICK_PROCESS_STREAM_RELAY_EVENT:
    case SIDEKICK_PROCESS_STREAM_EXIT_EVENT: {
      // A process stream's bytes (ACP to a harness on that computer), in the
      // order the companion numbered them. The transport that opened the
      // stream registered its id first; anything else is not this gateway's,
      // and saying so ends the stream on the computer.
      const obj = parsePayloadObject(evt.payloadJSON);
      const delivered = obj ? await deliverNodeProcessStreamEvent(nodeId, evt.event, obj) : "unknown";
      if (delivered === "unknown") {
        return { refusal: { code: SIDEKICK_STREAM_UNKNOWN, message: "no process stream by that id is open here" } };
      }
      return;
    }
    case "shell.output":
    case "shell.exit": {
      // Sidekick streams a backgrounded shell run here. The exec tool owns
      // the run and its process-registry session; this case only routes, so a
      // chunk for a run nobody is holding is dropped rather than logged, which
      // is what a run whose gateway turn has already ended looks like.
      const obj = parsePayloadObject(evt.payloadJSON);
      const runId = typeof obj?.runId === "string" ? obj.runId.trim() : "";
      if (!obj || !runId) {
        return;
      }
      if (evt.event === "shell.exit") {
        deliverNodeShellExit(runId, obj);
        return;
      }
      const stream = obj.stream === "stderr" ? "stderr" : "stdout";
      const chunk = typeof obj.chunk === "string" ? obj.chunk : "";
      deliverNodeShellOutput(runId, stream, chunk);
      return;
    }
    case "exec.started":
    case "exec.finished":
    case "exec.denied": {
      const obj = parsePayloadObject(evt.payloadJSON);
      if (!obj) {
        return;
      }
      const sessionKey = typeof obj.sessionKey === "string" ? obj.sessionKey.trim() : `node-${nodeId}`;
      if (!sessionKey) {
        return;
      }

      // Respect tools.exec.notifyOnExit setting (default: true)
      // When false, skip system event notifications for node exec events.
      const cfg = loadConfig();
      const notifyOnExit = cfg.tools?.exec?.notifyOnExit !== false;
      if (!notifyOnExit) {
        return;
      }
      if (obj.suppressNotifyOnExit === true) {
        return;
      }

      const runId = typeof obj.runId === "string" ? obj.runId.trim() : "";
      // The exec tool may be waiting for this run's own answer, which says the same.
      if (runId && evt.event !== "exec.started") {
        const deliver = () => {
          void handleNodeEvent(ctx, nodeId, evt).catch((error) => {
            ctx.logGateway.warn(`exec report failed node=${nodeId}: ${formatForLog(error)}`);
          });
        };
        if (holdNodeRunReport({ nodeId, sessionKey, runId }, deliver)) {
          return;
        }
      }

      // #682: the entries below go into the session transcript, so they reach
      // disk, the model's context and the search index. The command line is
      // rendered here, where it is read out of the payload, so no branch can
      // reach the raw form -- and here rather than at the node host, because
      // `exec.started` has no producer in this runtime (the companion app sends
      // it) and because a node host that rendered as well would nest a second
      // hash inside the first. Same renderer as the approval record, so the
      // `[#hash]` on the denied entry that every node approval writes first
      // matches the one on the request entry that follows it.
      const command = typeof obj.command === "string" ? renderNodeExecCommand(obj.command.trim()) : "";
      const exitCode = typeof obj.exitCode === "number" && Number.isFinite(obj.exitCode) ? obj.exitCode : undefined;
      const timedOut = obj.timedOut === true;
      const output = typeof obj.output === "string" ? obj.output.trim() : "";
      const reason = typeof obj.reason === "string" ? obj.reason.trim() : "";

      let text = "";
      if (evt.event === "exec.started") {
        text = `Exec started (node=${nodeId}${runId ? ` id=${runId}` : ""})`;
        if (command) {
          text += `: ${command}`;
        }
      } else if (evt.event === "exec.finished") {
        const exitLabel = timedOut ? "timeout" : `code ${exitCode ?? "?"}`;
        const compactOutput = await maskStoredSecretsInOutput({
          text: output,
          sessionKey,
          holdId: `exec-event:${nodeId}:${runId || randomUUID()}`,
          source: "exec",
          shorten: compactExecEventOutput,
        });
        const shouldNotify = timedOut || exitCode !== 0 || compactOutput.length > 0;
        if (!shouldNotify) {
          return;
        }
        text = `Exec finished (node=${nodeId}${runId ? ` id=${runId}` : ""}, ${exitLabel})`;
        if (compactOutput) {
          text += `\n${compactOutput}`;
        }
      } else {
        text = `Exec denied (node=${nodeId}${runId ? ` id=${runId}` : ""}${reason ? `, ${reason}` : ""})`;
        if (command) {
          text += `: ${command}`;
        }
      }

      const fingerprint = createHash("sha256").update(text).digest("hex").slice(0, 16);
      const execKey = runId || fingerprint;
      void deliverSystemSessionInput({
        sessionKey,
        idempotencyKey: `exec-event:${nodeId}:${execKey}:${evt.event}`,
        input: {
          kind: "system",
          type: "exec-event",
          text,
          severity: evt.event === "exec.finished" && !timedOut && exitCode === 0 ? "info" : "warn",
          rollupKey: `exec:${nodeId}:${execKey}`,
          modelContextLimit: 1,
          data: {
            source: "node-exec",
            event: evt.event,
            nodeId,
            ...(runId ? { runId } : {}),
            ...(exitCode !== undefined ? { exitCode } : {}),
            ...(timedOut ? { timedOut: true } : {}),
            ...(reason ? { reason } : {}),
          },
        },
      }).catch((error) => {
        ctx.logGateway.warn(`exec session input failed node=${nodeId}: ${formatForLog(error)}`);
      });
      return;
    }
    case "push.apns.register": {
      const obj = parsePayloadObject(evt.payloadJSON);
      if (!obj) {
        return;
      }
      const transport = typeof obj.transport === "string" ? obj.transport.trim().toLowerCase() : "direct";
      const topic = typeof obj.topic === "string" ? obj.topic : "";
      const environment = obj.environment;
      try {
        if (transport === "relay") {
          const gatewayDeviceId = typeof obj.gatewayDeviceId === "string" ? obj.gatewayDeviceId.trim() : "";
          const currentGatewayDeviceId = loadOrCreateDeviceIdentity().deviceId;
          if (!gatewayDeviceId || gatewayDeviceId !== currentGatewayDeviceId) {
            ctx.logGateway.warn(`push relay register rejected node=${nodeId}: gateway identity mismatch`);
            return;
          }
          await registerApnsRegistration({
            nodeId,
            transport: "relay",
            relayHandle: typeof obj.relayHandle === "string" ? obj.relayHandle : "",
            sendGrant: typeof obj.sendGrant === "string" ? obj.sendGrant : "",
            installationId: typeof obj.installationId === "string" ? obj.installationId : "",
            topic,
            environment,
            distribution: obj.distribution,
            tokenDebugSuffix: obj.tokenDebugSuffix,
          });
        } else {
          await registerApnsRegistration({
            nodeId,
            transport: "direct",
            token: typeof obj.token === "string" ? obj.token : "",
            topic,
            environment,
          });
        }
      } catch (err) {
        ctx.logGateway.warn(`push apns register failed node=${nodeId}: ${formatForLog(err)}`);
      }
      return;
    }
    default:
      return;
  }
};
