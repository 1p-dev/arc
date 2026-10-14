import { createMessageToolButtonsSchema } from "player-one/plugin-sdk/channel-actions";
import type { ChannelMessageActionAdapter, ChannelMessageActionName } from "player-one/plugin-sdk/channel-contract";
import type { ChannelPlugin } from "player-one/plugin-sdk/core";
import { normalizeInteractiveReply, resolveInteractiveTextFallback } from "player-one/plugin-sdk/interactive-runtime";
import { DEV_FAKE_CHANNEL_ID } from "./gate.js";
import {
  DEV_FAKE_DEFAULT_ACCOUNT_ID,
  getDevFakeOutbox,
  type DevFakeButton,
  type DevFakeOutboxMessage,
} from "./outbox.js";

/**
 * The fake operator channel as the runtime sees it: a rich chat channel whose
 * platform is an in-memory outbox (`outbox.ts`).
 *
 * Everything the platform sends arrives through the same adapter surfaces a
 * real channel offers, and nothing in the routing code knows this one: the
 * outbound adapter (`sendText`, `sendPayload` with buttons, `sendMedia`), the
 * shared message tool's `send` and `edit` actions, and the replies of turns the
 * fake operator started (`inbound.ts`). Each lands in the outbox with a channel
 * message id, and an edit changes the message it names; as on Telegram, an edit
 * that does not restate the buttons removes them.
 *
 * Buttons come from the generic `interactive` payload (button blocks, and the
 * options of a select), or from the message tool's `buttons` rows. A button's
 * id is its value -- the callback data a real platform would hand back when it
 * is pressed.
 *
 * One account, `default`, never counted as configured and kept off the setup
 * cards, as `extensions/mcp` is: a channel that counted as configured would make
 * every send on a development box with one real channel ask which one it meant.
 */

/** The conversation a send lands in when it names none: the one fake operator. */
export const DEV_FAKE_DEFAULT_CONVERSATION_ID = "operator";

type DevFakeAccount = { accountId: string; enabled: true };

/** A target as a caller may write it: `operator`, `dev-fake-channel:operator` or `user:operator`. */
export function normalizeDevFakeTarget(raw: string): string | undefined {
  const trimmed = raw
    .trim()
    .replace(new RegExp(`^${DEV_FAKE_CHANNEL_ID}:`, "i"), "")
    .replace(/^(user|dm|conversation):/i, "")
    .trim();
  return trimmed || undefined;
}

/** Button blocks and select options of an `interactive` payload, as the buttons a platform would draw. */
export function buttonsFromInteractive(interactive: unknown): DevFakeButton[] {
  const reply = normalizeInteractiveReply(interactive);
  const buttons: DevFakeButton[] = [];
  for (const block of reply?.blocks ?? []) {
    if (block.type === "buttons") {
      buttons.push(...block.buttons.map((button) => ({ id: button.value, label: button.label })));
    } else if (block.type === "select") {
      buttons.push(...block.options.map((option) => ({ id: option.value, label: option.label })));
    }
  }
  return buttons;
}

/** The message tool's `buttons` rows (`[[{ text, callback_data }]]`), flat or nested. */
export function buttonsFromRows(rows: unknown): DevFakeButton[] {
  if (!Array.isArray(rows)) {
    return [];
  }
  const buttons: DevFakeButton[] = [];
  for (const entry of rows.flat()) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const label = [record.text, record.label].find((value) => typeof value === "string" && value.trim());
    const id = [record.callback_data, record.value, record.id].find(
      (value) => typeof value === "string" && value.trim(),
    );
    if (typeof label === "string" && typeof id === "string") {
      buttons.push({ id: id.trim(), label: label.trim() });
    }
  }
  return buttons;
}

function readString(params: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return undefined;
}

function toolResult(details: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

function describeMessage(message: DevFakeOutboxMessage) {
  return {
    ok: true,
    channel: DEV_FAKE_CHANNEL_ID,
    messageId: message.messageId,
    conversationId: message.conversationId,
    text: message.text,
    buttons: message.buttons,
  };
}

const SUPPORTED_ACTIONS = new Set<ChannelMessageActionName>(["send", "edit"]);

export const devFakeChannelActions: ChannelMessageActionAdapter = {
  describeMessageTool: () => ({
    actions: ["send", "edit"],
    capabilities: ["interactive", "buttons"],
    schema: { properties: { buttons: createMessageToolButtonsSchema() } },
  }),
  supportsAction: ({ action }) => SUPPORTED_ACTIONS.has(action),
  handleAction: async ({ action, params, accountId }) => {
    const outbox = getDevFakeOutbox();
    const buttons = params.interactive !== undefined ? buttonsFromInteractive(params.interactive) : undefined;
    const rowButtons = params.buttons !== undefined ? buttonsFromRows(params.buttons) : undefined;
    if (action === "send") {
      const target = normalizeDevFakeTarget(readString(params, "to", "target") ?? DEV_FAKE_DEFAULT_CONVERSATION_ID);
      const message = outbox.record({
        accountId,
        conversationId: target ?? DEV_FAKE_DEFAULT_CONVERSATION_ID,
        text: readString(params, "message", "content", "text") ?? "",
        buttons: [...(rowButtons ?? []), ...(buttons ?? [])],
        replyToId: readString(params, "replyTo", "replyToId"),
        via: "action",
      });
      return toolResult(describeMessage(message));
    }
    if (action === "edit") {
      const messageId = readString(params, "messageId", "message_id");
      if (!messageId) {
        throw new Error("dev-fake-channel edit needs messageId.");
      }
      // As Telegram's editMessageText: buttons the edit does not restate go.
      const edited = outbox.edit(messageId, {
        text: readString(params, "message", "content", "text"),
        buttons: rowButtons ?? buttons ?? [],
      });
      if (!edited) {
        throw new Error(`dev-fake-channel has no message ${messageId} to edit.`);
      }
      return toolResult(describeMessage(edited));
    }
    throw new Error(`dev-fake-channel does not support the ${action} action.`);
  },
};

export const devFakeChannelPlugin = {
  id: DEV_FAKE_CHANNEL_ID,
  meta: {
    id: DEV_FAKE_CHANNEL_ID,
    label: "Dev fake channel",
    selectionLabel: "Dev fake channel (development only)",
    docsPath: "/channels/dev-fake-channel",
    blurb:
      "A development-only stand-in for a messaging channel: what the platform sends is kept in an outbox, and a test speaks as the operator through gateway methods.",
    setupless: true,
  },
  capabilities: { chatTypes: ["direct"], reply: true, edit: true, media: true },
  config: {
    listAccountIds: () => [DEV_FAKE_DEFAULT_ACCOUNT_ID],
    resolveAccount: (): DevFakeAccount => ({ accountId: DEV_FAKE_DEFAULT_ACCOUNT_ID, enabled: true }),
    defaultAccountId: () => DEV_FAKE_DEFAULT_ACCOUNT_ID,
    isConfigured: () => false,
    resolveDefaultTo: () => DEV_FAKE_DEFAULT_CONVERSATION_ID,
  },
  status: {
    defaultRuntime: { accountId: DEV_FAKE_DEFAULT_ACCOUNT_ID, configured: false, running: false },
  },
  messaging: {
    normalizeTarget: normalizeDevFakeTarget,
    targetResolver: {
      looksLikeId: (raw: string) => Boolean(normalizeDevFakeTarget(raw)),
      hint: `a fake conversation id; the fake operator is "${DEV_FAKE_DEFAULT_CONVERSATION_ID}"`,
    },
  },
  actions: devFakeChannelActions,
  outbound: {
    deliveryMode: "direct",
    textChunkLimit: 4000,
    resolveTarget: ({ to }) => {
      const target = normalizeDevFakeTarget(to ?? "") ?? DEV_FAKE_DEFAULT_CONVERSATION_ID;
      return { ok: true, to: target };
    },
    sendText: async ({ to, text, accountId, replyToId, threadId }) => {
      const message = getDevFakeOutbox().record({
        accountId,
        conversationId: normalizeDevFakeTarget(to) ?? DEV_FAKE_DEFAULT_CONVERSATION_ID,
        text,
        replyToId,
        threadId,
        via: "outbound",
      });
      return { channel: DEV_FAKE_CHANNEL_ID, messageId: message.messageId, conversationId: message.conversationId };
    },
    sendMedia: async ({ to, text, mediaUrl, accountId, replyToId, threadId }) => {
      const message = getDevFakeOutbox().record({
        accountId,
        conversationId: normalizeDevFakeTarget(to) ?? DEV_FAKE_DEFAULT_CONVERSATION_ID,
        text,
        mediaUrls: mediaUrl ? [mediaUrl] : [],
        replyToId,
        threadId,
        via: "outbound",
      });
      return { channel: DEV_FAKE_CHANNEL_ID, messageId: message.messageId, conversationId: message.conversationId };
    },
    sendPayload: async ({ to, payload, accountId, replyToId, threadId }) => {
      const interactive = normalizeInteractiveReply(payload.interactive);
      const message = getDevFakeOutbox().record({
        accountId,
        conversationId: normalizeDevFakeTarget(to) ?? DEV_FAKE_DEFAULT_CONVERSATION_ID,
        text: resolveInteractiveTextFallback({ text: payload.text, interactive }) ?? "",
        buttons: buttonsFromInteractive(interactive),
        mediaUrls: [...(payload.mediaUrls ?? []), ...(payload.mediaUrl ? [payload.mediaUrl] : [])],
        replyToId: payload.replyToId ?? replyToId,
        threadId,
        via: "outbound",
      });
      return { channel: DEV_FAKE_CHANNEL_ID, messageId: message.messageId, conversationId: message.conversationId };
    },
  },
} satisfies ChannelPlugin<DevFakeAccount>;
