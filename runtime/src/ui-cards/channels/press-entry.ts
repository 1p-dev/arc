import { registerCoreInteractiveHandler } from "../../plugins/interactive.js";
import type { PluginInteractiveTelegramHandlerContext } from "../../plugins/types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { CARD_CHOICE_PREFIX, CARD_MARKS, type CardChoice, parseCardChoiceValue } from "./values.js";

/**
 * Where a pressed card button enters the runtime from a channel (slice 6):
 * the `crd` core interactive handler on Telegram, registered beside the
 * operator channel's `opr` and the exec approvals' `exa`, and the
 * `inbound_claim` reading for a channel whose presses arrive as an inbound
 * whose text is the button's value (Teams).
 *
 * Kept light on purpose. The operator channel's registrar
 * (`channels/operator/setup.ts`) calls in here, and the plugin loader
 * evaluates that registrar in a module graph of its own, so nothing here may
 * hold the card store. The answer is a function on `globalThis`, installed
 * by the cards runtime (`channels.ts`) from the graph that owns the store,
 * the acceptor and the doors.
 */

/** A pressed card button, as its channel hands it on. */
export type CardChannelPress = {
  channel: string;
  accountId?: string;
  /** The chat pressed in, as the channel names it. */
  conversationId: string;
  /** The pressed message, where the channel says which (Telegram does). */
  messageId?: string;
  threadId?: string;
  senderId?: string;
  isGroup: boolean;
  /** The press's own id, unique per press (a callback id, an inbound message id): one answer per press. */
  pressId: string;
  choice: CardChoice;
  /** Tells the presser alone, where the channel can (Telegram's callback answer). */
  notice?: (text: string) => Promise<void>;
};

export type CardPressOutcome =
  /** The press answered the card it names; the label is what it answered. */
  | { kind: "answered"; uiId: string; label: string }
  /** The card is answered, being answered, closed, gone, or at another revision. */
  | { kind: "closed"; uiId: string; mark: string }
  /** The presser may not answer this card. */
  | { kind: "refused"; uiId: string }
  /** Not a press this runtime answers: no such button, or a chat the card was never sent to. */
  | { kind: "ignored"; uiId?: string }
  /** Cards are not installed in this process. */
  | { kind: "unavailable" };

type PressSlot = { answer: ((press: CardChannelPress) => Promise<CardPressOutcome>) | null };

const slot = resolveGlobalSingleton<PressSlot>(Symbol.for("player-one.ui-cards.channel-press"), () => ({
  answer: null,
}));

/** Installed by the cards runtime; returns the uninstall. */
export function installCardPressAnswerer(answer: NonNullable<PressSlot["answer"]>): () => void {
  slot.answer = answer;
  return () => {
    if (slot.answer === answer) {
      slot.answer = null;
    }
  };
}

/** Answer one press through the installed runtime; a press before the install is told the card cannot answer. */
export async function pressCardChoice(press: CardChannelPress): Promise<CardPressOutcome> {
  const answer = slot.answer;
  if (!answer) {
    await press.notice?.(CARD_MARKS.closed).catch(() => {});
    return { kind: "unavailable" };
  }
  return await answer(press);
}

/** A Telegram press, as the core interactive dispatch hands it on. */
export function telegramCardPress(ctx: PluginInteractiveTelegramHandlerContext): CardChannelPress | null {
  const choice = parseCardChoiceValue(ctx.callback.data);
  if (!choice) {
    return null;
  }
  return {
    channel: "telegram",
    accountId: ctx.accountId,
    conversationId: ctx.callback.chatId,
    messageId: String(ctx.callback.messageId),
    ...(ctx.threadId !== undefined ? { threadId: String(ctx.threadId) } : {}),
    ...(ctx.senderId ? { senderId: ctx.senderId } : {}),
    isGroup: ctx.isGroup,
    pressId: ctx.callbackId,
    choice,
    // The handler bounds the notice to Telegram's 200 characters.
    ...(ctx.respond.acknowledge ? { notice: async (text: string) => await ctx.respond.acknowledge?.({ text }) } : {}),
  };
}

/**
 * Register the `crd` handler. Telegram first (DECISIONS 40); Slack and
 * Discord register theirs here when their projection lands. A repeat replaces
 * the registration, as every core registration does.
 */
export function registerCardChoiceHandlers(ownerId: string): void {
  registerCoreInteractiveHandler(ownerId, {
    channel: "telegram",
    namespace: CARD_CHOICE_PREFIX,
    handler: async (ctx: PluginInteractiveTelegramHandlerContext) => {
      const press = telegramCardPress(ctx);
      if (press) {
        await pressCardChoice(press);
      }
      return { handled: true };
    },
  });
}

/**
 * A pressed card button arriving as an inbound whose text is its value (a
 * Teams card press, or any channel without a press handler): answered
 * through the card's own path, and claimed either way, because a button
 * press is not something to say to the conversation's agent. False for
 * anything that is not a card value.
 */
export async function claimCardChoiceInbound(event: {
  channel: string;
  content: string | undefined;
  accountId?: string;
  conversationId?: string;
  senderId?: string;
  messageId?: string;
  isGroup: boolean;
}): Promise<boolean> {
  const choice = parseCardChoiceValue(event.content);
  if (!choice) {
    return false;
  }
  if (!event.conversationId || !event.messageId) {
    return true;
  }
  await pressCardChoice({
    channel: event.channel,
    ...(event.accountId ? { accountId: event.accountId } : {}),
    conversationId: event.conversationId,
    ...(event.senderId ? { senderId: event.senderId } : {}),
    isGroup: event.isGroup,
    pressId: event.messageId,
    choice,
  });
  return true;
}
