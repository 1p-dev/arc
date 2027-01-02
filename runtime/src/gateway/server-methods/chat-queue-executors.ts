import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { hasActiveCliRunForSession } from "../../agents/cli-active-runs.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { isEmbeddedPiRunActive } from "../../agents/pi-embedded-runner/runs.js";
import {
  hasTrustedModelOverrideAuthorization,
  hasTrustedPoolOverrideAuthorization,
  hasTrustedSteerProvenance,
  type QueuedSessionInput,
  SessionInputRefusedError,
} from "../../agents/session-input/types.js";
import { isOwnerAppProvenance } from "../../apps/permissions/index.js";
import { resolveTextCommand } from "../../auto-reply/commands-registry.js";
import { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { loadConfig } from "../../config/config.js";
import { updateSessionStoreKeys } from "../../config/sessions.js";
import { ACCOUNT_PIN_SOURCE_NOT_STATED } from "../../config/sessions/account-pin-source.js";
import { shownChatFastMode } from "../../config/sessions/chat-fast-mode.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createChannelReplyPipeline } from "../../plugin-sdk/channel-reply-pipeline.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { peekAcceptPending } from "../accept-pending.js";
import { isChatStarting } from "../first-message-order.js";
import { writePickEndNotice } from "../pick-end-notice.js";
import { validateSessionsPatchParams, type SessionsPatchParams } from "../protocol/index.js";
import { releaseSessionCooldownWaitIfModelRoutable } from "../session-cooldown-release.js";
import {
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  resolveGatewaySessionStoreTarget,
  resolveSessionThinkingState,
} from "../session-utils.js";
import { applySessionsPatchToStore } from "../sessions-patch.js";
import { chatReplyIsHarnessRefusal } from "./chat-send-reply-text.js";
import { appendAssistantTranscriptMessage, appendUserTranscriptMessage } from "./chat-transcript-append.js";
import { announceStartPicks, modelRefusalText, storeStartPicks } from "./start-picks-store.js";
import { picksChangeRow, readStartPicks } from "./start-picks.js";
import type { GatewayRequestContext } from "./types.js";

const log = createSubsystemLogger("gateway/chat-queue-executors");

/**
 * Synchronous busy check used before marking a composer `session-settings`
 * barrier as `"applying"`, avoiding repeated revision bumps and broadcasts
 * while an active turn is still running (T-1214).
 */
export function isSessionBusyForComposerSettings(
  sessionKey: string,
  getGatewayContext: () => GatewayRequestContext | null,
): boolean {
  const loaded = loadSessionEntry(sessionKey);
  const canonicalKey = loaded.canonicalKey;
  const sessionId = loaded.entry?.sessionId;
  if (sessionId && isEmbeddedPiRunActive(sessionId, { orWaiting: true })) {
    return true;
  }
  if (hasActiveCliRunForSession(canonicalKey)) {
    return true;
  }
  if (loaded.entry?.acp && getAcpSessionManager().hasRunningTurn(canonicalKey)) {
    return true;
  }
  // A message on its way in, or accepted with its run not registered yet, runs on the settings it was sent with.
  if (isChatStarting(canonicalKey) || peekAcceptPending(canonicalKey)) {
    return true;
  }
  const ctx = getGatewayContext();
  if (ctx) {
    for (const active of ctx.chatAbortControllers.values()) {
      if (active.sessionKey === canonicalKey || loadSessionEntry(active.sessionKey).canonicalKey === canonicalKey) {
        return true;
      }
    }
  }
  return false;
}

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
    if (isSessionBusyForComposerSettings(item.sessionKey, params.getGatewayContext)) {
      return "busy";
    }
    const loaded = loadSessionEntry(item.sessionKey);
    const canonicalKey = loaded.canonicalKey;
    const ctx = params.getGatewayContext();

    const patchFields = item.patch ?? {};
    if (Object.keys(patchFields).length === 0) {
      return "applied";
    }
    if (Object.hasOwn(patchFields, "scheduledJobMakers") || Object.hasOwn(patchFields, "scheduledJobs")) {
      return { failed: "Queued session-settings patch cannot modify scheduled jobs." };
    }
    if (Object.hasOwn(patchFields, "accountPinSource")) {
      return { failed: ACCOUNT_PIN_SOURCE_NOT_STATED };
    }
    try {
      const cfg = loadConfig();
      const target = resolveGatewaySessionStoreTarget({ cfg, key: canonicalKey });
      const patchParamsCandidate: Record<string, unknown> = {
        key: canonicalKey,
        ...patchFields,
      };
      if (!validateSessionsPatchParams(patchParamsCandidate)) {
        return { failed: "Queued session-settings patch failed validation." };
      }
      const patchParams: SessionsPatchParams = patchParamsCandidate;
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
          const before = store[primaryKey];
          const result = await applySessionsPatchToStore({
            cfg,
            store,
            storePath: target.storePath,
            storeKey: primaryKey,
            patch: patchParams,
            // Not `updatedAt`, which every wait rewrites. A later change merged into the row keeps the first one's time,
            // which only leaves fast mode out more often.
            pickedAt: item.createdAt,
            loadGatewayModelCatalog: params.loadGatewayModelCatalog,
          });
          if (result.ok && result.modelRefused) {
            // All of the row or none of it: a pool stored without its model would pay for the messages behind it.
            if (before) {
              store[primaryKey] = before;
            } else {
              delete store[primaryKey];
            }
          }
          return result;
        },
      });
      if (!applied.ok) {
        return { failed: applied.error.message || "Could not apply queued model settings." };
      }
      if (applied.modelRefused) {
        return { failed: modelRefusalText(applied.modelRefused) };
      }
      writePickEndNotice(canonicalKey, applied.pickEnd);
      if (patchParams.model !== undefined) {
        const nextProvider = applied.entry.providerOverride ?? applied.entry.modelProvider;
        const nextModel = applied.entry.modelOverride ?? applied.entry.model;
        if (nextProvider && nextModel) {
          await releaseSessionCooldownWaitIfModelRoutable({
            cfg,
            sessionKey: canonicalKey,
            entry: applied.entry,
            provider: nextProvider,
            model: nextModel,
          }).catch(() => false);
        }
      }
      if (ctx) {
        const connIds = ctx.getSessionEventSubscriberConnIds();
        if (connIds.size > 0) {
          const agentId = resolveSessionAgentId({ sessionKey: canonicalKey, config: cfg });
          const thinking = resolveSessionThinkingState({
            cfg,
            entry: applied.entry,
            agentId,
            catalog: await params.loadGatewayModelCatalog(),
            sessionKey: canonicalKey,
          });
          const shownFast = shownChatFastMode(applied.entry);
          ctx.broadcastToConnIds(
            "sessions.changed",
            {
              sessionKey: canonicalKey,
              reason: "patch",
              ts: Date.now(),
              effectiveThinkingLevel: thinking.level,
              thinkingLevelIsOverride: thinking.isOverride,
              ...(shownFast !== undefined ? { fastMode: shownFast } : {}),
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

/** Puts a queued command's picks on its chat's row, or throws the reason they can't be used, with nothing stored. */
async function storeQueuedCommandPicks(
  item: QueuedSessionInput,
  loadGatewayModelCatalog: () => Promise<ModelCatalogEntry[]>,
): Promise<void> {
  const { payload } = item;
  if (payload.input.kind !== "user" || !payload.input.sessionOverrides) {
    return;
  }
  const read = readStartPicks(payload.input.sessionOverrides, {
    // Settled as the message was queued (`chat-queue-start.ts`).
    runOn: false,
    model: hasTrustedModelOverrideAuthorization(payload),
    pool: hasTrustedPoolOverrideAuthorization(payload),
  });
  if (!read.ok) {
    throw new SessionInputRefusedError(
      `The picks sent with this command can't be used: ${read.error.message} Remove the command, make the picks again and send it.`,
    );
  }
  if (!picksChangeRow(read.picks)) {
    return;
  }
  const { cfg, canonicalKey } = loadSessionEntry(item.sessionKey);
  const stored = await storeStartPicks({
    cfg,
    sessionKey: canonicalKey,
    picks: read.picks,
    modelMustApply: true,
    loadGatewayModelCatalog,
  });
  if (!stored.ok) {
    throw new SessionInputRefusedError(stored.error.message);
  }
  await announceStartPicks({
    sessionKey: canonicalKey,
    storePath: stored.storePath,
    agentId: resolveSessionAgentId({ sessionKey: canonicalKey, config: cfg }),
    messageId: item.idempotencyKey,
    applied: stored.applied,
  });
}

/**
 * Turn-boundary executor for queued non-stop composer `/commands` (T-1214).
 * Persists the inbound user turn with `clientMessageId: item.idempotencyKey`
 * before dispatching through `dispatchInboundMessage` (`CommandAuthorized: true`)
 * so sequenced `session.message` emits ahead of any mid-command entries and
 * ahead of the retiring `"chat.queue"` push. The picks sent with the command are on the chat's row before it runs; one
 * that can't be used, or that an edit left without its gateway stamp, holds the row with the reason.
 */
export function createComposerCommandRunner(params: {
  loadGatewayModelCatalog: () => Promise<ModelCatalogEntry[]>;
}): (item: QueuedSessionInput, signal: AbortSignal, onDispatchStart: () => void) => Promise<void> {
  return async (item, signal, onDispatchStart) => {
    if (item.payload.input.kind !== "user") {
      return;
    }
    const rawMessage = item.payload.input.text;
    await storeQueuedCommandPicks(item, params.loadGatewayModelCatalog);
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

    // Whose command it is, as the gateway recorded it when the row was queued or edited: the steer stamp of the
    // operator's own connection, or the provenance of an app that acts as the owner.
    const statedProvenance = item.payload.input.inputProvenance;
    const trustedProvenance = hasTrustedSteerProvenance(item.payload)
      ? item.payload.steerProvenance
      : isOwnerAppProvenance(statedProvenance)
        ? statedProvenance
        : undefined;
    const operatorStamped = trustedProvenance?.origin === "operator";

    const ctx: MsgContext = {
      Body: rawMessage,
      BodyForAgent: rawMessage,
      BodyForCommands: rawMessage,
      RawBody: rawMessage,
      CommandBody: rawMessage,
      ...(trustedProvenance ? { InputProvenance: trustedProvenance } : {}),
      ...(operatorStamped ? { SessionOwnerAuthority: true } : {}),
      ...(item.payload.operatorConnection === true && Array.isArray(item.payload.gatewayClientScopes)
        ? { GatewayClientScopes: [...item.payload.gatewayClientScopes] }
        : {}),
      ...(item.payload.operatorConnection === true && item.payload.gatewayClientDeviceId?.trim()
        ? { GatewayClientDeviceId: item.payload.gatewayClientDeviceId.trim() }
        : {}),
      SessionKey: canonicalKey,
      Provider: INTERNAL_MESSAGE_CHANNEL,
      Surface: INTERNAL_MESSAGE_CHANNEL,
      OriginatingChannel: INTERNAL_MESSAGE_CHANNEL,
      ChatType: "direct",
      CommandAuthorized: true,
      MessageSid: item.idempotencyKey,
      Timestamp: now,
    };

    // A skill handed to the chat's coding harness runs as its turn, which writes its own reply into the transcript.
    let harnessWroteTurn = false;
    await dispatchInboundMessage({
      ctx,
      cfg,
      dispatcher,
      replyOptions: {
        runId: item.idempotencyKey,
        abortSignal: signal,
        queuedComposerCommand: true,
        onAcpTurnWritten: () => {
          harnessWroteTurn = true;
        },
      },
    });

    const combinedReply = deliveredReplies
      .filter((entry) => !harnessWroteTurn || entry.kind === "final")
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
          ...(chatReplyIsHarnessRefusal(deliveredReplies) ? { harnessRefusal: true } : {}),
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
