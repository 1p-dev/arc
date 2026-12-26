import { resolveSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import { isSharedChatKey } from "../../agents/tools/policy/inside-session.js";
import { readTurnUseContextOfRun } from "../../agents/turn-use-context-of-run.js";
import type { CommandFlagKey } from "../../config/commands.js";
import { isCommandFlagEnabled } from "../../config/commands.js";
import { logVerbose } from "../../globals.js";
import { redactIdentifier } from "../../logging/redact-identifier.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { ReplyPayload } from "../types.js";
import type { CommandContext, CommandHandlerResult, HandleCommandsParams } from "./commands-types.js";
import { messageOriginFacts } from "./inbound-turn-use.js";

function buildNativeCommandGateReply(text: string): CommandHandlerResult {
  return {
    shouldContinue: false,
    reply: { text },
  };
}

export function canUseBasicChannelCommand(command: Pick<CommandContext, "isAuthorizedSender">): boolean {
  return command.isAuthorizedSender;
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

export function rejectBasicUnauthorizedCommand(
  params: HandleCommandsParams,
  commandLabel: string,
): CommandHandlerResult | null {
  if (canUseBasicChannelCommand(params.command)) {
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
  const whoamiStep =
    normalizedChannel === "slack"
      ? "mention this bot with /whoami in Slack (like @Arc /whoami), and send /whoami in any other chat app you use with Arc"
      : "send /whoami in every chat app you use with Arc";
  const setupGuidance =
    `first ${whoamiStep}, then ask your main agent in the web app ` +
    `to add each one, like "${channelExample}", to commands.ownerAllowFrom. ` +
    `From then on, owner commands in chat apps work only for the people on that list.`;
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

/**
 * Whether this command's reply is read by someone other than the direct owner (a non-owner, a group/channel,
 * a sandboxed session, an outside turn, or a non-admin internal client). Fails closed.
 */
export function commandChatIsOutside(params: HandleCommandsParams): boolean {
  if (isInternalMessageChannel(params.command.channel)) {
    const scopes = params.ctx.GatewayClientScopes;
    if (Array.isArray(scopes) && !scopes.includes("operator.admin")) {
      return true;
    }
    return !params.command.senderIsOwner;
  }
  if (!params.command.senderIsOwner) {
    return true;
  }
  if (isGroupChannelCommand(params) || Boolean(params.sessionKey && isSharedChatKey(params.sessionKey))) {
    return true;
  }
  try {
    if (resolveSandboxRuntimeStatus({ cfg: params.cfg, sessionKey: params.sessionKey }).sandboxed) {
      return true;
    }
  } catch {
    return true;
  }
  try {
    return readTurnUseContextOfRun({
      sessionKey: params.sessionKey,
      ...messageOriginFacts(params.ctx),
      senderIsOwner: params.command.senderIsOwner,
      ownerAuthoritySource:
        params.command.ownerAuthoritySource ?? (params.command.senderIsOwner ? "connection" : "none"),
      trigger: "user",
    }).outside;
  } catch {
    return true;
  }
}

/**
 * Require the owner in a direct, non-shared, non-sandboxed chat (or an admin owner client on the internal channel).
 */
export function requireDirectOwnerCommand(
  params: HandleCommandsParams,
  commandLabel: string,
): CommandHandlerResult | null {
  if (isInternalMessageChannel(params.command.channel)) {
    const scopes = params.ctx.GatewayClientScopes;
    if (Array.isArray(scopes) && !scopes.includes("operator.admin")) {
      logVerbose(`Ignoring ${commandLabel} from gateway client missing scope: operator.admin`);
      return {
        shouldContinue: false,
        reply: { text: `${commandLabel} requires operator.admin.` },
      };
    }
    if (!params.command.senderIsOwner) {
      logVerbose(
        `Ignoring ${commandLabel} from non-owner internal sender: ${redactIdentifier(params.command.senderId)}`,
      );
      return {
        shouldContinue: false,
        reply: { text: `Only the owner can run ${commandLabel} here.` },
      };
    }
    return null;
  }

  const channelOwnerRefusal = requireChannelOwnerCommand(params, commandLabel);
  if (channelOwnerRefusal) {
    return channelOwnerRefusal;
  }

  if (commandChatIsOutside(params)) {
    const isShared = isGroupChannelCommand(params) || Boolean(params.sessionKey && isSharedChatKey(params.sessionKey));
    logVerbose(`Ignoring ${commandLabel} in shared or outside chat: ${redactIdentifier(params.command.senderId)}`);
    if (isShared) {
      return { shouldContinue: false };
    }
    return {
      shouldContinue: false,
      reply: { text: `Only the owner can run ${commandLabel} in the web app.` },
    };
  }
  return null;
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
