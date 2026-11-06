import type { InteractiveReply } from "../../interactive/payload.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { UiResponseAcceptance } from "../accept.js";
import { answerData } from "../build.js";
import { parseUiResponseMarkers } from "../compose.js";
import { onUiCardsChanged } from "../events.js";
import type { UiInstancesStore } from "../store.js";
import type { CardRecord } from "../types.js";
import { type CardDelivery, normaliseDeliveryAccount, type UiCardDeliveriesStore } from "./deliveries.js";
import { type CardChannelPress, type CardPressOutcome, installCardPressAnswerer } from "./press-entry.js";
import {
  CARD_MARKS,
  cardAnswerLabel,
  cardPressAt,
  type CardProjection,
  projectCard,
  revealLine,
  settledCardText,
} from "./projection.js";

/**
 * Cards on channels, slice 6 (private-repo/1p/plans/ui-cards/details/channel-projection-study.md, DECISIONS 40):
 * one central projection, Telegram first, on the operator channel's
 * machinery.
 *
 * - SHOWN: `ui_show` in a turn whose replies go to a channel that draws
 *   buttons asks `routeFor` where the card goes and who may answer it there,
 *   stores that on the card (`allowedSenders`), and `project` sends the card
 *   as one message (`projection.ts`), recording the delivery
 *   (`deliveries.ts`).
 * - PRESSED: `answerPress` (reached from the `crd` handler and from
 *   `inbound_claim`, `press-entry.ts`) checks the press against the card's
 *   delivery, its allowed senders, its revision and its state, maps the
 *   button back to the card's own action and value, and answers through the
 *   host's `pressAsTurn`: the `agent` door, the same acceptor and lock the web
 *   card's press takes, with the text composed by the runtime. One answer per
 *   press; a closed card tells the presser.
 * - KEPT IN STEP: every move the store makes (`ui.cards.changed`'s source)
 *   reaches `sync`: an answered or closed card settles its messages (buttons
 *   gone, a mark and the answer), a card changed or reopened while open shows
 *   its new revision with new buttons. So the first answer wins across
 *   surfaces, a web answer settles the channel message, and a channel answer
 *   flips the web card through the event the page already reads.
 *
 * The channel work goes through a host the gateway installs
 * (`gateway/server/ui-cards-channels.ts`): sends, edits, who the operator is,
 * and the door. Nothing is projected without it.
 */

/** Where cards are projected. Telegram first (DECISIONS 40); WhatsApp and email get nothing yet. */
export const CARD_PROJECTION_CHANNELS: ReadonlySet<string> = new Set(["telegram"]);

/** The allowed-sender entry for the operator's identity on the pressed channel. */
export const OPERATOR_SENDER = "operator";

/** How long a delivery row is kept: past this its card is long settled or forgotten. */
export const CARD_DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type CardPressTurn = {
  uiId: string;
  sessionKey: string;
  round: number;
  revision: number;
  action: string;
  values: Record<string, unknown>;
  /** The press's own key: the turn's idempotency key and the user row's client message id. */
  pressKey: string;
  channel: string;
  accountId?: string;
  /** Where the card's message went, which is where the reply goes. */
  to: string;
  threadId?: string;
  senderId: string;
  /** The presser is the operator on this channel; otherwise the chat's own peer. */
  operator: boolean;
};

export type CardChannelHost = {
  channelHasButtons: (channel: string, accountId?: string) => boolean;
  /** The channel's message length, when it declares one. */
  textLimit: (channel: string) => number | undefined;
  /** Sends one message; the messages it became, for editing later. */
  deliver: (params: {
    channel: string;
    to: string;
    accountId?: string;
    threadId?: string;
    text: string;
    interactive?: InteractiveReply;
  }) => Promise<Array<{ conversationId: string; messageId: string }>>;
  /** Rewrites a delivered message; without `interactive` its buttons go. False where the channel cannot edit. */
  editMessage: (params: {
    channel: string;
    accountId?: string;
    conversationId: string;
    messageId: string;
    text: string;
    interactive?: InteractiveReply;
  }) => Promise<boolean>;
  /** The sender is the operator on this channel. */
  isOperatorSender: (params: { channel: string; accountId?: string; senderId: string; isGroup: boolean }) => boolean;
  /** Answers the card through the door, as the operator's chat UI's press does. */
  pressAsTurn: (turn: CardPressTurn) => Promise<{ ok: true } | { ok: false; reason?: string; message: string }>;
  /** The web card's address, when the instance has a public one. */
  webLink: (sessionKey: string) => string | undefined;
  warn: (message: string) => void;
  info?: (message: string) => void;
};

const hostSlot = resolveGlobalSingleton<{ current: CardChannelHost | null }>(
  Symbol.for("player-one.ui-cards.channel-host"),
  () => ({ current: null }),
);

/** Installed once by the gateway; nothing is projected or answered on a channel without it. */
export function configureCardChannelHost(host: CardChannelHost | null): void {
  hostSlot.current = host;
}

/** What the run's tool context says about where this turn's replies go and who sent it. */
export type CardChannelTurnContext = {
  messageChannel?: string;
  messageTo?: string;
  agentAccountId?: string;
  messageThreadId?: string | number;
  groupId?: string | null;
  requesterSenderId?: string;
};

export type CardChannelRoute = {
  channel: string;
  to: string;
  accountId?: string;
  threadId?: string;
  /** Who may answer from the channel: the operator, and in a direct chat its own peer. */
  allowedSenders: string[];
};

/**
 * Where a card shown in this turn goes, or null for the web chat alone: a
 * turn on a projecting channel that draws buttons, with somewhere to send.
 * In a direct chat the chat's own peer may answer as well as the operator; in
 * a group only the operator.
 */
export function cardChannelRoute(
  ctx: CardChannelTurnContext,
  host: CardChannelHost | null = hostSlot.current,
): CardChannelRoute | null {
  const channel = (ctx.messageChannel ?? "").trim().toLowerCase();
  const to = (ctx.messageTo ?? "").trim();
  if (!channel || !CARD_PROJECTION_CHANNELS.has(channel) || !to || !host) {
    return null;
  }
  const accountId = ctx.agentAccountId?.trim() || undefined;
  let buttons = false;
  try {
    buttons = host.channelHasButtons(channel, accountId);
  } catch {
    buttons = false;
  }
  if (!buttons) {
    return null;
  }
  const allowedSenders = [OPERATOR_SENDER];
  const sender = ctx.requesterSenderId?.trim();
  if (sender && !ctx.groupId) {
    allowedSenders.push(`${channel}:${sender}`);
  }
  const threadId =
    ctx.messageThreadId !== undefined && ctx.messageThreadId !== null ? String(ctx.messageThreadId).trim() : "";
  return { channel, to, ...(accountId ? { accountId } : {}), ...(threadId ? { threadId } : {}), allowedSenders };
}

/** One spelling for a chat on the way out and on the way in: no `<channel>:` prefix, no topic suffix. */
export function normaliseCardConversation(channel: string, conversationId: string): string {
  let id = conversationId.trim();
  const prefix = `${channel.trim().toLowerCase()}:`;
  if (id.toLowerCase().startsWith(prefix)) {
    id = id.slice(prefix.length);
  }
  return id.replace(/:topic:\d+$/, "");
}

function interactiveOf(projection: CardProjection): InteractiveReply | undefined {
  if (projection.kind !== "buttons") {
    return undefined;
  }
  return {
    blocks: [
      {
        type: "buttons",
        buttons: projection.buttons.map((button) => ({
          label: button.label,
          value: button.value,
          ...(button.style ? { style: button.style } : {}),
        })),
      },
    ],
  };
}

export type CardChannels = {
  routeFor: (ctx: CardChannelTurnContext) => CardChannelRoute | null;
  /** Send a card that was just stored to its route. Never throws; a failed send leaves the web card. */
  project: (card: CardRecord, route: CardChannelRoute) => Promise<void>;
  answerPress: (press: CardChannelPress) => Promise<CardPressOutcome>;
  /** An answer took the lock at a door: remember the words it reads as, for the settled message. */
  noteAccepted: (acceptance: UiResponseAcceptance) => void;
  /** Bring a card's messages in step with the card. The change listener calls it; so does a send that raced a move. */
  sync: (uiId: string) => Promise<void>;
  dispose: () => void;
};

export function createCardChannels(params: {
  store: UiInstancesStore;
  deliveries: UiCardDeliveriesStore;
  /** Test seam; the gateway's installed host otherwise. */
  host?: () => CardChannelHost | null;
}): CardChannels {
  const { store, deliveries } = params;
  const getHost = params.host ?? (() => hostSlot.current);

  const projectionFor = (host: CardChannelHost, card: CardRecord, channel: string): CardProjection =>
    projectCard(card, { limit: host.textLimit(channel), link: host.webLink(card.sessionKey) });

  const markFor = (card: CardRecord): string => {
    if (card.state === "pending") {
      return CARD_MARKS.pending;
    }
    if (card.state === "answered") {
      const label = deliveries.forCard(card.uiId).find((row) => row.answerLabel)?.answerLabel;
      return label ? `${CARD_MARKS.answered} ${label}` : CARD_MARKS.answered;
    }
    return CARD_MARKS.closed;
  };

  /**
   * A settled message: the card as it reads now, then how it settled. A question that shows its answer (DECISIONS 88)
   * ends with its reveal line, the pick marked right or wrong and the note, in place of the mark and the answer's
   * words; a press still pending reads its own values, which reach the card's data only when the answer lands.
   */
  const settleRow = async (
    host: CardChannelHost,
    card: CardRecord,
    row: CardDelivery,
    label?: string,
    values?: Record<string, unknown>,
  ): Promise<void> => {
    if (!deliveries.settle(row)) {
      return;
    }
    const answered = card.state === "answered" || card.state === "pending";
    const shown = values ? { ...card, data: answerData(card.data, values) } : card;
    const projected = projectionFor(host, shown, row.channel).text;
    const line = revealLine(shown);
    const text = line
      ? `${projected}\n\n${line}`
      : settledCardText(
          projected,
          answered ? CARD_MARKS.answered : CARD_MARKS.closed,
          answered ? (label ?? row.answerLabel) : undefined,
        );
    try {
      await host.editMessage({
        channel: row.channel,
        ...(row.accountId ? { accountId: row.accountId } : {}),
        conversationId: row.conversationId,
        messageId: row.messageId,
        text,
      });
    } catch (error) {
      host.warn(`ui-cards: could not settle ${row.channel} message ${row.messageId} of ${card.uiId}: ${String(error)}`);
    }
  };

  const reprojectRow = async (host: CardChannelHost, card: CardRecord, row: CardDelivery): Promise<void> => {
    const projection = projectionFor(host, card, row.channel);
    const interactive = interactiveOf(projection);
    try {
      const edited = await host.editMessage({
        channel: row.channel,
        ...(row.accountId ? { accountId: row.accountId } : {}),
        conversationId: row.conversationId,
        messageId: row.messageId,
        text: projection.text,
        ...(interactive ? { interactive } : {}),
      });
      if (edited) {
        deliveries.reopen(row, card.revision);
      }
    } catch (error) {
      host.warn(`ui-cards: could not update ${row.channel} message ${row.messageId} of ${card.uiId}: ${String(error)}`);
    }
  };

  const sync = async (uiId: string): Promise<void> => {
    const host = getHost();
    const rows = deliveries.forCard(uiId);
    if (!host || rows.length === 0) {
      return;
    }
    const card = store.get(uiId);
    if (!card) {
      return;
    }
    if (card.state === "answered" || card.state === "closed") {
      for (const row of rows) {
        if (!row.settled) {
          await settleRow(host, card, row);
        }
      }
      return;
    }
    if (card.state === "open") {
      // Changed while open (an agent's update), reopened, or a press given
      // back: the message shows this revision again, with its buttons.
      for (const row of rows) {
        if (row.settled || row.revision !== card.revision) {
          await reprojectRow(host, card, row);
        }
      }
    }
    // Pending: a press holds the lock. A channel press settles its own
    // messages when its answer is accepted; a web press settles them when the
    // answer lands.
  };

  // Called from inside the store's write; the channel work runs after it returns.
  const stopListening = onUiCardsChanged((change) => {
    void Promise.resolve()
      .then(() => sync(change.uiId))
      .catch((error) => getHost()?.warn(`ui-cards: channel sync of ${change.uiId} failed: ${String(error)}`));
  });

  const project = async (card: CardRecord, route: CardChannelRoute): Promise<void> => {
    const host = getHost();
    if (!host) {
      return;
    }
    try {
      const projection = projectionFor(host, card, route.channel);
      const interactive = interactiveOf(projection);
      const messages = await host.deliver({
        channel: route.channel,
        to: route.to,
        ...(route.accountId ? { accountId: route.accountId } : {}),
        ...(route.threadId ? { threadId: route.threadId } : {}),
        text: projection.text,
        ...(interactive ? { interactive } : {}),
      });
      for (const message of messages) {
        if (!message.messageId) {
          continue;
        }
        deliveries.record({
          uiId: card.uiId,
          channel: route.channel,
          accountId: normaliseDeliveryAccount(route.accountId),
          conversationId: normaliseCardConversation(route.channel, message.conversationId || route.to),
          messageId: message.messageId,
          target: route.to,
          ...(route.threadId ? { threadId: route.threadId } : {}),
          revision: card.revision,
        });
      }
      host.info?.(
        `ui-cards: projected ${card.uiId} to ${route.channel} as ${projection.kind} (${messages.length} message(s))`,
      );
      // The card may have moved while the send was in flight.
      const now = store.get(card.uiId);
      if (now && (now.state !== "open" || now.revision !== card.revision)) {
        await sync(card.uiId);
      }
    } catch (error) {
      host.warn(`ui-cards: could not project ${card.uiId} to ${route.channel}: ${String(error)}`);
    }
  };

  const answerPress = async (press: CardChannelPress): Promise<CardPressOutcome> => {
    const host = getHost();
    const uiId = press.choice.uiId;
    const tell = async (text: string): Promise<void> => {
      try {
        if (press.notice) {
          await press.notice(text);
        } else if (host) {
          // A channel with no answer to a press of its own: the mark goes into the chat.
          await host.deliver({
            channel: press.channel,
            to: press.conversationId,
            ...(press.accountId ? { accountId: press.accountId } : {}),
            ...(press.threadId ? { threadId: press.threadId } : {}),
            text,
          });
        }
      } catch (error) {
        host?.warn(`ui-cards: could not answer a ${press.channel} press on ${uiId}: ${String(error)}`);
      }
    };
    if (!host) {
      await tell(CARD_MARKS.closed);
      return { kind: "unavailable" };
    }
    const card = store.get(uiId);
    if (!card) {
      await tell(CARD_MARKS.closed);
      return { kind: "closed", uiId, mark: CARD_MARKS.closed };
    }
    // The press must come from a message the card became (or, where the
    // channel names no message, a chat it was sent to).
    const account = normaliseDeliveryAccount(press.accountId);
    const conversation = normaliseCardConversation(press.channel, press.conversationId);
    const delivery = deliveries
      .forCard(uiId)
      .find(
        (row) =>
          row.channel === press.channel &&
          row.accountId === account &&
          row.conversationId === conversation &&
          (press.messageId === undefined || row.messageId === press.messageId),
      );
    if (!delivery) {
      host.warn(`ui-cards: ignored a ${press.channel} press on ${uiId} from a chat it was not sent to`);
      await tell(CARD_MARKS.refused);
      return { kind: "ignored", uiId };
    }
    const senderId = press.senderId?.trim() ?? "";
    const operator =
      senderId !== "" &&
      (card.allowedSenders ?? []).includes(OPERATOR_SENDER) &&
      host.isOperatorSender({
        channel: press.channel,
        ...(press.accountId ? { accountId: press.accountId } : {}),
        senderId,
        isGroup: press.isGroup,
      });
    const allowed =
      operator || (senderId !== "" && (card.allowedSenders ?? []).includes(`${press.channel}:${senderId}`));
    if (!allowed) {
      host.warn(
        `ui-cards: refused a ${press.channel} press on ${uiId} from ${senderId || "an unknown sender"}, who may not answer it`,
      );
      await tell(CARD_MARKS.refused);
      return { kind: "refused", uiId };
    }
    if (press.choice.revision !== card.revision || card.state !== "open") {
      const mark = card.state === "open" ? CARD_MARKS.closed : markFor(card);
      await tell(mark);
      return { kind: "closed", uiId, mark };
    }
    const chosen = cardPressAt(card, press.choice.index);
    if (!chosen) {
      await tell(CARD_MARKS.closed);
      return { kind: "ignored", uiId };
    }
    const result = await host.pressAsTurn({
      uiId,
      sessionKey: card.sessionKey,
      round: card.round,
      revision: card.revision,
      action: chosen.action,
      values: chosen.values,
      pressKey: `crd-${press.channel}-${press.pressId}`,
      channel: press.channel,
      ...(press.accountId ? { accountId: press.accountId } : {}),
      to: delivery.target,
      ...(delivery.threadId ? { threadId: delivery.threadId } : {}),
      senderId,
      operator,
    });
    if (!result.ok) {
      // Answered from somewhere else in the moment between the read and the
      // door, or refused there: the card says how it stands now.
      const now = store.get(uiId);
      const mark = now ? markFor(now) : CARD_MARKS.closed;
      host.info?.(
        `ui-cards: a ${press.channel} press on ${uiId} was not taken (${result.reason ?? "refused"}): ${result.message}`,
      );
      await tell(mark);
      return { kind: "closed", uiId, mark };
    }
    host.info?.(`ui-cards: answered ${uiId} from a ${press.channel} press`);
    // A question tells the presser at once whether the pick was right, and why (DECISIONS 88).
    await tell(
      revealLine({ ...card, data: answerData(card.data, chosen.values) }) ?? `${CARD_MARKS.answered} ${chosen.label}`,
    );
    const now = store.get(uiId) ?? card;
    for (const row of deliveries.forCard(uiId)) {
      if (!row.settled) {
        await settleRow(host, now, row, chosen.label, chosen.values);
      }
    }
    return { kind: "answered", uiId, label: chosen.label };
  };

  const noteAccepted = (acceptance: UiResponseAcceptance): void => {
    if (!acceptance.final) {
      return;
    }
    try {
      if (deliveries.forCard(acceptance.uiId).length === 0) {
        return;
      }
      const values = parseUiResponseMarkers(acceptance.marker)[0]?.body.values ?? {};
      const label = cardAnswerLabel(acceptance.card, { action: acceptance.stamp.action, values });
      if (label) {
        deliveries.noteAnswer(acceptance.uiId, label);
      }
    } catch {
      // The label is a nicety on the settled message; the answer stands without it.
    }
  };

  const stopAnswering = installCardPressAnswerer(answerPress);

  return {
    routeFor: (ctx) => cardChannelRoute(ctx, getHost()),
    project,
    answerPress,
    noteAccepted,
    sync,
    dispose: () => {
      stopListening();
      stopAnswering();
    },
  };
}
