import nodeFs from "node:fs";
import path from "node:path";
import { playerOneStatePath } from "../canon/paths.js";
import {
  cancelOperatorRequestByDedupeKey,
  claimOperatorRequestAction,
  finaliseOperatorRequestAction,
  getOperatorRequest,
  markOperatorNoticesRead,
  type NotifyRestoreSettingsParams,
  notifyRestoreSettings,
  releaseOperatorRequestAction,
} from "../channels/operator/registry.js";
import { mutateConfigFile } from "../config/mutate.js";
import { resolveConfigPath } from "../config/paths.js";
import { findSwappedSettings, type SwappedSettings } from "../config/settings-swap.js";
import { readJsonFile, writeJsonAtomic } from "../infra/json-files.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { captureRetiredProviderSettings } from "./provider-readd-record.js";

/**
 * The settings-swap notice (4.0.27). A 4.0.25 boot swapped 1p.json for an older
 * backup because the config held a retired key, which read as invalid until the
 * legacy migration had run; 4.0.26 stopped doing that. An instance it already
 * hit has the original beside the live file (1p.json.broken.<stamp>), and this
 * gives its operator the way back.
 *
 * Two parts, both here:
 *
 *  - The check, once per boot: when the newest kept original is a legacy-only
 *    swap (config/settings-swap.ts), ONE bell notice offers "Restore my
 *    settings". The notice is raised once per swap, remembered in the state
 *    directory; dismissing it is allowed and it does not come back. A real
 *    corruption recovery raises nothing.
 *  - The restore, which only the notice's button reaches (the
 *    `config.restoreSwappedSettings` method): it backs the live config up
 *    first, then writes the kept original, its legacy entries migrated out,
 *    through the normal config writer. Nothing here ever restores by itself.
 *
 * Neither part prints or logs a value from either file: byte counts, file
 * names and legacy paths only. Neither throws into the boot.
 */

export const SETTINGS_SWAP_DEDUPE_KEY = "config:settings-swap";
export const SETTINGS_SWAP_NOTICE_FILE = "settings-swap-notice.json";
export const SETTINGS_SWAP_WRITER_LABEL = "settings-swap-restore";
export const SETTINGS_SWAP_NOTICE_TITLE = "Your settings were replaced by an older backup when 4.0.25 started.";

/** How long the boot settles before the check reads the config directory. */
export const SETTINGS_SWAP_CHECK_DELAY_MS = 25_000;

const log = createSubsystemLogger("gateway/settings-swap");

/** An error named for the log by its type and code, never its message: a writer's validation message can echo a value. */
function describeError(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return `${err instanceof Error ? err.name : "error"}${typeof code === "string" ? ` ${code}` : ""}`;
}

/** What the check remembers between boots: which swap it has spoken about, and whether it was undone. */
export type SettingsSwapRecord = {
  version: 1;
  brokenName?: string;
  requestId?: string;
  raisedAt?: string;
  restoredAt?: string;
};

/** The record on disk, read as unknown: a hand-edited or half-written file degrades to an empty one. */
export function parseSettingsSwapRecord(value: unknown): SettingsSwapRecord {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const text = (key: string): string | undefined => {
    const value = raw[key];
    return typeof value === "string" && value && value.length <= 256 ? value : undefined;
  };
  return {
    version: 1,
    ...(text("brokenName") ? { brokenName: text("brokenName") } : {}),
    ...(text("requestId") ? { requestId: text("requestId") } : {}),
    ...(text("raisedAt") ? { raisedAt: text("raisedAt") } : {}),
    ...(text("restoredAt") ? { restoredAt: text("restoredAt") } : {}),
  };
}

export type SettingsSwapDeps = {
  configPath: () => string;
  find: (configPath: string) => SwappedSettings | null;
  readRecord: () => Promise<SettingsSwapRecord>;
  writeRecord: (record: SettingsSwapRecord) => Promise<void>;
  notify: (params: NotifyRestoreSettingsParams) => Promise<{ requestId: string }>;
  fs: typeof nodeFs;
};

function productionDeps(): SettingsSwapDeps {
  const file = playerOneStatePath(SETTINGS_SWAP_NOTICE_FILE);
  return {
    configPath: () => resolveConfigPath(),
    find: (configPath) => findSwappedSettings(configPath),
    readRecord: async () => parseSettingsSwapRecord(await readJsonFile<unknown>(file)),
    writeRecord: (record) => writeJsonAtomic(file, record, { trailingNewline: true }),
    // One pending copy: a copy of an earlier swap's notice, still unread, gives way to this one.
    notify: async (params) => {
      await cancelOperatorRequestByDedupeKey({ dedupeKey: SETTINGS_SWAP_DEDUPE_KEY, reason: "superseded" });
      return notifyRestoreSettings(params);
    },
    fs: nodeFs,
  };
}

/** The backup of the live config the restore makes first, named for the swap it undoes. */
export function settingsSwapBackupName(configPath: string, swap: Pick<SwappedSettings, "stamp">): string {
  return `${path.basename(configPath)}.before-restore.${swap.stamp}`;
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "an earlier boot" : `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The bell's text: the title, a plain line on what was swapped, and what the button does. */
export function settingsSwapMessage(swap: SwappedSettings, configPath: string): string {
  const base = path.basename(configPath);
  return [
    SETTINGS_SWAP_NOTICE_TITLE,
    `On ${formatWhen(swap.swappedAt)}, ${base} was swapped for an older backup (${swap.brokenBytes} bytes became ${swap.currentBytes}). Your settings from before the swap are kept beside it as ${swap.brokenName}.`,
    `Restore my settings puts them back. It replaces any change you made since the swap; your current settings are saved first as ${settingsSwapBackupName(configPath, swap)}.`,
  ].join("\n");
}

/**
 * Run the check once. Raises the notice when the newest kept original is a
 * legacy-only swap this record has not spoken about. The notice is sent before
 * it is remembered: one that fails to send is tried again at the next boot, and
 * the bell's dedupe key keeps that from showing two. Never throws.
 */
export async function runSettingsSwapCheck(deps: Partial<SettingsSwapDeps> = {}): Promise<void> {
  const d = { ...productionDeps(), ...deps };
  try {
    const configPath = d.configPath();
    const swap = d.find(configPath);
    if (!swap) {
      return;
    }
    const record = await d.readRecord();
    if (record.brokenName === swap.brokenName) {
      return;
    }
    const { requestId } = await d.notify({
      message: settingsSwapMessage(swap, configPath),
      buttonLabel: "Restore my settings",
      dedupeKey: SETTINGS_SWAP_DEDUPE_KEY,
    });
    try {
      await d.writeRecord({
        version: 1,
        brokenName: swap.brokenName,
        requestId,
        raisedAt: new Date().toISOString(),
      });
    } catch (err) {
      // The notice is in the bell and works without its record; only a later boot repeats it.
      log.warn(`evt=settings_swap_record_failed error=${describeError(err)}`);
    }
    log.info(
      `evt=settings_swap_announced kept=${swap.brokenName} keptBytes=${swap.brokenBytes} liveBytes=${swap.currentBytes} legacy=${swap.legacyPaths.length}`,
    );
  } catch (err) {
    log.warn(`evt=settings_swap_check_failed error=${describeError(err)}`);
  }
}

export type RestoreSwappedSettingsResult =
  | { ok: true; message: string; keptOriginal: string; backup: string }
  | { ok: false; error: SettingsSwapRefusal; message: string };

export type SettingsSwapRefusal =
  | "not_actionable"
  | "action_already_claimed"
  | "stale_notice"
  | "already_restored"
  | "nothing_to_restore"
  | "backup_failed"
  | "restore_failed";

const REFUSALS: Record<SettingsSwapRefusal, string> = {
  not_actionable: "That notice is no longer open, so nothing was restored.",
  action_already_claimed: "A restore is already running from this notice.",
  stale_notice: "That notice is for an earlier swap, so nothing was restored.",
  already_restored: "These settings were already restored, so nothing was changed.",
  nothing_to_restore:
    "The saved copy of your settings is no longer there, or no longer loads cleanly. Nothing was changed.",
  backup_failed: "Your current settings could not be backed up, so nothing was restored.",
  restore_failed: "The restore failed, and your settings are as they were.",
};

function refuse(error: SettingsSwapRefusal): RestoreSwappedSettingsResult {
  return { ok: false, error, message: REFUSALS[error] };
}

/** Copy the live config beside itself, never over an existing file. Returns the name used. */
function backUpLiveConfig(configPath: string, wanted: string, fs: typeof nodeFs): string {
  const dir = path.dirname(configPath);
  for (let n = 1; n < 100; n += 1) {
    const name = n === 1 ? wanted : `${wanted}-${n}`;
    try {
      fs.copyFileSync(configPath, path.join(dir, name), nodeFs.constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        continue;
      }
      throw err;
    }
    try {
      fs.chmodSync(path.join(dir, name), 0o600);
    } catch {
      // best-effort, as the backup ring's own copies
    }
    return name;
  }
  throw new Error("no free backup name");
}

/**
 * The restore, behind the notice's button. `requestId` must name the open
 * notice for the swap the record holds: that click is the only thing that
 * authorizes it. The notice's action is claimed for the run, so a second click
 * waits, and finished only when the restore has been written.
 *
 * Order: find the swap again and check it loads; back the live config up (a
 * failure stops here, nothing written); write the kept original with its
 * legacy entries migrated out, through the config writer, which also puts the
 * live file into the backup ring. The agents' registrations stay as they are:
 * they live in their own files, which the swap never touched.
 */
export async function restoreSwappedSettings(
  params: { requestId: string },
  deps: Partial<SettingsSwapDeps> = {},
): Promise<RestoreSwappedSettingsResult> {
  const d = { ...productionDeps(), ...deps };
  const request = getOperatorRequest(params.requestId);
  if (!request || request.status !== "pending" || request.action?.kind !== "restore_settings") {
    return refuse("not_actionable");
  }
  const claim = claimOperatorRequestAction({ requestId: params.requestId });
  if (!claim.ok) {
    return refuse(claim.error === "action_already_claimed" ? "action_already_claimed" : "not_actionable");
  }
  const { claimToken } = claim.claim;
  let finished = false;
  try {
    const configPath = d.configPath();
    const swap = d.find(configPath);
    if (!swap) {
      return refuse("nothing_to_restore");
    }
    const record = await d.readRecord();
    // A record that is missing (it failed to save) does not stop the open notice's own click.
    if (record.brokenName !== undefined && record.brokenName !== swap.brokenName) {
      return refuse("stale_notice");
    }
    if (record.brokenName === swap.brokenName && record.restoredAt) {
      return refuse("already_restored");
    }

    let backup: string;
    try {
      backup = backUpLiveConfig(configPath, settingsSwapBackupName(configPath, swap), d.fs);
    } catch (err) {
      log.warn(`evt=settings_swap_backup_failed error=${describeError(err)}`);
      return refuse("backup_failed");
    }

    try {
      await mutateConfigFile(
        (config) => {
          // The registrations of the agents are in their own files and were
          // never swapped; the original's list is the old one.
          const agents = (config.agents ?? {}) as { list?: unknown };
          const currentList = agents.list;
          for (const key of Object.keys(config)) {
            delete config[key];
          }
          Object.assign(config, structuredClone(swap.migrated));
          const restoredAgents = config.agents as Record<string, unknown> | undefined;
          if (currentList !== undefined) {
            config.agents = { ...restoredAgents, list: currentList };
          } else if (restoredAgents) {
            // None now: the original's list is of agents that may have been removed since.
            delete restoredAgents.list;
          }
        },
        { label: SETTINGS_SWAP_WRITER_LABEL },
      );
    } catch (err) {
      log.warn(`evt=settings_swap_restore_failed error=${describeError(err)}`);
      return refuse("restore_failed");
    }

    // Written. From here the swap counts as restored whatever else fails, so a
    // second click is refused: it would replace what was changed since.
    finished = true;
    try {
      await d.writeRecord({
        ...record,
        brokenName: swap.brokenName,
        requestId: params.requestId,
        restoredAt: new Date().toISOString(),
      });
    } catch (err) {
      log.warn(`evt=settings_swap_record_failed error=${describeError(err)}`);
    }
    // Names only: the retired settings the original carried feed the re-add
    // check at the next boot, as a boot's own migration does.
    await captureRetiredProviderSettings(swap.parsed);
    const finalised = await finaliseOperatorRequestAction({ requestId: params.requestId, claimToken }).catch(
      () => ({ ok: false as const }),
    );
    if (finalised.ok) {
      // The finished row would otherwise sit in the bell as an unread notice offering the restore.
      markOperatorNoticesRead([params.requestId]);
    } else {
      log.warn("evt=settings_swap_finalise_failed");
    }
    log.info(`evt=settings_swap_restored kept=${swap.brokenName} backup=${backup}`);
    return {
      ok: true,
      keptOriginal: swap.brokenName,
      backup,
      message: `Your settings from before the swap are back. Changes made since are replaced; the settings you had are saved as ${backup}.`,
    };
  } finally {
    if (!finished) {
      releaseOperatorRequestAction({ requestId: params.requestId, claimToken });
    }
  }
}
