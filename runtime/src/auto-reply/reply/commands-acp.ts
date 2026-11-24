import { logVerbose } from "../../globals.js";
import { requireGatewayClientScope, requireGatewayClientScopeForInternalChannel } from "./command-gates.js";
import { handleAcpDoctorAction, handleAcpInstallAction, handleAcpSessionsAction } from "./commands-acp/diagnostics.js";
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

const ACP_MUTATING_ACTIONS = new Set<AcpAction>([
  "cancel",
  "steer",
  "close",
  "status",
  "set-mode",
  "set",
  "cwd",
  "permissions",
  "timeout",
  "model",
  "reset-options",
]);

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

  // A steer gives an unsandboxed coding harness work, so it needs operator.admin on every channel, not only on the
  // internal one (Frank, 23 Nov 2026). The steer itself then meets the floor every message to a harness meets
  // (`commands-acp/lifecycle.ts`, `runAcpSteer`).
  if (action === "steer") {
    const scopeBlock = requireGatewayClientScope(params, {
      label: "/acp steer",
      allowedScopes: ["operator.admin"],
      missingText:
        "/acp steer gives a coding harness work, so it needs operator.admin. Send it from the dashboard, signed in as the operator; it is refused on every other channel.",
    });
    if (scopeBlock) {
      return scopeBlock;
    }
  } else if (ACP_MUTATING_ACTIONS.has(action)) {
    const scopeBlock = requireGatewayClientScopeForInternalChannel(params, {
      label: "/acp",
      allowedScopes: ["operator.admin"],
      missingText: "This /acp action requires operator.admin on the internal channel.",
    });
    if (scopeBlock) {
      return scopeBlock;
    }
  }

  const handler = ACP_ACTION_HANDLERS[action];
  return handler ? await handler(params, tokens) : stopWithText(resolveAcpHelpText());
};
