import {
  detachPluginConversationBinding,
  getCurrentPluginConversationBinding,
  requestPluginConversationBinding,
} from "./conversation-binding.js";
import type {
  CoreButtonPress,
  CoreButtonPressHandlerRegistration,
  PluginConversationBindingRequestParams,
  PluginInteractiveDiscordHandlerContext,
  PluginInteractiveDiscordHandlerRegistration,
  PluginInteractiveSlackHandlerContext,
  PluginInteractiveSlackHandlerRegistration,
  PluginInteractiveTelegramHandlerContext,
  PluginInteractiveTelegramHandlerRegistration,
} from "./types.js";

/** Telegram shows at most 200 characters over the chat; the mark and a space take two. */
export const TELEGRAM_NOTICE_ANSWER_LIMIT = 190;

type RegisteredInteractiveMetadata = {
  pluginId: string;
  pluginName?: string;
  pluginRoot?: string;
};

type PluginBindingConversation = Parameters<typeof requestPluginConversationBinding>[0]["conversation"];

export type TelegramInteractiveDispatchContext = Omit<
  PluginInteractiveTelegramHandlerContext,
  | "callback"
  | "respond"
  | "channel"
  | "requestConversationBinding"
  | "detachConversationBinding"
  | "getCurrentConversationBinding"
> & {
  callbackMessage: {
    messageId: number;
    chatId: string;
    messageText?: string;
  };
};

export type DiscordInteractiveDispatchContext = Omit<
  PluginInteractiveDiscordHandlerContext,
  | "interaction"
  | "respond"
  | "channel"
  | "requestConversationBinding"
  | "detachConversationBinding"
  | "getCurrentConversationBinding"
> & {
  interaction: Omit<PluginInteractiveDiscordHandlerContext["interaction"], "data" | "namespace" | "payload">;
};

export type SlackInteractiveDispatchContext = Omit<
  PluginInteractiveSlackHandlerContext,
  | "interaction"
  | "respond"
  | "channel"
  | "requestConversationBinding"
  | "detachConversationBinding"
  | "getCurrentConversationBinding"
> & {
  interaction: Omit<PluginInteractiveSlackHandlerContext["interaction"], "data" | "namespace" | "payload">;
};

function createConversationBindingHelpers(params: {
  registration: RegisteredInteractiveMetadata;
  senderId?: string;
  conversation: PluginBindingConversation;
}) {
  const { registration, senderId, conversation } = params;
  const pluginRoot = registration.pluginRoot;

  return {
    requestConversationBinding: async (binding: PluginConversationBindingRequestParams = {}) => {
      if (!pluginRoot) {
        return {
          status: "error" as const,
          message: "This interaction cannot bind the current conversation.",
        };
      }
      return requestPluginConversationBinding({
        pluginId: registration.pluginId,
        pluginName: registration.pluginName,
        pluginRoot,
        requestedBySenderId: senderId,
        conversation,
        binding,
      });
    },
    detachConversationBinding: async () => {
      if (!pluginRoot) {
        return { removed: false };
      }
      return detachPluginConversationBinding({
        pluginRoot,
        conversation,
      });
    },
    getCurrentConversationBinding: async () => {
      if (!pluginRoot) {
        return null;
      }
      return getCurrentPluginConversationBinding({
        pluginRoot,
        conversation,
      });
    },
  };
}

export function dispatchTelegramInteractiveHandler(params: {
  registration: PluginInteractiveTelegramHandlerRegistration & RegisteredInteractiveMetadata;
  data: string;
  namespace: string;
  payload: string;
  ctx: TelegramInteractiveDispatchContext;
  respond: PluginInteractiveTelegramHandlerContext["respond"];
}) {
  const { callbackMessage, ...handlerContext } = params.ctx;

  return params.registration.handler({
    ...handlerContext,
    channel: "telegram",
    callback: {
      data: params.data,
      namespace: params.namespace,
      payload: params.payload,
      messageId: callbackMessage.messageId,
      chatId: callbackMessage.chatId,
      messageText: callbackMessage.messageText,
    },
    respond: params.respond,
    ...createConversationBindingHelpers({
      registration: params.registration,
      senderId: handlerContext.senderId,
      conversation: {
        channel: "telegram",
        accountId: handlerContext.accountId,
        conversationId: handlerContext.conversationId,
        parentConversationId: handlerContext.parentConversationId,
        threadId: handlerContext.threadId,
      },
    }),
  });
}

export function dispatchDiscordInteractiveHandler(params: {
  registration: PluginInteractiveDiscordHandlerRegistration & RegisteredInteractiveMetadata;
  data: string;
  namespace: string;
  payload: string;
  ctx: DiscordInteractiveDispatchContext;
  respond: PluginInteractiveDiscordHandlerContext["respond"];
}) {
  const handlerContext = params.ctx;

  return params.registration.handler({
    ...handlerContext,
    channel: "discord",
    interaction: {
      ...handlerContext.interaction,
      data: params.data,
      namespace: params.namespace,
      payload: params.payload,
    },
    respond: params.respond,
    ...createConversationBindingHelpers({
      registration: params.registration,
      senderId: handlerContext.senderId,
      conversation: {
        channel: "discord",
        accountId: handlerContext.accountId,
        conversationId: handlerContext.conversationId,
        parentConversationId: handlerContext.parentConversationId,
      },
    }),
  });
}

export function dispatchSlackInteractiveHandler(params: {
  registration: PluginInteractiveSlackHandlerRegistration & RegisteredInteractiveMetadata;
  data: string;
  namespace: string;
  payload: string;
  ctx: SlackInteractiveDispatchContext;
  respond: PluginInteractiveSlackHandlerContext["respond"];
}) {
  const handlerContext = params.ctx;

  return params.registration.handler({
    ...handlerContext,
    channel: "slack",
    interaction: {
      ...handlerContext.interaction,
      data: params.data,
      namespace: params.namespace,
      payload: params.payload,
    },
    respond: params.respond,
    ...createConversationBindingHelpers({
      registration: params.registration,
      senderId: handlerContext.senderId,
      conversation: {
        channel: "slack",
        accountId: handlerContext.accountId,
        conversationId: handlerContext.conversationId,
        parentConversationId: handlerContext.parentConversationId,
        threadId: handlerContext.threadId,
      },
    }),
  });
}

/** Normalize a Telegram callback into the channel-agnostic button press shape. */
export function toTelegramCoreButtonPress(params: {
  data: string;
  namespace: string;
  payload: string;
  ctx: TelegramInteractiveDispatchContext;
  respond: PluginInteractiveTelegramHandlerContext["respond"];
}): CoreButtonPress {
  return {
    channel: "telegram",
    data: params.data,
    namespace: params.namespace,
    payload: params.payload,
    conversationId: params.ctx.conversationId,
    accountId: params.ctx.accountId,
    senderId: params.ctx.senderId,
    isGroup: params.ctx.isGroup,
    ...(params.respond.acknowledge
      ? { notice: async (text: string) => await params.respond.acknowledge?.({ text }) }
      : {}),
    noticeAnswerLimit: TELEGRAM_NOTICE_ANSWER_LIMIT,
  };
}

/**
 * Normalize a Slack block-action press into the channel-agnostic button press
 * shape. A direct message (a `D` channel id) is named by its user id, matching
 * Slack's inbound messages so only the user's presses in their own direct
 * message match their configured address. A settled press clears blocks
 * because Slack keeps blocks through a text-only edit.
 */
export function toSlackCoreButtonPress(params: {
  data: string;
  namespace: string;
  payload: string;
  ctx: SlackInteractiveDispatchContext;
  respond: PluginInteractiveSlackHandlerContext["respond"];
}): CoreButtonPress {
  const direct = params.ctx.conversationId.startsWith("D");
  return {
    channel: "slack",
    data: params.data,
    namespace: params.namespace,
    payload: params.payload,
    conversationId: direct && params.ctx.senderId ? params.ctx.senderId : params.ctx.conversationId,
    accountId: params.ctx.accountId,
    senderId: params.ctx.senderId,
    isGroup: !direct,
    notice: async (text: string) => await params.respond.reply({ text, responseType: "ephemeral" }),
    settle: async (text: string) => await params.respond.editMessage({ text, blocks: [] }),
  };
}

/**
 * Normalize a Discord component interaction into the channel-agnostic button
 * press shape. Direct messages arrive as `user:<id>` and guild channels as
 * `channel:<id>`. The press is acknowledged before dispatch, so notices use an
 * ephemeral follow-up and settling clears components.
 */
export function toDiscordCoreButtonPress(params: {
  data: string;
  namespace: string;
  payload: string;
  ctx: DiscordInteractiveDispatchContext;
  respond: PluginInteractiveDiscordHandlerContext["respond"];
}): CoreButtonPress {
  return {
    channel: "discord",
    data: params.data,
    namespace: params.namespace,
    payload: params.payload,
    conversationId: params.ctx.conversationId,
    accountId: params.ctx.accountId,
    senderId: params.ctx.senderId,
    isGroup: !params.ctx.conversationId.startsWith("user:"),
    notice: async (text: string) => await params.respond.followUp({ text, ephemeral: true }),
    settle: async (text: string) => await params.respond.clearComponents({ text }),
  };
}

export function dispatchCoreButtonPressHandler(params: {
  registration: CoreButtonPressHandlerRegistration;
  press: CoreButtonPress;
}) {
  return params.registration.handler(params.press);
}
