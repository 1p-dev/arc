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
//   (installed code)   (`heldCodeStagingDir`) and put in place at Go live;
//                      a Workspace's own plugin folder is kept aside the same
//                      way, by the Workspace applier (`holdWorkspacePlugins`)
//   hosted apps        the hold marker: no app starts while it exists
//   secret providers   the hold marker: no provider runs a program while it
//                      exists (secrets/resolve.ts), so the settings that use
//                      one stay off until Go live restarts Player One
//   webhooks           the staged `webhook_endpoints` rows (this file)
//   API keys           the staged `api_keys` rows arrive revoked, listed to
//                      reissue: the store has no paused state (this file)
//   A2A grants         the staged `a2a_grants` rows arrive pending (this file)
//   phone lines        the staged phone-lines.db snapshot (voice line store)
//   scheduled tasks    live, by the scheduled-task applier (ctx.hold)
//   flow triggers      live, by the flow applier (ctx.hold)
//
// A staged row is judged as the target's table will store it: SQLite turns
// `'1'`, `1.0` and `true` into 1 in an INTEGER column, and a column the row
// leaves out takes its default, so the hold reads each value through SQLite's
// own conversion (`asStoredIntegers`) rather than comparing the archive's JSON.
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Arrive paused, then Go live").

import { cpSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setAccountEnabledInConfigSection } from "../channels/plugins/config-helpers.js";
import type { PlayerOneConfig } from "../config/config.js";
import { HISTORY_READ_SERVICE_KEY_NAME } from "../gateway/api-keys-store.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/session-key.js";
import { toSqlValue } from "./boot-restore.js";
import { isSafeRelativePath, restoreStagingDir, type HeldItem } from "./full-contracts.js";
import { scrubBackupStatusText } from "./progress.js";
import { assertNoSymlinkBelow, resolveUnderRoot } from "./restore-roots.js";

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
  let next = config as PlayerOneConfig;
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
 * Values as an INTEGER column stores them, by SQLite's own conversion on a
 * scratch table: `'1'`, `' 1'`, `1.0` and `true` are all 1 there, `'yes'`
 * stays text. A value the row leaves out stays `undefined`, for the caller to
 * read as the column's default.
 */
export function asStoredIntegers(values: readonly unknown[]): unknown[] {
  if (values.length === 0) {
    return [];
  }
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE v (i INTEGER PRIMARY KEY, x INTEGER)");
    const insert = db.prepare("INSERT INTO v (i, x) VALUES (?, ?)");
    values.forEach((value, index) => {
      insert.run(index, toSqlValue(value));
    });
    const stored = new Map(
      (db.prepare("SELECT i, x FROM v").all() as Array<{ i: number; x: unknown }>).map((row) => [row.i, row.x]),
    );
    return values.map((value, index) => (value === undefined ? undefined : stored.get(index)));
  } finally {
    db.close();
  }
}

/** Most characters kept on a held item's display name, matching other archive-supplied names. */
export const MAX_HELD_ITEM_NAME = 200;

/**
 * Display name for a held item: control/format chars and credential/file
 * tokens scrubbed, whitespace collapsed, capped at `MAX_HELD_ITEM_NAME`, and
 * omitted when blank or identical to `fallbackId`.
 */
export function heldItemName(value: unknown, fallbackId?: string): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = scrubBackupStatusText(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) {
    return undefined;
  }
  const capped =
    cleaned.length > MAX_HELD_ITEM_NAME ? `${cleaned.slice(0, MAX_HELD_ITEM_NAME - 1).trimEnd()}…` : cleaned;
  if (fallbackId !== undefined && capped === fallbackId) {
    return undefined;
  }
  return capped;
}

/**
 * Writes every staged `webhook_endpoints` row disabled, in place, and returns
 * the endpoints that were live at the source: enabled (a left-out `enabled`
 * is the column's default, on) and not revoked, as the table stores them.
 * Nothing from the archive arrives able to take a call.
 */
export function holdWebhookRows(rows: Array<Record<string, unknown>>): HeldItem[] {
  const enabled = asStoredIntegers(rows.map((row) => row.enabled));
  const revokedAt = asStoredIntegers(rows.map((row) => row.revokedAt));
  const held: HeldItem[] = [];
  rows.forEach((row, index) => {
    const live =
      (enabled[index] === undefined || enabled[index] === 1) &&
      (revokedAt[index] === undefined || revokedAt[index] === null);
    row.enabled = 0;
    if (live && typeof row.id === "string") {
      const name = heldItemName(row.name, row.id);
      held.push({ kind: "webhook", id: row.id, ...(name ? { name } : {}) });
    }
  });
  return held;
}

/**
 * Staged `a2a_peers` rows without the source's own identity: a row stays
 * only when its `is_self`, as the table stores it, is 0 (or left out, the
 * column's default). This instance keeps its own identity row.
 */
export function withoutSelfPeerRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const isSelf = asStoredIntegers(rows.map((row) => row.is_self));
  return rows.filter((_row, index) => isSelf[index] === undefined || isSelf[index] === 0);
}

/**
 * Every staged `a2a_grants` row that was active arrives pending, in place,
 * so no paired instance is let in before Go live; returns the grants to make
 * active again. `state` is a checked text column, so only the exact string
 * `active` authorises anything there.
 */
export function holdA2aGrantRows(rows: Array<Record<string, unknown>>): HeldItem[] {
  const held: HeldItem[] = [];
  for (const row of rows) {
    if (row.state === "active") {
      row.state = "pending";
      if (typeof row.grant_id === "string") {
        held.push({ kind: "a2aGrant", grantId: row.grant_id });
      }
    }
  }
  return held;
}

/**
 * The secret providers a staged config brings that run a program
 * (`secrets.providers.<name>` with source `exec`). None runs while the hold
 * marker is there; Go live restarts Player One so the references to them resolve.
 */
export function heldSecretProviders(config: Record<string, unknown>): HeldItem[] {
  const providerBlock = config.secrets;
  const providers = isRecord(providerBlock) && isRecord(providerBlock.providers) ? providerBlock.providers : {};
  return Object.entries(providers)
    .filter(([, provider]) => isRecord(provider) && provider.source === "exec")
    .map(([name]): HeldItem => ({ kind: "secretProvider", name }));
}

/** Where a full restore keeps installed plugins and hooks until Go live, relative to the root they land under. */
export function heldCodeStagingDir(importId: string): string {
  // `-` is not in an import id, so this never collides with another import's staging.
  return `${restoreStagingDir(importId)}-held`;
}

/** A Workspace's own plugin folder, relative to the Workspace: plugins load from the default agent's Workspace (plugins/roots.ts). */
export const WORKSPACE_PLUGINS_DIR = ".1p/extensions";

/** One path segment a restore may use as a folder name. */
export function isSafeSegment(name: string): boolean {
  return isSafeRelativePath(name) && !name.includes("/");
}

/**
 * Where a full restore keeps one Workspace's plugins until Go live, relative
 * to the config home (where Workspaces live): `<held>/workspaces/<id>/<name>`.
 */
export function heldWorkspacePluginDir(importId: string, workspaceId: string, name?: string): string {
  if (!isSafeSegment(workspaceId) || (name !== undefined && !isSafeSegment(name))) {
    throw new Error(`unsafe Workspace plugin path: ${workspaceId}/${name ?? ""}`);
  }
  return `${heldCodeStagingDir(importId)}/workspaces/${workspaceId}${name === undefined ? "" : `/${name}`}`;
}

/**
 * Keeps a restored Workspace's own plugins aside until Go live: moves every
 * entry of `<filesDir>/.1p/extensions` (the Workspace's extracted files)
 * under the config home's held staging, so the Workspace is merged without
 * them, and returns what it held. A plugin there loads at boot from the
 * default agent's Workspace, so it runs code exactly as an installed one does.
 */
export function holdWorkspacePlugins(params: {
  importId: string;
  workspaceId: string;
  filesDir: string;
  home: string;
}): HeldItem[] {
  const source = join(params.filesDir, WORKSPACE_PLUGINS_DIR);
  if (!existsSync(source)) {
    return [];
  }
  const held: HeldItem[] = [];
  for (const name of readdirSync(source).toSorted()) {
    const destination = resolveUnderRoot(
      params.home,
      heldWorkspacePluginDir(params.importId, params.workspaceId, name),
    );
    assertNoSymlinkBelow(params.home, destination);
    rmSync(destination, { recursive: true, force: true });
    // The extracted files sit on the state root, the held copy on the config
    // home: two mounts on a Kubernetes tenant, so a copy, not a rename.
    cpSync(join(source, name), destination, { recursive: true, dereference: false, verbatimSymlinks: true });
    held.push({ kind: "installedCode", store: "plugins", name, workspaceId: params.workspaceId });
  }
  rmSync(source, { recursive: true, force: true });
  return held;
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
