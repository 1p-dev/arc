import { runBtwSideQuestion } from "../../agents/btw.js";
import { isVoiceCallExtensionSessionKey } from "../../agents/tools/policy/inside-session.js";
import { extractBtwQuestion } from "./btw-command.js";
import { handCommandToHarness, rejectUnauthorizedCommand } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";
import { commandFailureText } from "./failure-reply.js";

const BTW_USAGE = "Usage: /btw <side question>";

export const handleBtwCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }
  const question = extractBtwQuestion(params.command.commandBodyNormalized);
  if (question === null) {
    return null;
  }
  const handedOver = question ? handCommandToHarness(params) : null;
  if (handedOver) {
    return handedOver;
  }
  const unauthorized = rejectUnauthorizedCommand(params, "/btw");
  if (unauthorized) {
    return unauthorized;
  }

  if (!question) {
    return {
      shouldContinue: false,
      reply: { text: BTW_USAGE },
    };
  }

  if (!params.sessionEntry?.sessionId) {
    return {
      shouldContinue: false,
      reply: { text: "⚠️ /btw requires an active session with existing context." },
    };
  }

  if (!params.agentDir) {
    return {
      shouldContinue: false,
      reply: {
        text: "⚠️ /btw is unavailable because the active agent directory could not be resolved.",
      },
    };
  }

  try {
    await params.typing?.startTypingLoop();
    const telephonyTurn =
      isVoiceCallExtensionSessionKey(params.sessionKey) ||
      params.ctx.Provider === "telephony" ||
      params.ctx.Provider === "voice-call";
    const reply = await runBtwSideQuestion({
      cfg: params.cfg,
      agentDir: params.agentDir,
      ...(params.route ? { route: params.route } : {}),
      ...(params.modelChoice ? { modelChoice: params.modelChoice } : {}),
      ...(params.waitingPickAlone ? { waitingPickAlone: params.waitingPickAlone } : {}),
      ...(params.missingExtensionPin ? { missingExtensionPin: params.missingExtensionPin } : {}),
      provider: params.provider,
      model: params.model,
      question,
      sessionEntry: params.sessionEntry,
      sessionStore: params.sessionStore,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
      // BTW is intentionally a quick side question, so do not inherit slower
      // session-level think/reasoning settings from the main run.
      resolvedThinkLevel: "off",
      resolvedReasoningLevel: "off",
      blockReplyChunking: params.blockReplyChunking,
      resolvedBlockStreamingBreak: params.resolvedBlockStreamingBreak,
      opts: params.opts,
      isNewSession: false,
      senderIsOwner: params.command.senderIsOwner,
      ...(telephonyTurn ? { telephonyTurn: true } : {}),
    });
    return {
      shouldContinue: false,
      reply: reply ? { ...reply, btw: { question } } : reply,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message.trim() : "";
    const shown = `⚠️ /btw failed${message ? `: ${message}` : "."}`;
    return {
      shouldContinue: false,
      reply: {
        text: commandFailureText(params, { shown, reason: message || shown, error, runId: params.opts?.runId }),
        btw: { question },
        isError: true,
      },
    };
  }
};
