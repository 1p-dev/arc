import { createScopedChannelConfigAdapter } from "player-one/plugin-sdk/channel-config-helpers";
import {
  listLineAccountIds,
  resolveDefaultLineAccountId,
  resolveLineAccount,
  type PlayerOneConfig,
  type ResolvedLineAccount,
} from "../runtime-api.js";

/**
 * An allow-list entry without its prefix, a full id in LINE's own form: a capital letter and 32 small hex characters. A
 * chat's key holds the id in small letters, so the two compare equal only in one form.
 */
export function normalizeLineAllowFrom(entry: string): string {
  const id = entry.replace(/^line:(?:user:)?/i, "");
  return /^[UCR][a-f0-9]{32}$/i.test(id) ? id.charAt(0).toUpperCase() + id.slice(1).toLowerCase() : id;
}

export const lineConfigAdapter = createScopedChannelConfigAdapter<
  ResolvedLineAccount,
  ResolvedLineAccount,
  PlayerOneConfig
>({
  sectionKey: "line",
  listAccountIds: listLineAccountIds,
  resolveAccount: (cfg, accountId) => resolveLineAccount({ cfg, accountId: accountId ?? undefined }),
  defaultAccountId: resolveDefaultLineAccountId,
  clearBaseFields: ["channelSecret", "tokenFile", "secretFile"],
  resolveAllowFrom: (account) => account.config.allowFrom,
  formatAllowFrom: (allowFrom) =>
    allowFrom
      .map((entry) => String(entry).trim())
      .filter(Boolean)
      .map(normalizeLineAllowFrom),
});
