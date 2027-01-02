/**
 * Plugin Command Handler
 *
 * Handles commands registered by plugins, bypassing the LLM agent.
 * This handler is called before built-in command handlers.
 */

import {
  executePluginCommand,
  isOwnerOnlyPluginCommandInvocation,
  matchPluginCommand,
} from "../../plugins/commands.js";
import { requireChannelOwnerCommand } from "./command-gates.js";
import type { CommandHandler, CommandHandlerResult } from "./commands-types.js";

/**
 * Handle plugin-registered commands.
 * Returns a result if a plugin command was matched and executed,
 * or null to continue to the next handler.
 */
export const handlePluginCommand: CommandHandler = async (
  params,
  allowTextCommands,
): Promise<CommandHandlerResult | null> => {
  const { command, cfg } = params;

  if (!allowTextCommands) {
    return null;
  }

  // Try to match a plugin command
  const match = matchPluginCommand(command.commandBodyNormalized);
  if (!match) {
    return null;
  }

  const isOwnerOnlyPlugin = isOwnerOnlyPluginCommandInvocation({
    pluginId: match.command.pluginId,
    commandName: match.command.name,
    args: match.args,
  });
  if (match.command.requireAuth !== false && !command.isAuthorizedSender && params.isGroup) {
    return { shouldContinue: false };
  }
  if (match.command.requireAuth !== false && isOwnerOnlyPlugin && command.isAuthorizedSender) {
    const channelOwnerRefusal = requireChannelOwnerCommand(params, `/${match.command.name}`);
    if (channelOwnerRefusal) {
      return channelOwnerRefusal;
    }
  }

  // Execute the plugin command (always returns a result)
  const result = await executePluginCommand({
    command: match.command,
    args: match.args,
    senderId: command.senderId,
    channel: command.channel,
    channelId: command.channelId,
    isAuthorizedSender: command.isAuthorizedSender,
    gatewayClientScopes: params.ctx.GatewayClientScopes,
    gatewayClientDeviceId: params.ctx.GatewayClientDeviceId,
    commandBody: command.commandBodyNormalized,
    config: cfg,
    from: command.from,
    to: command.to,
    accountId: params.ctx.AccountId ?? undefined,
    messageThreadId:
      typeof params.ctx.MessageThreadId === "string" || typeof params.ctx.MessageThreadId === "number"
        ? params.ctx.MessageThreadId
        : undefined,
  });

  return {
    shouldContinue: false,
    reply: result,
  };
};
