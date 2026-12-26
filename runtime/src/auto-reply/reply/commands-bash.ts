import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { handleBashChatCommand } from "./bash-command.js";
import { commandChatIsOutside, rejectUnauthorizedCommand, requireChannelOwnerCommand } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";

export const handleBashCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }
  const { command } = params;
  const bashSlashRequested =
    command.commandBodyNormalized === "/bash" || command.commandBodyNormalized.startsWith("/bash ");
  const bashBangRequested = command.commandBodyNormalized.startsWith("!");
  const canUseBangShortcut = isInternalMessageChannel(command.channel) || command.senderIsOwner === true;
  if (!bashSlashRequested && !(bashBangRequested && command.isAuthorizedSender && canUseBangShortcut)) {
    return null;
  }
  const unauthorized = rejectUnauthorizedCommand(params, "/bash");
  if (unauthorized) {
    return unauthorized;
  }
  const channelOwnerRefusal = requireChannelOwnerCommand(params, "/bash");
  if (channelOwnerRefusal) {
    return channelOwnerRefusal;
  }
  const reply = await handleBashChatCommand({
    ctx: params.ctx,
    cfg: params.cfg,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    isGroup: params.isGroup,
    elevated: params.elevated,
    hideElevatedDiagnostics: commandChatIsOutside(params),
  });
  return { shouldContinue: false, reply };
};
