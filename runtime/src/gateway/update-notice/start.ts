/** Tells the owner once per upgraded install, in one Inbox entry, what to check after an update. */

import { askOperator, markOperatorNoticesRead } from "../../channels/operator/registry.js";
import { runPeriodicTask } from "../../infra/periodic-tasks.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { markOneTimeChecksDone } from "../../migrations/index.js";
import { WEB_UI_NOTIFICATION_CHANNEL_ID } from "../../notifications/web-ui.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { RELEASE_UPDATE_NOTICE_META_KEY, RIBBON_UPDATE_NOTICE_META_KEY } from "../../player-one-db/schema.js";
import { resolveRuntimeServiceVersion } from "../../version.js";

const log = createSubsystemLogger("gateway/update-notice");
const START_DELAY_MS = 0;

export const UPDATE_NOTICE_DEDUPE_KEY = RELEASE_UPDATE_NOTICE_META_KEY;
export const RIBBON_UPDATE_NOTICE_DEDUPE_KEY = RIBBON_UPDATE_NOTICE_META_KEY;

export const RIBBON_UPDATE_NOTICE_ENTRY: UpdateNoticeEntry = {
  question: "Arc has a new look",
  context: [
    "Chats, Inbox, Dashboard and Manage are now a bar of icons on the left, with your chats beside it. " +
      "Your pinned chats and folders are still there.",
    "Pages you had in the menu aren't on the bar yet. Press + to add them, or a project, a chat or an agent.",
    "Prefer one column? Turn on Compact Sidebar under [Admin > User](/admin/user).",
  ].join("\n\n"),
};

export type UpdateNoticeEntry = {
  question: string;
  context: string;
};

export type UpdateNoticeDeps = {
  version?: string;
  raise: (entry: UpdateNoticeEntry, dedupeKey: string) => Promise<void>;
  isStopped?: () => boolean;
};

const readMeta = (key: string): string | undefined =>
  (
    getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as
      | { value?: string }
      | undefined
  )?.value;

/** Build the one-time owner Inbox entry for the running Arc version. */
export function buildUpdateNoticeEntry(version: string): UpdateNoticeEntry {
  const trimmed = version.trim();
  const running = trimmed && trimmed !== "unknown" && trimmed !== "0.0.0" ? trimmed : "";
  const question = running
    ? `Arc was updated to ${running}: please check two pages`
    : "Arc was updated: please check two pages";
  const context = [
    "This is also a security update. Two things only you can check:",
    "- [Admin, Security, Devices](/admin/devices): remove any device you don't recognise.",
    "- [Admin, AI Providers, Harnesses](/admin/harnesses?tab=harnesses): " +
      "reporting and claude.ai connectors should be off, unless you turned them on.",
    "",
    "New: the Fast switch in a chat now works, on models that have a fast mode " +
      "(Claude needs an API key for it). It costs more, or uses up your plan faster.",
  ].join("\n");
  return { question, context };
}

export async function postUpdateNoticeOnce(deps: UpdateNoticeDeps): Promise<boolean> {
  const version = deps.version ?? resolveRuntimeServiceVersion(process.env, "");
  let posted = false;
  const errors: unknown[] = [];
  for (const [key, build] of [
    [RELEASE_UPDATE_NOTICE_META_KEY, () => buildUpdateNoticeEntry(version)],
    [RIBBON_UPDATE_NOTICE_META_KEY, () => RIBBON_UPDATE_NOTICE_ENTRY],
  ] as const) {
    if (deps.isStopped?.()) {
      break;
    }
    if (readMeta(key) !== undefined) {
      continue;
    }
    try {
      await deps.raise(build(), key);
      markOneTimeChecksDone(getPlayerOneDb(), [key]);
      log.info(`evt=update-notice-posted key=${key}`);
      posted = true;
    } catch (error) {
      if (errors.length > 0) {
        log.warn(`evt=update-notice-failed key=${key} error=${String(error)}`);
      }
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw errors[0];
  }
  return posted;
}

export const raiseUpdateNoticeEntry: UpdateNoticeDeps["raise"] = async (entry, dedupeKey) => {
  const source = {
    kind: "system" as const,
    id: "arc-update",
    label: "Arc",
    installationWide: true as const,
  };
  const asked = await askOperator({
    ...entry,
    source,
    expectReply: false,
    channels: [WEB_UI_NOTIFICATION_CHANNEL_ID],
    dedupeKey,
  });
  if (!asked.deduplicated) {
    markOperatorNoticesRead([asked.requestId], { unread: true });
  }
};

export function startUpdateNotice(
  options: {
    delayMs?: number;
    deps?: UpdateNoticeDeps;
    onError?: (error: unknown) => void;
  } = {},
): () => void {
  let stopped = false;
  const failed = (error: unknown) => {
    log.warn(`evt=update-notice-failed error=${String(error)}`);
    options.onError?.(error);
  };
  const look = async () => {
    const baseDeps: UpdateNoticeDeps = options.deps ?? {
      raise: raiseUpdateNoticeEntry,
    };
    await postUpdateNoticeOnce({
      ...baseDeps,
      isStopped: () => stopped || Boolean(baseDeps.isStopped?.()),
    });
  };
  const timer = setTimeout(
    () => void runPeriodicTask("update-notice", look, failed),
    options.delayMs ?? START_DELAY_MS,
  );
  timer.unref?.();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
