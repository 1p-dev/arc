import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { isEmbeddedPiRunActive } from "../../agents/pi-embedded-runner/runs.js";
import type { QueuedSessionInput } from "../../agents/session-input/types.js";
import { resolveTextCommand } from "../../auto-reply/commands-registry.js";
import { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { loadConfig } from "../../config/config.js";
import { updateSessionStoreKeys } from "../../config/sessions.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createChannelReplyPipeline } from "../../plugin-sdk/channel-reply-pipeline.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { SessionsPatchParams } from "../protocol/index.js";
import {
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  resolveGatewaySessionStoreTarget,
} from "../session-utils.js";
import { applySessionsPatchToStore } from "../sessions-patch.js";
import { appendAssistantTranscriptMessage, appendUserTranscriptMessage } from "./chat-transcript-append.js";
import type { GatewayRequestContext } from "./types.js";

const log = createSubsystemLogger("gateway/chat-queue-executors");

/**
 * Turn-boundary executor for queued composer `session-settings` barriers
 * (T-1214). Defers with `"busy"` while a turn is still running on the session
 * so the patch applies atomically at the turn boundary before the next message.
 */
export function createComposerSessionSettingsApplier(params: {
  getGatewayContext: () => GatewayRequestContext | null;
  loadGatewayModelCatalog: () => Promise<ModelCatalogEntry[]>;
}): (item: QueuedSessionInput, signal: AbortSignal) => Promise<"applied" | "busy" | { failed: string }> {
  return async (item, signal) => {
    if (signal.aborted) {
      return "busy";
    }
    const loaded = loadSessionEntry(item.sessionKey);
    const canonicalKey = loaded.canonicalKey;
    const sessionId = loaded.entry?.sessionId;
    if (sessionId && isEmbeddedPiRunActive(sessionId)) {
      return "busy";
    }
    if (loaded.entry?.acp && getAcpSessionManager().hasRunningTurn(canonicalKey)) {
      return "busy";
    }
    const ctx = params.getGatewayContext();
    if (ctx) {
      for (const active of ctx.chatAbortControllers.values()) {
        if (active.sessionKey === canonicalKey || loadSessionEntry(active.sessionKey).canonicalKey === canonicalKey) {
          return "busy";
        }
      }
    }

    const patchFields = item.patch ?? {};
    if (Object.keys(patchFields).length === 0) {
      return "applied";
    }
    try {
      const cfg = loadConfig();
      const target = resolveGatewaySessionStoreTarget({ cfg, key: canonicalKey });
      const patchParams = {
        key: canonicalKey,
        ...patchFields,
      } as SessionsPatchParams;
      const applied = await updateSessionStoreKeys({
        storePath: target.storePath,
        caller: "gateway:composer-queue",
        sessionKeys: target.storeKeys,
        mutate: async (store) => {
          const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
            cfg,
            key: canonicalKey,
            store,
          });
          return await applySessionsPatchToStore({
            cfg,
            store,
            storePath: target.storePath,
            storeKey: primaryKey,
            patch: patchParams,
            loadGatewayModelCatalog: params.loadGatewayModelCatalog,
          });
        },
      });
      if (!applied.ok) {
        return { failed: applied.error.message || "Could not apply queued model settings." };
      }
      if (ctx) {
        const connIds = ctx.getSessionEventSubscriberConnIds();
        if (connIds.size > 0) {
          ctx.broadcastToConnIds(
            "sessions.changed",
            {
              sessionKey: canonicalKey,
              phase: "patch",
              ts: Date.now(),
            },
            connIds,
            { dropIfSlow: true },
          );
        }
      }
      return "applied";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`evt=composer-settings-apply-failed session=${canonicalKey}: ${message}`);
      return { failed: message || "Could not apply queued model settings." };
    }
  };
}

/**
 * Turn-boundary executor for queued non-stop composer `/commands` (T-1214).
 * Persists the inbound user turn with `clientMessageId: item.idempotencyKey`
 * before dispatching through `dispatchInboundMessage` (`CommandAuthorized: true`)
 * so sequenced `session.message` emits ahead of any mid-command entries and
 * ahead of the retiring `"chat.queue"` push.
 */
export function createComposerCommandRunner(): (
  item: QueuedSessionInput,
  signal: AbortSignal,
  onDispatchStart: () => void,
) => Promise<void> {
  return async (item, signal, onDispatchStart) => {
    if (item.payload.input.kind !== "user") {
      return;
    }
    const rawMessage = item.payload.input.text;
    const loaded = loadSessionEntry(item.sessionKey);
    const canonicalKey = loaded.canonicalKey;
    const cfg = loaded.cfg;
    const agentId = resolveSessionAgentId({ sessionKey: canonicalKey, config: cfg });
    const now = Date.now();
    const sessionId = loaded.entry?.sessionId;

    onDispatchStart();

    if (sessionId && resolveTextCommand(rawMessage, cfg)) {
      appendUserTranscriptMessage({
        message: rawMessage,
        savedImages: [],
        sessionKey: canonicalKey,
        sessionId,
        storePath: loaded.storePath,
        sessionFile: loaded.entry?.sessionFile,
        agentId,
        playerOneSessionVersion: loaded.entry?.playerOneSessionVersion,
        idempotencyKey: item.idempotencyKey,
        clientMessageId: item.idempotencyKey,
        timestamp: now,
        createIfMissing: true,
        appendedWithoutRun: true,
      });
    }

    const { ...replyPipeline } = createChannelReplyPipeline({
      cfg,
      agentId,
      channel: INTERNAL_MESSAGE_CHANNEL,
    });
    const deliveredReplies: Array<{ payload: ReplyPayload; kind: "block" | "final" }> = [];
    const dispatcher = createReplyDispatcher({
      ...replyPipeline,
      onError: (err) => {
        log.warn(
          `evt=composer-command-dispatch-error session=${canonicalKey}: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
      deliver: async (payload, info) => {
        if (info.kind !== "block" && info.kind !== "final") {
          return;
        }
        deliveredReplies.push({ payload, kind: info.kind });
      },
    });

    const ctx: MsgContext = {
      Body: rawMessage,
      BodyForAgent: rawMessage,
      BodyForCommands: rawMessage,
      RawBody: rawMessage,
      CommandBody: rawMessage,
      SessionKey: canonicalKey,
      Provider: INTERNAL_MESSAGE_CHANNEL,
      Surface: INTERNAL_MESSAGE_CHANNEL,
      OriginatingChannel: INTERNAL_MESSAGE_CHANNEL,
      ChatType: "direct",
      CommandAuthorized: true,
      MessageSid: item.idempotencyKey,
      Timestamp: now,
    };

    await dispatchInboundMessage({
      ctx,
      cfg,
      dispatcher,
      replyOptions: {
        runId: item.idempotencyKey,
        abortSignal: signal,
      },
    });

    const combinedReply = deliveredReplies
      .map((entry) => entry.payload.text?.trim() ?? "")
      .filter(Boolean)
      .join("\n\n")
      .trim();

    if (combinedReply) {
      const latest = loadSessionEntry(canonicalKey);
      const replySessionId = latest.entry?.sessionId ?? sessionId;
      if (replySessionId) {
        appendAssistantTranscriptMessage({
          message: combinedReply,
          sessionId: replySessionId,
          storePath: latest.storePath,
          sessionFile: latest.entry?.sessionFile,
          agentId,
          playerOneSessionVersion: latest.entry?.playerOneSessionVersion,
          createIfMissing: true,
        });
      }
    }
  };
}
