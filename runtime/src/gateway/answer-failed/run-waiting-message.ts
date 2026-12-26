/**
 * Answers a message that is already in the transcript, on the one account a card named. The message isn't written
 * again, and nothing but that account and model is asked (`AgentCommandOpts.storedTurn`).
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import { registerAgentRunContext } from "../../infra/agent-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { CommandLaneCancelledError } from "../../process/command-queue.js";
import { readTranscriptEntries } from "../../ui-cards/transcript-entries.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { clearAcceptPending } from "../accept-pending.js";
import { persistChatRequestFailureInSessionLane } from "../chat-request-failure.js";
import { GATEWAY_CLIENT_CAPS, hasGatewayClientCap } from "../protocol/client-info.js";
import { dispatchAgentRunFromGateway, emitSessionsChanged } from "../server-methods/agent.js";
import type { GatewayClient, GatewayRequestContext } from "../server-methods/types.js";
import { recordPressNotSent } from "./press-record.js";
import { type AnswerChoice, type CardStep, chatWentOnAfter } from "./stored-card.js";

const log = createSubsystemLogger("gateway/answer-failed");

/** What stands between a press and its message leaving Arc. */
export type WaitingMessageGuard = {
  stillWaits: () => Promise<void>;
  beforeSummary: () => Promise<void>;
  /** True while no request can have left: neither check has let the run through. */
  nothingLeft: () => boolean;
};

/**
 * Asked when the run has the chat to itself, before it reads the transcript: a message that got in between the press
 * and the run is never answered in the place of the one that waited. The turn then ends as one that a newer message
 * replaced, which is no failure of the model or the account. A run asks once; its later tries go on from its own work.
 */
export function guardWaitingMessage(transcriptPath: string, entryId: string): WaitingMessageGuard {
  let started = false;
  let summarized = false;
  const check = async () => {
    const entries = (await readTranscriptEntries(transcriptPath)) ?? [];
    if (chatWentOnAfter(entries, entryId, summarized)) {
      throw new CommandLaneCancelledError("a newer message came before the one this press answers");
    }
  };
  return {
    stillWaits: async () => {
      if (!started) {
        await check();
        started = true;
      }
    },
    beforeSummary: async () => {
      await check();
      summarized = true;
    },
    nothingLeft: () => !started && !summarized,
  };
}

type WaitingRun = {
  chat: { sessionKey: string; agentId: string; sessionId: string; cfg: PlayerOneConfig };
  transcriptPath: string;
  entryId: string;
  choice: AnswerChoice;
  step: CardStep;
  text: string;
  runId: string;
  client: GatewayClient | null;
  context: GatewayRequestContext;
};

/** For a press whose card couldn't be written: without this, nobody learns that nothing was sent. */
const NOT_SENT = "Arc couldn't answer this message. Nothing was sent. Send the message again.";

async function sayNotSent(place: { transcriptPath: string; sessionKey: string; entryId: string; runId: string }) {
  const written = await recordPressNotSent(place).catch((error: unknown) => {
    log.warn(`evt=press_not_sent_not_recorded error=${error instanceof Error ? error.name : typeof error}`);
    return false;
  });
  if (!written) {
    // One notice for one run: a failure that was written for it already stands in its place.
    await persistChatRequestFailureInSessionLane({
      sessionKey: place.sessionKey,
      message: "",
      idempotencyKey: place.runId,
      rawError: NOT_SENT,
      startRefused: true,
    });
  }
}

/**
 * Starts the run. When it ends and nothing can have left, the card says that the message was not sent. A failure with
 * a reason of its own leaves that in the chat too, as for any message.
 */
export function runWaitingMessage(params: WaitingRun): void {
  const { chat, transcriptPath, entryId, runId, context } = params;
  const { sessionKey } = chat;
  const guard = guardWaitingMessage(transcriptPath, entryId);
  const settle = () => {
    if (guard.nothingLeft()) {
      void sayNotSent({ transcriptPath, sessionKey, entryId, runId }).catch((error: unknown) =>
        log.warn(`evt=press_not_sent_not_said error=${error instanceof Error ? error.name : typeof error}`),
      );
    }
  };
  try {
    startRun(params, guard, settle);
  } catch (error) {
    log.warn(`evt=press_run_not_started error=${error instanceof Error ? error.name : typeof error}`);
    context.chatAbortControllers.delete(runId);
    clearAcceptPending({ sessionKey, runId });
    settle();
  }
  try {
    emitSessionsChanged(context, { sessionKey, reason: "send" });
  } catch (error) {
    log.warn(`evt=press_run_not_announced error=${error instanceof Error ? error.name : typeof error}`);
  }
}

function startRun(params: WaitingRun, guard: WaitingMessageGuard, settle: () => void): void {
  const { chat, step, runId, client, context } = params;
  const { sessionKey } = chat;
  const connId = client?.connId;
  // The card's press is the owner's own, from their chat page (`pressFailedAnswerCard`).
  const inputProvenance = { kind: "external_user" as const, sourceChannel: INTERNAL_MESSAGE_CHANNEL };
  if (sessionKey === resolveAgentMainSessionKey({ cfg: chat.cfg, agentId: chat.agentId })) {
    context.addChatRun(runId, { sessionKey, clientRunId: runId });
  }
  registerAgentRunContext(runId, {
    sessionKey,
    inputProvenance,
    ...(connId ? { initiatorConnId: connId } : {}),
  });
  if (connId && hasGatewayClientCap(client?.connect?.caps, GATEWAY_CLIENT_CAPS.TOOL_EVENTS)) {
    context.registerToolEventRecipient(runId, connId);
  }
  dispatchAgentRunFromGateway({
    client,
    context,
    runId,
    idempotencyKey: runId,
    // The press was answered when it was written on the card, and the reply arrives in the chat. This is the run's end,
    // after any failure of it was written.
    respond: settle,
    ingressOpts: {
      // Read for the run's size and its hooks. The model gets the stored message.
      message: params.text || "(attachment)",
      provider: step.provider,
      model: `${step.model}@${step.profileId}`,
      allowModelOverride: true,
      allowCatalogModelOverride: true,
      storedTurn: {
        onlyAccount: {
          profileId: step.profileId,
          ...(params.choice === "again" ? { evenPausedByArc: true as const } : {}),
        },
        stillWaits: guard.stillWaits,
        beforeSummary: guard.beforeSummary,
        nothingLeft: guard.nothingLeft,
      },
      sessionId: chat.sessionId,
      sessionKey,
      runId,
      deliver: false,
      channel: INTERNAL_MESSAGE_CHANNEL,
      messageChannel: INTERNAL_MESSAGE_CHANNEL,
      runContext: {
        messageChannel: INTERNAL_MESSAGE_CHANNEL,
        turnSource: { provider: INTERNAL_MESSAGE_CHANNEL },
      },
      inputProvenance,
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      parseInlineDirectives: false,
      allowGatewaySubagentBinding: true,
    },
  });
}
