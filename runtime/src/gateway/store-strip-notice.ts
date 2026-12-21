import {
  getRecordedStoreHealEventsThisBoot,
  onStoreHealEvent,
  type StoreHealEvent,
  type StoreHealRestoredCounts,
} from "../agents/auth-profiles/store-sidecar.js";
import { playerOneStatePath } from "../canon/paths.js";
import { notifyOperator } from "../channels/operator/registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readJsonFile, writeJsonAtomic } from "../infra/json-files.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getDisarmedOldCliNamesThisBoot } from "./old-cli-disarm.js";

/**
 * One-off operator alert when Arc detects that an older CLI rewrote
 * `auth-profiles.json` in a legacy fixed-payload format:
 *
 * - Form 1 (`kind: "restored"`): Arc restored lost sections and machine sign-ins
 *   from `auth-profiles.arc.json`, keyed on the sidecar save time so the same
 *   rewrite never alerts twice while a later rewrite alerts again.
 * - Form 2 (`kind: "stripped_no_sidecar"`): an install stripped before this fix
 *   shipped (no sidecar to restore from), keyed on the stripped-store signature
 *   and fired at most once.
 *
 * Never includes account IDs, filesystem paths, or secret material in the text.
 */

export const STORE_STRIP_NOTICE_FILE = "store-strip-notice.json";

/** Wait for the operator bell/channels to settle before flushing boot heal alerts. */
export const STORE_STRIP_NOTICE_DELAY_MS = 25_000;

const MAX_REMEMBERED_KEYS = 50;
const log = createSubsystemLogger("gateway/store-strip-notice");

export type StoreStripNoticeRecord = {
  version: 1;
  announcedKeys: string[];
};

export type StoreStripNoticeDeps = {
  readRecord: () => Promise<StoreStripNoticeRecord>;
  writeRecord: (record: StoreStripNoticeRecord) => Promise<void>;
  notify: (params: { message: string; dedupeKey: string }) => Promise<unknown>;
  disarmedPrograms: () => readonly string[];
};

export function parseStoreStripNoticeRecord(value: unknown): StoreStripNoticeRecord {
  if (!value || typeof value !== "object") {
    return { version: 1, announcedKeys: [] };
  }
  const rawKeys = (value as { announcedKeys?: unknown }).announcedKeys;
  const announcedKeys = Array.isArray(rawKeys)
    ? rawKeys.filter((entry): entry is string => typeof entry === "string" && entry.length > 0 && entry.length <= 200)
    : [];
  return { version: 1, announcedKeys: [...new Set(announcedKeys)].slice(-MAX_REMEMBERED_KEYS) };
}

function productionDeps(): StoreStripNoticeDeps {
  const file = playerOneStatePath(STORE_STRIP_NOTICE_FILE);
  return {
    readRecord: async () => parseStoreStripNoticeRecord(await readJsonFile<unknown>(file)),
    writeRecord: (record) => writeJsonAtomic(file, record, { trailingNewline: true }),
    notify: ({ message, dedupeKey }) =>
      notifyOperator({
        message,
        source: { kind: "agent", agentId: "system" },
        urgency: "normal",
        dedupeKey,
      }),
    disarmedPrograms: () => getDisarmedOldCliNamesThisBoot(),
  };
}

/** Stable deduplication key for one store-strip heal or no-sidecar detection event. */
export function storeStripEventKey(event: StoreHealEvent): string {
  if (event.kind === "restored") {
    return `restored:${event.sidecarSavedAt}`;
  }
  return event.signature;
}

function joinList(items: readonly string[]): string {
  if (items.length === 0) {
    return "";
  }
  if (items.length === 1) {
    return items[0] ?? "";
  }
  if (items.length === 2) {
    return `${items[0]} and ${items[1]}`;
  }
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function formatUtcMinute(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return "an earlier time";
  }
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function sanitizeProgramName(name: string): string | undefined {
  const trimmed = name.trim();
  // Only allow safe CLI tokens (never paths, ids, or secrets).
  return /^[a-z0-9._-]+$/i.test(trimmed) ? trimmed : undefined;
}

function formatCauseSubject(disarmedPrograms: readonly string[]): string {
  const safeNames = [...new Set(disarmedPrograms.map(sanitizeProgramName).filter((n): n is string => Boolean(n)))];
  if (safeNames.length === 1) {
    return `An older ${safeNames[0]} command`;
  }
  if (safeNames.length > 1) {
    return `Older ${joinList(safeNames)} commands`;
  }
  return "Something on this computer, most likely an old OpenClaw or clawdbot command,";
}

function formatRestoredItems(restored: StoreHealRestoredCounts): string {
  const parts: string[] = [];
  if (restored.machineSignIns > 0) {
    const n = restored.machineSignIns;
    parts.push(
      n === 1
        ? "1 sign-in held on a computer (such as Antigravity)"
        : `${n} sign-ins held on a computer (such as Antigravity)`,
    );
  }
  if (restored.agentUse) {
    parts.push('the "Let my agents use it" switches');
  }
  if (restored.accountUse) {
    parts.push('the "Use in Arc" switches');
  }
  if (restored.placesAndYeses) {
    parts.push("where each account is used and your yeses for it");
  }
  if (restored.operatorDisabled) {
    parts.push("accounts you switched off");
  }
  if (restored.externalCliRemoved) {
    parts.push("accounts you removed");
  }
  if (restored.ownerBilling) {
    parts.push("your account billing settings");
  }
  if (parts.length === 0) {
    return "your account settings";
  }
  return joinList(parts);
}

/** Format the operator-facing alert message in either the restored or no-sidecar form. */
export function formatStoreStripAlertMessage(event: StoreHealEvent, disarmedPrograms: readonly string[] = []): string {
  const cause = formatCauseSubject(disarmedPrograms);

  if (event.kind === "restored") {
    const whenClause =
      event.rewrittenAt !== undefined && Number.isFinite(event.rewrittenAt)
        ? `at ${formatUtcMinute(event.rewrittenAt)}`
        : `(noticed at ${formatUtcMinute(event.healedAt)})`;
    const items = formatRestoredItems(event.restored);
    return [
      "**Your accounts were rewritten by an older program, and Arc put them back.**",
      `${cause} saved your account list in an older format ${whenClause}. That format has no room for your account settings, so it dropped them. Arc restored what was lost: ${items}. Nothing needs doing. If it happens again, tell support which program you ran.`,
    ].join("\n");
  }

  const undoClause =
    event.droppedChatBillingStamps > 0 ? ", and Arc undid the automatic yeses a restart gave them" : "";
  return [
    "**Your accounts were rewritten by an older program, and Arc couldn't put everything back.**",
    `${cause} saved your account list in an older format before this update. That format has no room for your account settings, so it dropped them. Your accounts and sign-in keys are still there. Accounts that bill per use are now used for chat, and for work agents do on their own, only when you pick them${undoClause}. Please check in Accounts where each account is used, which accounts your agents may use, and any sign-ins held on a computer (such as Antigravity), and sign those in again. If it happens again, tell support which program you ran.`,
  ].join("\n");
}

let noticeQueue: Promise<void> = Promise.resolve();

/**
 * Deliver one store-strip alert if its key has not already been announced.
 * Serialized so rapid events cannot race on `store-strip-notice.json`.
 * Never throws.
 */
export async function announceStoreStripEvent(
  event: StoreHealEvent,
  deps: StoreStripNoticeDeps = productionDeps(),
): Promise<boolean> {
  let announced = false;
  const run = async (): Promise<void> => {
    try {
      const key = storeStripEventKey(event);
      const record = await deps.readRecord();
      if (record.announcedKeys.includes(key)) {
        return;
      }
      const message = formatStoreStripAlertMessage(event, deps.disarmedPrograms());
      await deps.notify({ message, dedupeKey: `auth-store-strip:${key}` });
      const nextKeys = [...record.announcedKeys, key].slice(-MAX_REMEMBERED_KEYS);
      await deps.writeRecord({ version: 1, announcedKeys: nextKeys });
      announced = true;
      log.info(`evt=store_strip_notice_sent kind=${event.kind}`);
    } catch (err) {
      log.warn(`evt=store_strip_notice_failed error=${formatErrorMessage(err)}`);
    }
  };
  noticeQueue = noticeQueue.then(run, run);
  await noticeQueue;
  return announced;
}

let activeWatcherUnsubscribe: (() => void) | undefined;

/**
 * Flush any heal events recorded earlier in this boot and subscribe to future
 * mid-run heal events so they alert the operator right after their save succeeds.
 * Replaces any prior watcher so SIGUSR1 reloads never leak duplicate listeners.
 * Returns an unsubscribe function.
 */
export async function startStoreStripNoticeWatcher(deps: StoreStripNoticeDeps = productionDeps()): Promise<() => void> {
  activeWatcherUnsubscribe?.();
  const unsubscribe = onStoreHealEvent((event) => {
    void announceStoreStripEvent(event, deps);
  });
  activeWatcherUnsubscribe = unsubscribe;
  for (const event of getRecordedStoreHealEventsThisBoot()) {
    await announceStoreStripEvent(event, deps);
  }
  return () => {
    unsubscribe();
    if (activeWatcherUnsubscribe === unsubscribe) {
      activeWatcherUnsubscribe = undefined;
    }
  };
}
