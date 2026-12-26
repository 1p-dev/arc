/**
 * One-time operator confirmation for whole-site Arc apps: stored in `ui.prefs` under the reserved key `apps.siteWide`
 * (`{ v: 1, confirmed: Record<appKey, AppSiteWideConfirm> }`), carried by backups like `apps.placements` and
 * `apps.pages`.
 *
 * When is a one-time confirmation required?
 * - When `appIsThisInstallations(ref)` answers false (a downloaded/external app; none exist yet), OR
 * - When the app's scope project is a pretend project (`isPretendProject`, D-1127).
 *
 * One writer: this module (`recordAppSiteWideConfirm`, `clearAppSiteWideConfirm`). `ui.prefs.set` refuses
 * `apps.siteWide` (`RESERVED_UI_PREFS_KEYS`). Confirmation is recorded only from the operator's own paired-device RPC
 * (`apps.siteWide.confirm`, `site-wide-rpc.ts`) or after the operator explicitly answers "yes" on a take-on approval
 * card (`agents/tools/apps-site-wide-card.ts`). Cleared when the app is removed (`apps/service.ts`). Both are announced
 * as `apps.changed`, here and by the service's remove.
 */

import type { DatabaseSync } from "node:sqlite";
import { isPretendProject } from "../arc-live/pretend.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { readUiPrefs, updateUiPref } from "../ui-prefs/store.js";
import { APP_SITE_WIDE_CONFIRMED_EVT, appsLog, type AppsLog } from "./apps-log.js";
import { emitAppsChanged } from "./events.js";
import { appIsThisInstallations } from "./permissions/index.js";
import { appRefKey, type AppRef } from "./types.js";

export const APP_SITE_WIDE_PREFS_KEY = "apps.siteWide";
/** Maximum stored per-app site-wide confirmation entries. */
export const APP_SITE_WIDE_CONFIRMS_MAX = 200;

export type AppSiteWideConfirm = {
  appKey: string;
  confirmedAt: string;
  deviceId: string;
};

export type AppSiteWideState = {
  v: 1;
  confirmed: Record<string, AppSiteWideConfirm>;
};

export type AppSiteWideConfirmReason = "external_app" | "pretend_project";

const MAX_APP_KEY_CHARS = 160;
const MAX_DEVICE_ID_CHARS = 128;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isValidAppKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_APP_KEY_CHARS &&
    !hasControlChars(value) &&
    (value.startsWith("arc/") || value.startsWith("project/"))
  );
}

function isValidDeviceId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim().length <= MAX_DEVICE_ID_CHARS &&
    !hasControlChars(value)
  );
}

function isValidIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && !Number.isNaN(Date.parse(value));
}

function readConfirmEntry(key: string, value: unknown): AppSiteWideConfirm | null {
  if (!isValidAppKey(key) || !value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as { appKey?: unknown; confirmedAt?: unknown; deviceId?: unknown };
  if (raw.appKey !== key || !isValidIsoTimestamp(raw.confirmedAt) || !isValidDeviceId(raw.deviceId)) {
    return null;
  }
  return {
    appKey: key,
    confirmedAt: raw.confirmedAt,
    deviceId: raw.deviceId.trim(),
  };
}

/** Parses stored `apps.siteWide`, forgiving malformed rows while capping size. */
export function parseAppSiteWide(value: unknown): AppSiteWideState {
  const confirmed: Record<string, AppSiteWideConfirm> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { v: 1, confirmed };
  }
  const raw = (value as { confirmed?: unknown }).confirmed;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { v: 1, confirmed };
  }
  let count = 0;
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= APP_SITE_WIDE_CONFIRMS_MAX) {
      break;
    }
    const parsed = readConfirmEntry(key, entry);
    if (parsed) {
      confirmed[key] = parsed;
      count += 1;
    }
  }
  return { v: 1, confirmed };
}

export function readAppSiteWideConfirms(db: DatabaseSync = getPlayerOneDb()): Record<string, AppSiteWideConfirm> {
  return parseAppSiteWide(readUiPrefs(db)[APP_SITE_WIDE_PREFS_KEY]).confirmed;
}

export function getAppSiteWideConfirm(ref: AppRef, db: DatabaseSync = getPlayerOneDb()): AppSiteWideConfirm | null {
  return readAppSiteWideConfirms(db)[appRefKey(ref)] ?? null;
}

export function hasAppSiteWideConfirm(ref: AppRef, db: DatabaseSync = getPlayerOneDb()): boolean {
  return getAppSiteWideConfirm(ref, db) !== null;
}

/**
 * Records a one-time whole-site confirmation for `ref` under `apps.siteWide` and writes the audit log line
 * (`[apps] evt=app-site-wide-confirmed`).
 */
export function recordAppSiteWideConfirm(
  input: { ref: AppRef; deviceId: string; confirmedAt?: string },
  deps: { db?: DatabaseSync; log?: AppsLog; emit?: () => void } = {},
): AppSiteWideConfirm {
  const deviceId = input.deviceId.trim();
  if (!isValidDeviceId(deviceId)) {
    throw new Error("invalid_device_id");
  }
  const confirmedAt = input.confirmedAt ?? new Date().toISOString();
  if (!isValidIsoTimestamp(confirmedAt)) {
    throw new Error("invalid_timestamp");
  }
  const appKey = appRefKey(input.ref);
  const record: AppSiteWideConfirm = { appKey, confirmedAt, deviceId };
  const db = deps.db ?? getPlayerOneDb();
  updateUiPref(
    APP_SITE_WIDE_PREFS_KEY,
    (stored) => {
      const current = parseAppSiteWide(stored).confirmed;
      const next: Record<string, AppSiteWideConfirm> = { ...current, [appKey]: record };
      const entries = Object.entries(next).slice(-APP_SITE_WIDE_CONFIRMS_MAX);
      return { v: 1, confirmed: Object.fromEntries(entries) } satisfies AppSiteWideState;
    },
    db,
    { emit: false },
  );
  const log = deps.log ?? appsLog();
  log.info({ evt: APP_SITE_WIDE_CONFIRMED_EVT, app: appKey, confirmedBy: deviceId });
  (deps.emit ?? emitAppsChanged)();
  return record;
}

/** Clears the stored whole-site confirmation for `ref` (called when the app is removed). */
export function clearAppSiteWideConfirm(ref: AppRef, deps: { db?: DatabaseSync } = {}): boolean {
  const appKey = appRefKey(ref);
  const db = deps.db ?? getPlayerOneDb();
  let removed = false;
  updateUiPref(
    APP_SITE_WIDE_PREFS_KEY,
    (stored) => {
      const current = parseAppSiteWide(stored).confirmed;
      if (!Object.hasOwn(current, appKey)) {
        return { v: 1, confirmed: current } satisfies AppSiteWideState;
      }
      removed = true;
      const { [appKey]: _gone, ...rest } = current;
      return { v: 1, confirmed: rest } satisfies AppSiteWideState;
    },
    db,
    { emit: false },
  );
  return removed;
}

/**
 * Why this app requires a recorded one-time confirmation in `apps.siteWide` before minting a site-wide credential,
 * or null when none is required. Throws if `isPretendProject` cannot read config (fail closed).
 */
export function siteWideConfirmReason(params: {
  ref: AppRef;
  scopeProjectId: string;
  isThisInstallations?: (app: Pick<AppRef, "source" | "name"> & { projectId?: string }) => boolean;
  isPretendProject?: (projectId: string) => boolean;
}): AppSiteWideConfirmReason | null {
  const isThisInstall = params.isThisInstallations ?? appIsThisInstallations;
  if (!isThisInstall(params.ref)) {
    return "external_app";
  }
  const effectiveProjectId = params.ref.source === "project" ? params.ref.projectId : params.scopeProjectId;
  const checkPretend = params.isPretendProject ?? isPretendProject;
  if (checkPretend(effectiveProjectId)) {
    return "pretend_project";
  }
  return null;
}

/** Human-readable refusal sentence when a site-wide mint lacks its required one-time confirmation. */
export function siteWideConfirmMissingMessage(reason: AppSiteWideConfirmReason): string {
  return reason === "pretend_project"
    ? "Whole-site access for an app in a pretend project requires one-time operator confirmation because it can read every project's records."
    : "Whole-site access for this app requires one-time operator confirmation because it is not from this installation.";
}
