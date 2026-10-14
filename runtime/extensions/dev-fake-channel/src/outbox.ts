import { randomBytes } from "node:crypto";
import { resolveGlobalSingleton } from "player-one/plugin-sdk/text-runtime";

/**
 * What the platform has sent on the fake channel, held in memory.
 *
 * Every message gets a channel message id the way a real platform hands one
 * back (`dfc-<process nonce>-<n>`). The nonce is fresh per process, so an id
 * recorded before a restart (an operator request's delivery row, say) can never
 * match a message sent after it; the outbox itself does not survive a restart,
 * which a test fixture does not need.
 *
 * Every write takes the next sequence number, and an edit takes a new one too,
 * so `list({ since })` answers "what was sent or changed since I last looked".
 * Reset empties the outbox but never rewinds the counters, so a cursor or an
 * id from before a reset stays unambiguous.
 */

export type DevFakeButton = { id: string; label: string };

/** How the message left the platform: the outbound adapter, a turn's reply, or a message-tool action. */
export type DevFakeOutboxVia = "outbound" | "reply" | "action";

export type DevFakeOutboxEdit = { at: string; text: string; buttons: DevFakeButton[] };

export type DevFakeOutboxMessage = {
  seq: number;
  messageId: string;
  accountId: string;
  conversationId: string;
  text: string;
  buttons: DevFakeButton[];
  mediaUrls?: string[];
  replyToId?: string;
  threadId?: string;
  via: DevFakeOutboxVia;
  sentAt: string;
  original: { text: string; buttons: DevFakeButton[] };
  edits: DevFakeOutboxEdit[];
};

export type DevFakeOutboxRecordInput = {
  accountId?: string | null;
  conversationId: string;
  text: string;
  buttons?: DevFakeButton[];
  mediaUrls?: string[];
  replyToId?: string | null;
  threadId?: string | number | null;
  via: DevFakeOutboxVia;
};

export type DevFakeOutboxList = {
  /** Pass back as `since` to read only what came after this answer. */
  cursor: number;
  /** True when `limit` cut the answer short; read again from `cursor`. */
  more: boolean;
  messages: DevFakeOutboxMessage[];
};

/** The outbox keeps the newest this many messages. */
export const DEV_FAKE_OUTBOX_MAX_MESSAGES = 500;
const DEFAULT_LIST_LIMIT = 100;

export const DEV_FAKE_DEFAULT_ACCOUNT_ID = "default";

export type DevFakeOutbox = ReturnType<typeof createDevFakeOutbox>;

export function createDevFakeOutbox(nonce: string = randomBytes(3).toString("hex")) {
  const messages = new Map<string, DevFakeOutboxMessage>();
  let seq = 0;
  let messageCount = 0;
  let inboundCount = 0;

  const copy = (message: DevFakeOutboxMessage): DevFakeOutboxMessage => structuredClone(message);

  return {
    record(input: DevFakeOutboxRecordInput): DevFakeOutboxMessage {
      messageCount += 1;
      seq += 1;
      const buttons = (input.buttons ?? []).map((button) => ({ ...button }));
      const message: DevFakeOutboxMessage = {
        seq,
        messageId: `dfc-${nonce}-${messageCount}`,
        accountId: input.accountId?.trim() || DEV_FAKE_DEFAULT_ACCOUNT_ID,
        conversationId: input.conversationId,
        text: input.text,
        buttons,
        ...(input.mediaUrls?.length ? { mediaUrls: [...input.mediaUrls] } : {}),
        ...(input.replyToId ? { replyToId: String(input.replyToId) } : {}),
        ...(input.threadId != null && String(input.threadId) !== "" ? { threadId: String(input.threadId) } : {}),
        via: input.via,
        sentAt: new Date().toISOString(),
        original: { text: input.text, buttons: buttons.map((button) => ({ ...button })) },
        edits: [],
      };
      messages.set(message.messageId, message);
      while (messages.size > DEV_FAKE_OUTBOX_MAX_MESSAGES) {
        const oldest = messages.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        messages.delete(oldest);
      }
      return copy(message);
    },

    /** Apply an edit by message id; an absent field keeps its value (the channel decides what an edit restates). */
    edit(messageId: string, patch: { text?: string; buttons?: DevFakeButton[] }): DevFakeOutboxMessage | null {
      const message = messages.get(messageId.trim());
      if (!message) {
        return null;
      }
      seq += 1;
      message.seq = seq;
      if (typeof patch.text === "string") {
        message.text = patch.text;
      }
      if (patch.buttons) {
        message.buttons = patch.buttons.map((button) => ({ ...button }));
      }
      message.edits.push({
        at: new Date().toISOString(),
        text: message.text,
        buttons: message.buttons.map((button) => ({ ...button })),
      });
      return copy(message);
    },

    get(messageId: string): DevFakeOutboxMessage | undefined {
      const message = messages.get(messageId.trim());
      return message ? copy(message) : undefined;
    },

    list(opts: { since?: number; conversationId?: string; limit?: number } = {}): DevFakeOutboxList {
      const since = Number.isFinite(opts.since) ? Number(opts.since) : 0;
      const limit = Math.max(1, Math.min(DEV_FAKE_OUTBOX_MAX_MESSAGES, Math.floor(opts.limit ?? DEFAULT_LIST_LIMIT)));
      const matching = [...messages.values()]
        .filter((message) => message.seq > since)
        .filter((message) => !opts.conversationId || message.conversationId === opts.conversationId)
        .toSorted((a, b) => a.seq - b.seq);
      const page = matching.slice(0, limit);
      const more = matching.length > page.length;
      return {
        cursor: more ? page[page.length - 1].seq : seq,
        more,
        messages: page.map(copy),
      };
    },

    /** An id for a message the fake operator sends, from the same nonce. */
    nextInboundId(): string {
      inboundCount += 1;
      return `dfc-${nonce}-in-${inboundCount}`;
    },

    reset(): number {
      const cleared = messages.size;
      messages.clear();
      return cleared;
    },
  };
}

const OUTBOX_KEY = Symbol.for("player-one.dev-fake-channel.outbox");

/**
 * The process's one outbox. The loader may evaluate this module more than once
 * (one registry generation each), and the outbound adapter and the RPC handlers
 * must read and write the same messages whichever evaluation they came from.
 */
export function getDevFakeOutbox(): DevFakeOutbox {
  return resolveGlobalSingleton(OUTBOX_KEY, () => createDevFakeOutbox());
}
