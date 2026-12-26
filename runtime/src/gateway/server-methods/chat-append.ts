import { isA2aHostedChat } from "../../a2a/conversation/admission.js";
import {
  A2A_CAPTURE_CHAT_OWNER_REFUSAL,
  a2aHostedCrossing,
  isA2aHostedSessionKeyShape,
} from "../../a2a/conversation/hosted-turn.js";
/**
 * `chat.appendMessage`, `chat.deliveryStatus` and `chat.deliveryCancel`.
 *
 * Moved verbatim out of `plugin/src/rpc/chat.ts` by plugin-migration chunk 09
 * series B: the bodies are unchanged, and the three substitutions a core handler
 * needs are the plugin runtime handle (the same late-binding gateway session
 * input the handle resolved to), the config (a live `loadConfig()` rather than
 * the snapshot taken when the plugin was loaded) and the logger (the runtime's
 * own, from the request context).
 *
 * Authority moves with them unchanged. Every handler, core or plugin, runs
 * inside `withPluginRuntimeGatewayRequestScope`, and `deliver` resolves the
 * model-override authority from that scope -- so the same request reaches the
 * same decision through the same object.
 *
 * The entry point. `chat-append/session-overrides.ts` holds the start-turn
 * override bag and its validation; `chat-append/inline-user-turn.ts` holds the
 * 30 KiB rejection envelope and its reader.
 */
import { readComposerRowAuthorship } from "../../agents/session-input/store.js";
import { composerRowTouchableBy } from "../../agents/session-input/types.js";
import { checkChatAppendUserPromptAnswer } from "../../agents/tools/user-prompt-answer-check.js";
import { runInTurnUseScope } from "../../agents/turn-use-scope.js";
import { appHostedChatRefusal, appIsTheOperator, appSenderFields } from "../../apps/permissions/index.js";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import { sessionIndexOnMessage, sessionIndexOnStart } from "../../chat-catalog/session-index.js";
import { loadConfig } from "../../config/config.js";
import { emitSessionIndexUpdated } from "../../infra/domain-events/publishers.js";
import { RECORDING_TRANSCRIPTION_FAILED } from "../../media-understanding/recording-transcription-messages.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import {
  appendAttachmentManifestToText,
  buildAppendedTranscriptMessage,
  type ChatAttachmentManifestRef,
  ensureAppendableSession,
  extractAttachmentManifestFromText,
  requireChatAttachmentRefsAccess,
  transcribeAudioAttachmentRefs,
} from "../../sessions/chat-attachment-manifest.js";
import { placeJailedChatWebUploads } from "../../sessions/jailed-chat-web-uploads.js";
import { hasModelWalkErrorText } from "../../sessions/owner-failure-redaction.js";
import { appendTranscriptMessage, type TranscriptAppendableMessage } from "../../sessions/transcript-append.js";
import {
  findClientMessageInTranscriptTail,
  findIdempotentEntryInTranscriptTail,
} from "../../sessions/transcript-idempotency.js";
import { evaluateTranscriptMessageVisibility } from "../../sessions/unread-visible-text-runtime.js";
import {
  recordOperatorParticipation,
  shouldRecordHostedChatAppendParticipation,
} from "../../sidebar/operator-participation.js";
import { isChatUiClient } from "../../utils/message-channel.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { isOwnerVisibilityClient } from "../owner-failure-visibility.js";
import { isPlatformCallerClient, platformCallerSenderFields } from "../platform-caller.js";
import { A2A_HOSTED_OWNER_PROVENANCE, deliverA2aHostedOwnerSessionInput } from "../session-input-runtime.js";
import { loadSessionEntry } from "../session-utils.js";
import { resolveSessionStoreKey } from "../session-utils.lookup.js";
import { appendSystemEntryInSessionLane } from "../system-entry.js";
import {
  formatInlineUserTurnRejection,
  getInlineUserTurnRejection,
  extractInlineUserTextForLimit,
  INLINE_USER_TURN_REJECTED_CODE,
  readInlineUserTurnRejection,
  respondInlineUserTurnRejection,
} from "./chat-append/inline-user-turn.js";
import { parseChatSessionOverrides } from "./chat-append/session-overrides.js";
import { COMPOSER_QUEUE_NOT_AUTHOR_REASON, composerRowEditor } from "./chat-queue.js";
import { withdrawChatSendMessage } from "./chat-withdraw.js";
import { resolveChatAbortRequester } from "./chat.js";
import {
  duplicateMessageIdErrorShape,
  findDuplicateClientMessageId,
  recordAcceptedClientMessageIds,
} from "./client-message-idempotency.js";
import { isNonOwnerDeviceConnection, NON_OWNER_DEVICE_INPUT_PROVENANCE } from "./non-owner-device.js";
import type { GatewayRequestHandlers } from "./types.js";
import { resolveDictationTurnUseContext } from "./voice-dictation.js";

/**
 * The durable session-input queue, resolved late. The proxy reads the process
 * global the runtime fills at boot, which is the same object the plugin
 * registration this replaces was handed.
 */
const sessionInput = createPluginRuntime({ allowGatewaySessionInputBinding: true }).sessionInput;

/** An attachment the durable queue carries: the manifest's reference, a voice recording's origin included. */
type DurableChatAttachmentRef = ChatAttachmentManifestRef;

export const chatAppendHandlers: GatewayRequestHandlers = {
  "chat.deliveryStatus": async ({ params, respond, client }: any) => {
    const p = (params ?? {}) as { sessionKey?: unknown; idempotencyKey?: unknown };
    const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
    const idempotencyKey = typeof p.idempotencyKey === "string" ? p.idempotencyKey.trim() : "";
    if (!sessionKey || !idempotencyKey) {
      respond(false, {
        error: "invalid_params",
        message: "sessionKey and idempotencyKey are required",
      });
      return;
    }
    try {
      const result = await sessionInput.deliveryStatus({
        sessionKey,
        idempotencyKey,
      });
      const visibleResult =
        !isOwnerVisibilityClient(client) &&
        "lastError" in result &&
        typeof result.lastError === "string" &&
        hasModelWalkErrorText(result.lastError)
          ? { ...result, lastError: CONTACT_FAILURE_TEXT }
          : result;
      respond(true, visibleResult);
    } catch (error) {
      respond(false, {
        error: "delivery_status_failed",
        message: error instanceof Error ? error.message : "Could not check message delivery",
      });
    }
  },

  "chat.deliveryCancel": async ({ params, respond, context, client }) => {
    const p = (params ?? {}) as { sessionKey?: unknown; idempotencyKey?: unknown };
    const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
    const idempotencyKey = typeof p.idempotencyKey === "string" ? p.idempotencyKey.trim() : "";
    if (!sessionKey || !idempotencyKey) {
      respond(false, {
        error: "invalid_params",
        message: "sessionKey and idempotencyKey are required",
      });
      return;
    }
    try {
      // A waiting composer row is removed here only by whoever may remove it from the composer queue itself
      // (`chat.queue.remove`): the operator, or the kind of connection that queued it.
      // Judged under the key the row is stored and cancelled under (`sessionInput.cancel` canonicalizes too), so
      // another spelling of the chat's key never skips the check.
      const canonicalKey = loadSessionEntry(sessionKey).canonicalKey || sessionKey;
      const composerRow = readComposerRowAuthorship(getPlayerOneDb(), canonicalKey, idempotencyKey);
      if (composerRow && !composerRowTouchableBy(composerRow, composerRowEditor(client, canonicalKey).editor)) {
        respond(false, {
          error: COMPOSER_QUEUE_NOT_AUTHOR_REASON,
          message: "Only the operator or the kind of connection that queued this message may remove it",
        });
        return;
      }
      const result = await sessionInput.cancel({
        sessionKey,
        idempotencyKey,
      });
      if (result.cancelled || result.reason !== "missing") {
        respond(true, result);
        return;
      }
      // No durable row: the key may name a message `chat.send` handed to the
      // running turn, which can be taken back until that turn reads it.
      const withdrawal = withdrawChatSendMessage({
        context,
        sessionKey,
        runId: idempotencyKey,
        requester: resolveChatAbortRequester(client),
      });
      if (withdrawal === "unauthorized") {
        respond(false, {
          error: "unauthorized",
          message: "Only the device that sent this message can remove it",
        });
        return;
      }
      respond(true, withdrawal);
    } catch (error) {
      respond(false, {
        error: "delivery_cancel_failed",
        message: error instanceof Error ? error.message : "Could not cancel message delivery",
      });
    }
  },

  "chat.appendMessage": async ({ params, respond, context, client }: any) => {
    const p = (params ?? {}) as {
      sessionKey?: string;
      message?: string;
      role?: string;
      displayText?: string;
      idempotencyKey?: string;
      startTurn?: boolean;
      sessionOverrides?: unknown;
      extraSystemPrompt?: unknown;
    };
    const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
    let message = typeof p.message === "string" ? p.message : "";
    let displayText =
      typeof p.displayText === "string" && p.displayText.trim().length > 0 ? p.displayText.trim() : message;
    const role = p.role === "assistant" ? "assistant" : p.role === undefined || p.role === "user" ? "user" : null;
    const idempotencyKey =
      typeof p.idempotencyKey === "string" && p.idempotencyKey.trim().length > 0 ? p.idempotencyKey.trim() : undefined;
    const startTurn = p.startTurn === true;
    const parsedSessionOverrides = parseChatSessionOverrides(p.sessionOverrides);
    const extraSystemPrompt =
      typeof p.extraSystemPrompt === "string" && p.extraSystemPrompt.trim().length > 0
        ? p.extraSystemPrompt
        : undefined;

    if (!sessionKey || !message.trim() || !role) {
      respond(false, {
        error: "invalid_params",
        message: "sessionKey, message, and role ('user' or 'assistant') are required",
      });
      return;
    }
    if (startTurn && (role !== "user" || !idempotencyKey)) {
      respond(false, {
        error: "invalid_params",
        message: "startTurn requires a user message and a stable idempotencyKey",
      });
      return;
    }
    if (!parsedSessionOverrides.ok) {
      respond(false, {
        error: "invalid_params",
        message: parsedSessionOverrides.message,
      });
      return;
    }
    if (p.sessionOverrides !== undefined && !startTurn) {
      respond(false, {
        error: "invalid_params",
        message: "sessionOverrides can only be used when startTurn is true",
      });
      return;
    }
    if (p.extraSystemPrompt !== undefined && typeof p.extraSystemPrompt !== "string") {
      respond(false, {
        error: "invalid_params",
        message: "extraSystemPrompt must be a string",
      });
      return;
    }
    if (p.extraSystemPrompt !== undefined && !startTurn) {
      respond(false, {
        error: "invalid_params",
        message: "extraSystemPrompt can only be used when startTurn is true",
      });
      return;
    }
    let canonicalRequestedSessionKey = sessionKey;
    try {
      canonicalRequestedSessionKey = resolveSessionStoreKey({ cfg: loadConfig(), sessionKey }) || sessionKey;
    } catch {
      // Synthetic unit tests may mock config/session lookup without a config store.
    }
    // An Arc app's connection never writes into a chat another instance opened, whose owner door gives a turn the
    // owner's authority. The gate has refused it the agent's words, a system prompt and session overrides already;
    // this one needs the session store (`apps/permissions/`). Its queued message carries the app's provenance (below).
    const appRefusal = appHostedChatRefusal(
      client,
      () => isA2aHostedSessionKeyShape(canonicalRequestedSessionKey) || isA2aHostedChat(canonicalRequestedSessionKey),
    );
    if (appRefusal) {
      respond(false, appRefusal.payload, appRefusal.error);
      return;
    }
    const nonOwnerDevice = isNonOwnerDeviceConnection(client);
    if (
      nonOwnerDevice &&
      (isA2aHostedSessionKeyShape(canonicalRequestedSessionKey) || isA2aHostedChat(canonicalRequestedSessionKey))
    ) {
      respond(false, {
        error: "owner_only",
        message: "Only an owner connection may write to a hosted chat.",
      });
      return;
    }
    if (nonOwnerDevice && role !== "user") {
      respond(false, {
        error: "owner_only",
        message: "Only an owner connection may append assistant messages.",
      });
      return;
    }
    if (nonOwnerDevice && !startTurn) {
      respond(false, {
        error: "owner_only",
        message: "Only an owner connection may append messages without starting a turn.",
      });
      return;
    }

    try {
      if (role === "user" && isChatUiClient(client?.connect?.client)) {
        // A jailed agent's chat: the operator's web uploads move into the
        // chat's own folder, where its run can read them. Only the chat UI's
        // own send.
        const placed = await placeJailedChatWebUploads({ cfg: loadConfig(), sessionKey, message });
        if (placed !== message) {
          displayText = displayText === message ? placed : displayText;
          message = placed;
        }
      }
      const extractedUserMessage = role === "user" ? extractAttachmentManifestFromText(message) : undefined;
      const inlineUserText = role === "user" ? extractInlineUserTextForLimit(message) : undefined;
      const inlineUserTurnRejection = inlineUserText ? getInlineUserTurnRejection(inlineUserText) : undefined;
      const newSessionMessageOrigin =
        nonOwnerDevice || appIsTheOperator(client) === false ? ("api" as const) : undefined;
      const { agentId, sessionId, filePath, created, playerOneSessionVersion } = newSessionMessageOrigin
        ? await ensureAppendableSession(sessionKey, { newSessionMessageOrigin })
        : await ensureAppendableSession(sessionKey);
      let canonicalSessionKey = canonicalRequestedSessionKey;
      try {
        const loadedCanonicalKey = loadSessionEntry(sessionKey).canonicalKey;
        if (loadedCanonicalKey && loadedCanonicalKey !== sessionKey) {
          canonicalSessionKey = loadedCanonicalKey;
        }
      } catch {
        // Synthetic unit tests may mock session files without a session-store entry.
      }
      if (nonOwnerDevice && (isA2aHostedSessionKeyShape(canonicalSessionKey) || isA2aHostedChat(canonicalSessionKey))) {
        respond(false, {
          error: "owner_only",
          message: "Only an owner connection may write to a hosted chat.",
        });
        return;
      }
      if (inlineUserTurnRejection) {
        const warning = await appendSystemEntryInSessionLane({
          sessionKey,
          type: "inline-user-turn-rejected",
          severity: "warn",
          text: formatInlineUserTurnRejection(inlineUserTurnRejection),
          data: {
            attemptedBytes: inlineUserTurnRejection.attemptedBytes,
            limitBytes: inlineUserTurnRejection.limitBytes,
          },
          ...(idempotencyKey ? { idempotencyKey: `${idempotencyKey}:inline-user-turn-rejected` } : {}),
        });
        if (!warning.ok) {
          context.logGateway.warn(
            `chat.appendMessage: inline user-turn warning persistence failed: ${warning.error ?? "unknown error"}`,
          );
        }
        respondInlineUserTurnRejection(respond, inlineUserTurnRejection);
        return;
      }
      // The key was stamped on the entry and never read back, so the same key
      // twice appended twice (#132). It is checked where it is written, and
      // through the one module that answers this question -- a bounded tail
      // read, not a transcript scan and nothing held in memory. A repeat
      // answers the first append's entry id and writes nothing: no second row,
      // no second session-index bump. The startTurn path is not this path; its
      // duplicates are already caught by the durable queue's receipt.
      if (!startTurn && idempotencyKey) {
        const alreadyAppended =
          (await findIdempotentEntryInTranscriptTail(filePath, idempotencyKey)) ??
          (await findClientMessageInTranscriptTail(filePath, idempotencyKey));
        if (alreadyAppended) {
          respond(true, {
            ok: true,
            ...(alreadyAppended.entryId ? { messageId: alreadyAppended.entryId } : {}),
            sessionId,
            createdSession: created,
          });
          return;
        }
      }
      if (startTurn && idempotencyKey) {
        const duplicate = await findDuplicateClientMessageId({
          sessionKey: canonicalSessionKey,
          aliasSessionKeys: [sessionKey],
          candidateIds: [idempotencyKey],
          transcriptPath: filePath,
          allowDroppedReceipt: true,
        });
        if (duplicate) {
          respond(false, undefined, duplicateMessageIdErrorShape());
          return;
        }
      }
      let finalMessage = message;
      let effectiveDisplayText = displayText;
      let forwardedAttachments: DurableChatAttachmentRef[] | undefined;
      if (extractedUserMessage) {
        const extracted = extractedUserMessage;
        if (extracted.attachments.length > 0) {
          const hasGenericAudioAttachment = extracted.attachments.some(
            (attachment) => attachment.mimeType.startsWith("audio/") && attachment.origin !== "voice-recorder",
          );
          if (hasGenericAudioAttachment && startTurn) {
            await requireChatAttachmentRefsAccess(extracted.attachments, {
              agentId,
              sessionKey,
            });
            forwardedAttachments = extracted.attachments.map((attachment) => ({
              workspaceId: attachment.workspaceId,
              path: attachment.path,
              fileName: attachment.fileName,
              mimeType: attachment.mimeType,
              size: attachment.size,
              // A voice note sent beside an uploaded file stays a voice note, so
              // the preprocessor transcribes it in the operator's language.
              ...(attachment.origin === "voice-recorder" ? { origin: attachment.origin } : {}),
            }));
          } else {
            const hasAudioAttachment = extracted.attachments.some((attachment) =>
              attachment.mimeType.startsWith("audio/"),
            );
            // The recording's turn, by the dictation door's rule: the connection's owner authority and the chat (T-1207).
            const recordingTurn = resolveDictationTurnUseContext({ client, sessionKey, agentId });
            let poolRefusal: string | undefined;
            const transcripts = await runInTurnUseScope(recordingTurn, () =>
              transcribeAudioAttachmentRefs(extracted.attachments, {
                config: loadConfig(),
                agentId,
                sessionKey,
                logger: context.logGateway,
                onPoolRefusal: (refusal) => {
                  poolRefusal ??= refusal;
                },
              }),
            );
            if (hasAudioAttachment && transcripts.length === 0) {
              // When the chat's account pool is why, the sender is told so; else the generic failure.
              respond(false, {
                error: "transcription_failed",
                message: poolRefusal ?? RECORDING_TRANSCRIPTION_FAILED,
              });
              return;
            }
            if (transcripts.length > 0) {
              const cleanedText = extracted.text
                .replace(/^\[Audio message\]\s*/i, "")
                .replace(/^voice note\s*/i, "")
                .trim();
              const transcriptText = transcripts.join("\n\n");
              const resolvedText = cleanedText ? `${transcriptText}\n\n${cleanedText}` : transcriptText;
              finalMessage = appendAttachmentManifestToText(resolvedText, extracted.attachments);
              effectiveDisplayText = resolvedText;
            }
          }
        }
      }

      if (startTurn) {
        // THE OWNER, PRIVATELY, IN A CHAT ANOTHER INSTANCE OPENED. This is the
        // one way a local person's message takes a turn there, and it behaves
        // like any message in a chat: it starts a turn when the chat is idle
        // and JOINS the turn that is running when one is, the other instance's
        // included (operator, 2026-09-21: "anything can interrupt though
        // right? ... why not interrupt?"). Joined mid-turn it reaches the model
        // under the owner's marker as it does at the head of a turn
        // (`agents/steering.ts`). Neither the MESSAGE nor the agent's answer to
        // it crosses: the one reader of what crosses sends the agent's explicit
        // `teammate` sends and nothing else (`a2a/conversation/reply-source.ts`).
        // The owner's block is what the hosted-chat guard in the `agent` method
        // admits the turn on, so it is written through its own door and never
        // by a caller's say-so.
        const isSoftwareCaller = isPlatformCallerClient(client);
        const hostedChat = isA2aHostedChat(canonicalSessionKey);
        const hostedOwner = !isSoftwareCaller && !nonOwnerDevice && hostedChat;
        if (hostedOwner && a2aHostedCrossing(canonicalSessionKey) === "capture") {
          // THE DOOR IS SHUT WHERE THE ANSWER WOULD CROSS. A jailed agent's chat
          // still reaches the other side by the agent's reply, so its answer to
          // the owner would be read over there. Refused in words, before
          // anything is queued or written.
          respond(false, { error: "no_return_channel", message: A2A_CAPTURE_CHAT_OWNER_REFUSAL });
          return;
        }
        const receipt = await (hostedOwner ? deliverA2aHostedOwnerSessionInput : sessionInput.deliver)({
          sessionKey: canonicalSessionKey,
          idempotencyKey: idempotencyKey!,
          input: {
            kind: "user",
            text: finalMessage,
            inlineTextBytes: Buffer.byteLength(inlineUserText ?? message, "utf8"),
            ...(hostedOwner
              ? { inputProvenance: A2A_HOSTED_OWNER_PROVENANCE }
              : nonOwnerDevice
                ? { inputProvenance: { ...NON_OWNER_DEVICE_INPUT_PROVENANCE } }
                : {}),
            ...appSenderFields(client).queuedInput,
            ...platformCallerSenderFields(client).queuedInput,
            ...(!nonOwnerDevice && parsedSessionOverrides.value
              ? { sessionOverrides: parsedSessionOverrides.value }
              : {}),
            ...(forwardedAttachments ? { attachments: forwardedAttachments } : {}),
            ...(!nonOwnerDevice && extraSystemPrompt ? { extraSystemPrompt } : {}),
          },
          // `interrupt`, not `allow`: the peer's row holds the chat's head for
          // the whole turn it started, and an ordinary row behind it is not
          // looked at until that turn ends, so `allow` never joined anything.
          // `interrupt` claims this row by id and offers it to the running turn.
          // Every other caller of this method keeps the dedicated turn it has
          // always reserved.
          steerMode: hostedOwner ? "interrupt" : "defer",
        });
        if (receipt.status === "processed" || receipt.status === "duplicate") {
          respond(false, undefined, duplicateMessageIdErrorShape());
          return;
        }
        if (shouldRecordHostedChatAppendParticipation({ hostedOwner, client })) {
          void recordOperatorParticipation({ sessionKey: canonicalSessionKey, agentId, client }).catch(
            (error: unknown) => {
              context.logGateway.warn(
                `operator participation index failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            },
          );
        }
        respond(true, {
          ok: true,
          deliveryId: receipt.deliveryId,
          deliveryStatus: receipt.status,
          sessionId,
          createdSession: created,
        });
        return;
      }

      const appendProvenance =
        appSenderFields(client).queuedInput.inputProvenance ??
        platformCallerSenderFields(client).queuedInput.inputProvenance;
      const appendSenderIsOperator =
        !isPlatformCallerClient(client) &&
        appendProvenance === undefined &&
        Array.isArray(client?.connect?.scopes) &&
        client.connect.scopes.includes(ADMIN_SCOPE);
      const userPromptNote =
        role === "user"
          ? checkChatAppendUserPromptAnswer({
              text: finalMessage,
              provenance: appendProvenance,
              senderIsOperator: appendSenderIsOperator,
              transcriptPath: () => filePath,
              sessionKey,
            })
          : undefined;

      const timestamp = Date.now();
      // Append through the runtime's own pi (plugin-sdk seam) rather than a
      // plugin-bundled copy of pi-coding-agent — one canonical SessionManager,
      // so the write format can never drift from what the runtime reads.
      const appendedMessage = buildAppendedTranscriptMessage({
        role,
        message: finalMessage,
        timestamp,
        idempotencyKey,
      });
      const messageId = appendTranscriptMessage(filePath, appendedMessage as TranscriptAppendableMessage);
      if (role === "user" && idempotencyKey) {
        recordAcceptedClientMessageIds({
          sessionKey: canonicalSessionKey,
          candidateIds: [idempotencyKey],
        });
      }

      if (userPromptNote) {
        const persistedNote = await appendSystemEntryInSessionLane({
          sessionKey,
          type: userPromptNote.type,
          severity: "warn",
          text: userPromptNote.text,
          data: userPromptNote.data,
          ...(idempotencyKey
            ? { idempotencyKey: `${idempotencyKey}:${userPromptNote.idempotencyKey ?? userPromptNote.type}` }
            : {}),
        });
        if (!persistedNote.ok) {
          context.logGateway.warn(
            `chat.appendMessage: user-prompt-answer-unverified persistence failed: ${persistedNote.error ?? "unknown error"}`,
          );
        }
      }

      sessionIndexOnStart({
        sessionKey,
        sessionId,
        agentId,
        playerOneSessionVersion,
      });
      // An appended row is never a card's stamped answer: forged-marker
      // neutralization, silent-token/marker stripping, team-chat display
      // visibility, and unread eligibility all run through the shared rule.
      const visibility = evaluateTranscriptMessageVisibility({
        sessionKey,
        agentId,
        message: appendedMessage,
        textOverride: effectiveDisplayText,
      });
      sessionIndexOnMessage({
        sessionKey,
        text: visibility.hidden ? visibility.rawText : visibility.visibleText,
        role,
        agentId,
        ...(visibility.hidden ? { internal: true } : {}),
        unread: visibility.unread,
      });
      emitSessionIndexUpdated(sessionKey, { action: "append_message", agentId, role });

      respond(true, {
        ok: true,
        messageId,
        sessionId,
        createdSession: created,
      });
    } catch (err: any) {
      const inlineUserTurnRejection = readInlineUserTurnRejection(err);
      if (inlineUserTurnRejection) {
        respond(false, {
          error: INLINE_USER_TURN_REJECTED_CODE,
          message: inlineUserTurnRejection.message,
          details: {
            inlineUserTurnRejected: true,
            code: INLINE_USER_TURN_REJECTED_CODE,
            attemptedBytes: inlineUserTurnRejection.attemptedBytes,
            limitBytes: inlineUserTurnRejection.limitBytes,
          },
        });
        return;
      }
      respond(false, {
        error: "append_failed",
        message: err?.message ?? "Failed to append message to session transcript",
      });
    }
  },
};
