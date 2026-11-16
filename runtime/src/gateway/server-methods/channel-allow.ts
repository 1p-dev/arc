/**
 * Who may message a channel's bot, as a page shows it: the senders approved through pairing, with a
 * name where one was recorded, and Remove. The allow-list is the pairing store's; config's own
 * `allowFrom` lists are settings and stay where they are.
 */
import { resolvePairingChannel } from "../../channels/plugins/pairing.js";
import {
  readChannelAllowFromLabels,
  readChannelAllowFromStore,
  removeChannelAllowFromStoreEntry,
  setChannelAllowFromLabel,
} from "../../pairing/pairing-store.js";
import { DEFAULT_ACCOUNT_ID } from "../../routing/session-key.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

function text(value: unknown, max = 200): string | undefined {
  return typeof value === "string" && value.trim() && value.trim().length <= max ? value.trim() : undefined;
}

function channelOf(params: unknown, respond: RespondFn): ReturnType<typeof resolvePairingChannel> | undefined {
  const input = (params ?? {}) as Record<string, unknown>;
  const raw = text(input.channel, 64);
  if (!raw) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "channel is required"));
    return undefined;
  }
  try {
    return resolvePairingChannel(raw);
  } catch (error) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(error)));
    return undefined;
  }
}

export const channelAllowHandlers: GatewayRequestHandlers = {
  "channel.allow.list": async ({ params, respond }) => {
    const channel = channelOf(params, respond);
    if (!channel) {
      return;
    }
    const accountId = text(params.accountId);
    try {
      const ids = await readChannelAllowFromStore(channel, process.env, accountId);
      const labels = await readChannelAllowFromLabels(channel, process.env, accountId);
      respond(true, {
        channel,
        ...(accountId ? { accountId } : {}),
        entries: ids.map((id) => ({ id, ...(labels[id] ? { label: labels[id] } : {}) })),
      });
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(error)));
    }
  },
  "channel.allow.remove": async ({ params, respond }) => {
    const channel = channelOf(params, respond);
    if (!channel) {
      return;
    }
    const input = params;
    const id = text(input.id);
    if (!id) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "id is required"));
      return;
    }
    const accountId = text(input.accountId) ?? DEFAULT_ACCOUNT_ID;
    try {
      const scoped = await removeChannelAllowFromStoreEntry({ channel, entry: id, accountId });
      // The default account also honours the unscoped legacy list, so the id goes from there too.
      const legacy =
        accountId === DEFAULT_ACCOUNT_ID ? await removeChannelAllowFromStoreEntry({ channel, entry: id }) : undefined;
      await setChannelAllowFromLabel({ channel, entry: id, accountId });
      respond(true, { channel, accountId, id, removed: scoped.changed || Boolean(legacy?.changed) });
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(error)));
    }
  },
};
