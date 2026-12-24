import type { CommandFlagKey } from "../../config/commands.js";
import { isCommandFlagEnabled } from "../../config/commands.js";
import { logVerbose } from "../../globals.js";
import { redactIdentifier } from "../../logging/redact-identifier.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { ReplyPayload } from "../types.js";
import type { CommandHandlerResult, HandleCommandsParams } from "./commands-types.js";

function buildNativeCommandGateReply(text: string): CommandHandlerResult {
  return {
    shouldContinue: false,
    reply: { text },
  };
}

export function rejectUnauthorizedCommand(
  params: HandleCommandsParams,
  commandLabel: string,
): CommandHandlerResult | null {
  if (params.command.isAuthorizedSender) {
    return null;
  }
  logVerbose(`Ignoring ${commandLabel} from unauthorized sender: ${redactIdentifier(params.command.senderId)}`);
  if (params.ctx.CommandSource === "native") {
    return buildNativeCommandGateReply("You are not authorized to use this command.");
  }
  return { shouldContinue: false };
}

export function rejectNonOwnerCommand(params: HandleCommandsParams, commandLabel: string): CommandHandlerResult | null {
  if (params.command.senderIsOwner) {
    return null;
  }
  logVerbose(`Ignoring ${commandLabel} from non-owner sender: ${redactIdentifier(params.command.senderId)}`);
  if (params.ctx.CommandSource === "native") {
    return buildNativeCommandGateReply("You are not authorized to use this command.");
  }
  return { shouldContinue: false };
}

export function buildChannelOwnerRefusalText(commandLabel: string, channel?: string): string {
  const normalizedChannel = channel?.trim().toLowerCase();
  if (normalizedChannel === "email" || normalizedChannel === "irc" || normalizedChannel === "internet-relay-chat") {
    return `Only the owner can run ${commandLabel} here. Open the web app to run it.`;
  }
  const channelExample = normalizedChannel ? `${normalizedChannel}:<your id>` : "<channel>:<your id>";
  const normalizedCommand = commandLabel.trim().toLowerCase();
  const setupGuidance =
    `first send /whoami in every chat app you use with Arc, then ask your agent in the web app ` +
    `to add each one, like "${channelExample}", to commands.ownerAllowFrom. ` +
    `From then on, typed commands in chat apps work only for the people on that list.`;
  if (normalizedCommand === "/focus" || normalizedCommand === "/unfocus") {
    return `Only the owner can run ${commandLabel} here. If that's you, ${setupGuidance}`;
  }
  return `Only the owner can run ${commandLabel} here. If that's you, run it in the web app. To use it here, ${setupGuidance}`;
}

function isGroupChannelCommand(params: HandleCommandsParams): boolean {
  if (params.isGroup === true) {
    return true;
  }
  const chatType = (params.ctx.ChatType ?? "").trim().toLowerCase();
  return Boolean(chatType && chatType !== "direct" && chatType !== "dm");
}

/** Check channel sender authorization before running a command. */
export function requireChannelOwnerCommand(
  params: HandleCommandsParams,
  commandLabel: string,
): CommandHandlerResult | null {
  if (isInternalMessageChannel(params.command.channel)) {
    return null;
  }
  if (params.command.senderIsOwner) {
    return null;
  }
  logVerbose(`Ignoring ${commandLabel} from non-owner channel sender: ${redactIdentifier(params.command.senderId)}`);
  if (isGroupChannelCommand(params)) {
    return { shouldContinue: false };
  }
  return {
    shouldContinue: false,
    reply: { text: buildChannelOwnerRefusalText(commandLabel, params.command.channel) },
  };
}

/** For a command that starts Arc's own model: gives a message only the chat's coding harness may answer to it. */
export function handCommandToHarness(params: Pick<HandleCommandsParams, "opts">): CommandHandlerResult | null {
  if (!params.opts?.onHandToHarness) {
    return null;
  }
  params.opts.onHandToHarness();
  return { shouldContinue: false };
}

type GatewayClientScopeGate = {
  label: string;
  allowedScopes: string[];
  missingText: string;
};

/** Only on the internal channel; any other channel passes untouched. */
export function requireGatewayClientScopeForInternalChannel(
  params: HandleCommandsParams,
  config: GatewayClientScopeGate,
): CommandHandlerResult | null {
  if (!isInternalMessageChannel(params.command.channel)) {
    return null;
  }
  return requireGatewayClientScope(params, config);
}

/**
 * On every channel. Client scopes count only on the platform's own internal
 * channel (as `command-auth.ts` reads them): a message that arrived over a
 * messaging channel has none, so it is refused, whatever its context carries.
 */
export function requireGatewayClientScope(
  params: {
    ctx: Pick<HandleCommandsParams["ctx"], "GatewayClientScopes">;
    command: Pick<HandleCommandsParams["command"], "channel">;
  },
  config: GatewayClientScopeGate,
): CommandHandlerResult | null {
  const scopes = isInternalMessageChannel(params.command.channel) ? (params.ctx.GatewayClientScopes ?? []) : [];
  if (config.allowedScopes.some((scope) => scopes.includes(scope))) {
    return null;
  }
  logVerbose(`Ignoring ${config.label} from gateway client missing scope: ${config.allowedScopes.join(" or ")}`);
  return {
    shouldContinue: false,
    reply: { text: config.missingText },
  };
}

export function buildDisabledCommandReply(params: {
  label: string;
  configKey: CommandFlagKey;
  disabledVerb?: "is" | "are";
  docsUrl?: string;
}): ReplyPayload {
  const disabledVerb = params.disabledVerb ?? "is";
  const docsSuffix = params.docsUrl ? ` Docs: ${params.docsUrl}` : "";
  return {
    text: `⚠️ ${params.label} ${disabledVerb} disabled. Set commands.${params.configKey}=true to enable.${docsSuffix}`,
  };
}

export function requireCommandFlagEnabled(
  cfg: { commands?: unknown } | undefined,
  params: {
    label: string;
    configKey: CommandFlagKey;
    disabledVerb?: "is" | "are";
    docsUrl?: string;
  },
): CommandHandlerResult | null {
  if (isCommandFlagEnabled(cfg, params.configKey)) {
    return null;
  }
  return {
    shouldContinue: false,
    reply: buildDisabledCommandReply(params),
  };
}
