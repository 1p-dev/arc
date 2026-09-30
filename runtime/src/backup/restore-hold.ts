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
//   channel accounts   the staged config, before the restart (this file), and
//                      the hold marker: while `.restore/hold.json` exists no
//                      channel account starts at all, which covers the ones a
//                      config switch cannot (a default bot from a top-level or
//                      environment token, a channel that ignores `enabled`)
//   hooks              `hooks.enabled` and `hooks.internal.enabled` in the
//                      staged config (this file)
//   plugins, hooks     installed ones kept aside beside the staging
//   (installed code)   (`heldCodeStagingDir`) and put in place at Go live
//   hosted apps        the hold marker: no app autostarts while it exists
//   webhooks           the staged `webhook_endpoints` rows (this file)
//   API keys           the staged `api_keys` rows arrive revoked, listed to
//                      reissue: the store has no paused state (this file)
//   phone lines        the staged phone-lines.db snapshot (voice line store)
//   scheduled tasks    live, by the scheduled-task applier (ctx.hold)
//   flow triggers      live, by the flow applier (ctx.hold)
//
// Plan: planning/backup-restore/full-export-import.md ("Arrive paused, then Go live").

import { setAccountEnabledInConfigSection } from "../channels/plugins/config-helpers.js";
import type { EasyConfig } from "../config/config.js";
import { HISTORY_READ_SERVICE_KEY_NAME } from "../gateway/api-keys-store.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/session-key.js";
import { restoreStagingDir, type HeldItem } from "./full-contracts.js";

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

/** Where a full restore keeps installed plugins and hooks until Go live, relative to the root they land under. */
export function heldCodeStagingDir(importId: string): string {
  // `-` is not in an import id, so this never collides with another import's staging.
  return `${restoreStagingDir(importId)}-held`;
}

/**
 * Turns off, in a staged config and in place, the hook switches that would
 * act at boot: `hooks.enabled` (the /hooks ingress and the Gmail watcher) and
 * `hooks.internal.enabled` (hooks run on gateway events). Returns what it held.
 */
export function holdHooksInConfig(config: Record<string, unknown>): HeldItem[] {
  const hooks = config.hooks;
  if (!isRecord(hooks)) {
    return [];
  }
  const flags: Array<"enabled" | "internal.enabled"> = [];
  if (hooks.enabled === true) {
    hooks.enabled = false;
    flags.push("enabled");
  }
  if (isRecord(hooks.internal) && hooks.internal.enabled === true) {
    hooks.internal.enabled = false;
    flags.push("internal.enabled");
  }
  return flags.length > 0 ? [{ kind: "hooks", flags }] : [];
}

/**
 * Staged `api_keys` rows as a restore takes them: never the runtime's own
 * service key (the target provisions its own), and every live key revoked as
 * of `now`, because the store has no paused state and a key from the archive
 * must not open this instance before Go live. Returns the rows and the names
 * of the keys revoked, for the checklist.
 */
export function holdApiKeyRows(
  rows: Array<Record<string, unknown>>,
  now: number,
): { rows: Array<Record<string, unknown>>; revoked: string[] } {
  const revoked: string[] = [];
  const kept = rows.filter((row) => row.name !== HISTORY_READ_SERVICE_KEY_NAME);
  for (const row of kept) {
    if (row.revoked_at === null || row.revoked_at === undefined) {
      row.revoked_at = now;
      revoked.push(typeof row.name === "string" ? row.name : String(row.id));
    }
  }
  return { rows: kept, revoked };
}

/**
 * True when this instance serves the A2A origin the source's peers know it
 * by, which is the only case a restore brings the source's A2A tables.
 */
export function sameA2aOrigin(source: string | null | undefined, target: string | null): boolean {
  if (!source || !target) {
    return false;
  }
  try {
    return new URL(source).origin === new URL(target).origin;
  } catch {
    return false;
  }
}
