import { logVerbose } from "../../globals.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { isNonUserReplyTurn } from "../command-auth.js";
import { shouldHandleTextCommands } from "../commands-registry.js";
import type { CommandHandler, CommandHandlerResult, HandleCommandsParams } from "./commands-types.js";

let commandHandlersRuntimePromise: Promise<typeof import("./commands-handlers.runtime.js")> | null = null;

function loadCommandHandlersRuntime() {
  commandHandlersRuntimePromise ??= import("./commands-handlers.runtime.js");
  return commandHandlersRuntimePromise;
}

let HANDLERS: CommandHandler[] | null = null;

export async function handleCommands(params: HandleCommandsParams): Promise<CommandHandlerResult> {
  if (HANDLERS === null) {
    HANDLERS = (await loadCommandHandlersRuntime()).loadCommandHandlers();
  }
  if (!isNonUserReplyTurn(params.ctx, params.opts) && params.ctx.UiResponse === undefined) {
    // There is no `/new` or `/reset`: message text never resets a chat, so either
    // is words to the model like any other text (operator ruling, 2026-09-24).
    const allowTextCommands = shouldHandleTextCommands({
      cfg: params.cfg,
      surface: params.command.surface,
      commandSource: params.ctx.CommandSource,
    });

    for (const handler of HANDLERS) {
      const result = await handler(params, allowTextCommands);
      if (result) {
        return result;
      }
    }
  }

  const sendPolicy = resolveSendPolicy({
    cfg: params.cfg,
    entry: params.sessionEntry,
    sessionKey: params.sessionKey,
    channel: params.sessionEntry?.channel ?? params.command.channel,
    chatType: params.sessionEntry?.chatType,
  });
  if (sendPolicy === "deny") {
    logVerbose(`Send blocked by policy for session ${params.sessionKey ?? "unknown"}`);
    return { shouldContinue: false };
  }

  return { shouldContinue: true };
}
