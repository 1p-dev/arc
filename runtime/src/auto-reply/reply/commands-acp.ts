import { isOwnerAppProvenance } from "../../apps/permissions/index.js";
import { logVerbose } from "../../globals.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { requireChannelOwnerCommand, requireDirectOwnerCommand } from "./command-gates.js";
import { handleAcpDoctorAction, handleAcpInstallAction, handleAcpSessionsAction } from "./commands-acp/diagnostics.js";
import {
  ACP_DIAGNOSTIC_ACTIONS,
  ACP_SESSION_ACTIONS,
  acpDiagnosticActionBlock,
  acpSessionActionScopeBlock,
} from "./commands-acp/gate.js";
import { handleAcpCancelAction, handleAcpCloseAction, handleAcpSteerAction } from "./commands-acp/lifecycle.js";
import {
  handleAcpCwdAction,
  handleAcpModelAction,
  handleAcpPermissionsAction,
  handleAcpResetOptionsAction,
  handleAcpSetAction,
  handleAcpSetModeAction,
  handleAcpStatusAction,
  handleAcpTimeoutAction,
} from "./commands-acp/runtime-options.js";
import { COMMAND, type AcpAction, resolveAcpAction, resolveAcpHelpText, stopWithText } from "./commands-acp/shared.js";
import type { CommandHandler, CommandHandlerResult, HandleCommandsParams } from "./commands-types.js";

type AcpActionHandler = (params: HandleCommandsParams, tokens: string[]) => Promise<CommandHandlerResult>;

const ACP_ACTION_HANDLERS: Record<Exclude<AcpAction, "help">, AcpActionHandler> = {
  cancel: handleAcpCancelAction,
  steer: handleAcpSteerAction,
  close: handleAcpCloseAction,
  status: handleAcpStatusAction,
  "set-mode": handleAcpSetModeAction,
  set: handleAcpSetAction,
  cwd: handleAcpCwdAction,
  permissions: handleAcpPermissionsAction,
  timeout: handleAcpTimeoutAction,
  model: handleAcpModelAction,
  "reset-options": handleAcpResetOptionsAction,
  doctor: handleAcpDoctorAction,
  install: async (params, tokens) => handleAcpInstallAction(params, tokens),
  sessions: async (params, tokens) => handleAcpSessionsAction(params, tokens),
};

export const handleAcpCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }

  const normalized = params.command.commandBodyNormalized;
  if (!normalized.startsWith(COMMAND)) {
    return null;
  }

  if (!params.command.isAuthorizedSender) {
    logVerbose(`Ignoring /acp from unauthorized sender: ${params.command.senderId || "<unknown>"}`);
    return { shouldContinue: false };
  }

  const rest = normalized.slice(COMMAND.length).trim();
  const tokens = rest.split(/\s+/).filter(Boolean);
  const action = resolveAcpAction(tokens);
  if (action === "help") {
    return stopWithText(resolveAcpHelpText());
  }

  // Every action on a session needs operator.admin on every channel; the session it names then meets the check a
  // message to a harness meets, as `targets.ts` resolves it (`commands-acp/gate.ts`).
  if (ACP_SESSION_ACTIONS.has(action)) {
    const scopeBlock = acpSessionActionScopeBlock(params, action);
    if (scopeBlock) {
      return scopeBlock;
    }
  }

  if (action === "sessions" || action === "doctor" || action === "install") {
    const channelOwnerRefusal = requireChannelOwnerCommand(params, `${COMMAND} ${action}`);
    if (channelOwnerRefusal) {
      return channelOwnerRefusal;
    }
  }

  // The others (sessions, doctor, install) name no session: only the owner in a direct chat or admin web chat, or an
  // owner app on the internal channel.
  const ownerAppOnInternalChannel =
    isInternalMessageChannel(params.command.channel) && isOwnerAppProvenance(params.ctx.InputProvenance);
  if (!ownerAppOnInternalChannel) {
    const ownerRefusal = requireDirectOwnerCommand(params, `${COMMAND} ${action}`);
    if (ownerRefusal) {
      return ownerRefusal;
    }
  }

  // Diagnostic and setup actions are available to the operator on the dashboard and in their own channel DM.
  if (ACP_DIAGNOSTIC_ACTIONS.has(action)) {
    const diagnosticBlock = acpDiagnosticActionBlock(params, action);
    if (diagnosticBlock) {
      return diagnosticBlock;
    }
  }

  const handler = ACP_ACTION_HANDLERS[action];
  return handler ? await handler(params, tokens) : stopWithText(resolveAcpHelpText());
};
