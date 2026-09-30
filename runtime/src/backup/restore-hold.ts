// The hold: a full restore arrives paused.
//
// Two instances on one Telegram bot, Discord bot, WhatsApp session or mailbox
// fight, and a rotating OAuth refresh token dies on whichever refreshes second.
// So every channel account, scheduled task, flow trigger, webhook and phone
// line a full restore brings arrives disabled, and the hold record lists
// exactly which of them were enabled at the source. `backup.import.golive`
// (restore-golive.ts) enables those and nothing else.
//
// Where each is held:
//   channel accounts   the staged config, before the restart (this file)
//   webhooks           the staged `webhook_endpoints` rows (this file)
//   phone lines        the staged phone-lines.db snapshot (voice line store)
//   scheduled tasks    live, by the scheduled-task applier (ctx.hold)
//   flow triggers      live, by the flow applier (ctx.hold)
//
// Plan: planning/backup-restore/full-export-import.md ("Arrive paused, then Go live").

import { setAccountEnabledInConfigSection } from "../channels/plugins/config-helpers.js";
import type { EasyConfig } from "../config/config.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/session-key.js";
import type { HeldItem } from "./full-contracts.js";

/** Collects what the appliers of one full restore disabled. Present on `ApplyContext.hold` only for a full restore. */
export class RestoreHoldCollector {
  readonly #items: HeldItem[] = [];

  add(item: HeldItem): void {
    this.#items.push(item);
  }

  addAll(items: readonly HeldItem[]): void {
    for (const item of items) {
      this.add(item);
    }
  }

  get items(): HeldItem[] {
    return [...this.#items];
  }
}

/** Keys of `channels` that are settings for every channel, not a channel. */
const NON_CHANNEL_KEYS = new Set(["defaults", "modelByChannel"]);

/** One configured channel account and whether it would run. */
export interface ConfiguredChannelAccount {
  channel: string;
  accountId: string;
  enabled: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Every channel account a `channels` config block configures: each entry of a
 * section's `accounts`, or, for a section without `accounts`, the one account
 * it configures at its top level (any key besides `enabled`). The same two
 * shapes `setAccountEnabledInConfigSection` writes.
 */
export function listConfiguredChannelAccounts(channels: unknown): ConfiguredChannelAccount[] {
  if (!isRecord(channels)) {
    return [];
  }
  const out: ConfiguredChannelAccount[] = [];
  for (const [channel, section] of Object.entries(channels)) {
    if (NON_CHANNEL_KEYS.has(channel) || !isRecord(section)) {
      continue;
    }
    const sectionEnabled = section.enabled !== false;
    if (section.accounts) {
      const accounts = isRecord(section.accounts) ? section.accounts : {};
      for (const [accountId, account] of Object.entries(accounts)) {
        const accountEnabled = !isRecord(account) || account.enabled !== false;
        out.push({ channel, accountId, enabled: sectionEnabled && accountEnabled });
      }
      continue;
    }
    if (Object.keys(section).some((key) => key !== "enabled")) {
      out.push({ channel, accountId: DEFAULT_ACCOUNT_ID, enabled: sectionEnabled });
    }
  }
  return out;
}

/** Sets channel accounts' `enabled` on a config object in place, through the channel config helper. */
export function setChannelAccountsEnabled(
  config: Record<string, unknown>,
  accounts: ReadonlyArray<{ channel: string; accountId: string }>,
  enabled: boolean,
): void {
  let next = config as EasyConfig;
  for (const account of accounts) {
    next = setAccountEnabledInConfigSection({
      cfg: next,
      sectionKey: account.channel,
      accountId: account.accountId,
      enabled,
      allowTopLevel: true,
    });
  }
  config.channels = next.channels;
}

/** Disables every enabled channel account in a staged config, in place, and returns what it held. */
export function holdChannelAccountsInConfig(config: Record<string, unknown>): HeldItem[] {
  const toHold = listConfiguredChannelAccounts(config.channels).filter((account) => account.enabled);
  setChannelAccountsEnabled(config, toHold, false);
  return toHold.map((account) => ({ kind: "channelAccount", channel: account.channel, accountId: account.accountId }));
}

/**
 * Disables every enabled, unrevoked webhook endpoint among staged
 * `webhook_endpoints` rows, in place, and returns what it held.
 */
export function holdWebhookRows(rows: Array<Record<string, unknown>>): HeldItem[] {
  const held: HeldItem[] = [];
  for (const row of rows) {
    const enabled = row.enabled === 1 || row.enabled === true;
    const revoked = row.revokedAt !== null && row.revokedAt !== undefined;
    if (enabled && !revoked && typeof row.id === "string") {
      row.enabled = 0;
      held.push({ kind: "webhook", id: row.id });
    }
  }
  return held;
}
