/**
 * Who may message a channel's bot, as a page shows it: the senders approved through pairing, with a
 * name where one was recorded, and Remove. On an account whose DM policy is `allowlist` the pairing
 * store is not read for messages (`mergeDmAllowFromSources`), so the list is the account's own
 * `allowFrom` instead, each entry marked `fromSettings`: a setting, which Remove here does not change.
 * A `*` in that list lets everybody in, so the answer says `anyone` rather than listing it as a sender.
 */
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { resolvePairingChannel } from "../../channels/plugins/pairing.js";
import { loadConfig } from "../../config/config.js";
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

/** The senders an `allowlist` account takes, from its settings; undefined for any other policy, or when it cannot be read. */
function settingsAllowlist(
  channel: ReturnType<typeof resolvePairingChannel>,
  accountId: string | undefined,
): { ids: string[]; anyone: boolean } | undefined {
  try {
    const plugin = getChannelPlugin(channel);
    if (!plugin?.security?.resolveDmPolicy) {
      return undefined;
    }
    const cfg = loadConfig();
    const id = accountId ?? resolveChannelDefaultAccountId({ plugin, cfg });
    const dm = plugin.security.resolveDmPolicy({ cfg, accountId: id, account: plugin.config.resolveAccount(cfg, id) });
    if (dm?.policy !== "allowlist") {
      return undefined;
    }
    const listed = (dm.allowFrom ?? []).map((entry) => String(entry).trim()).filter(Boolean);
    // As the channel compares them: `tg:111` in the settings is sender 111, the id a name is kept under.
    const ids = listed.filter((entry) => entry !== "*").map((entry) => dm.normalizeEntry?.(entry) ?? entry);
    return { ids: [...new Set(ids.filter(Boolean))], anyone: listed.includes("*") };
  } catch {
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
      const fromSettings = settingsAllowlist(channel, accountId);
      const ids = fromSettings?.ids ?? (await readChannelAllowFromStore(channel, process.env, accountId));
      const labels = await readChannelAllowFromLabels(channel, process.env, accountId);
      respond(true, {
        channel,
        ...(accountId ? { accountId } : {}),
        ...(fromSettings?.anyone ? { anyone: true } : {}),
        entries: ids.map((id) => ({
          id,
          ...(labels[id] ? { label: labels[id] } : {}),
          ...(fromSettings ? { fromSettings: true } : {}),
        })),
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
