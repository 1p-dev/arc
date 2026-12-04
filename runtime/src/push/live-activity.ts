import { createHmac } from "node:crypto";
import { isProgressNoteLine } from "../shared/text/progress-notes.js";
import {
  type ApnsPushMessage,
  type FcmPushMessage,
  type PushInstanceFacts,
  previewLine,
  pushChatRef,
} from "./notification.js";
import { runToolLabel, runToolLabelWithoutPreview } from "./run-labels.js";

/**
 * What a run's status on a phone says, and the wire shapes it is sent in: an
 * APNs `liveactivity` push for the iPhone's Live Activity, and an FCM data
 * message for the Android app's ongoing notification.
 *
 * Pure: a run's progress, a token's preview choice and the instance's facts go
 * in, a message comes out. `run-push.ts` decides when.
 *
 * THE CONTENT STATE IS THE APP'S. ActivityKit decodes `content-state` straight
 * into the app's `RunActivityAttributes.ContentState` (`label`, `phase`,
 * `startedAt`, `endedAt`), and `attributes` into `RunActivityAttributes`
 * (`accountId`, `chatRef`, `agentName`, `title`; the app's `agentEmoji` is
 * optional and never sent); a field that does not decode makes iOS drop the
 * push without a word. Its dates are Swift's default `Date` coding: seconds
 * since 1 January 2001.
 *
 * NO SESSION KEY LEAVES THE INSTANCE. As in a notification (`notification.ts`),
 * the chat is named by `chatRef`, a keyed digest of the session key under the
 * phone's `refKey`, and the Android collapse key is keyed the same way: Apple,
 * Google and the relay see neither the key nor a plain hash of it.
 *
 * PRIVACY IS THE NOTIFICATIONS' RULE (`notification.ts`). Without a preview
 * the label is a fixed word or the running tool's name, never the agent's
 * words; with one (the person and the instance both allow it) it may be the
 * reply's newest progress note. The chat's title is sent only with a preview,
 * as one plain line of at most `PUSH_PREVIEW_MAX_CHARS`.
 */

export type RunPushPhase = "working" | "streaming" | "done" | "stopped" | "failed";

export type RunProgress = {
  chatId: string;
  runId: string;
  phase: RunPushPhase;
  /** The agent's name. */
  agentName: string;
  /** The chat's title, sent only where a preview may be. */
  chatTitle?: string;
  /** The tool the run last started, by its own name. */
  toolName?: string;
  /** The reply's newest whole progress note, the `[*]` line, without its marker. */
  note?: string;
  /** Which of the two came last. */
  newest?: "tool" | "note";
  startedAtMs: number;
  endedAtMs?: number;
};

/** The words for an ended run, as the apps say them. */
const ENDED_WORDS: Record<"done" | "stopped" | "failed", string> = {
  done: "Done",
  stopped: "Stopped",
  failed: "Failed",
};

/** Seconds between the Unix epoch and Swift's reference date, 1 January 2001. */
const SWIFT_REFERENCE_DATE_SEC = 978_307_200;
/** How long an activity may go without a push before iOS shows it as out of date. */
export const LIVE_ACTIVITY_STALE_AFTER_SEC = 120;
/** How long an ended run's last state stays on the lock screen. */
export const LIVE_ACTIVITY_ENDED_FOR_SEC = 12;
/** The type name iOS starts an activity of; the app's `ActivityAttributes`. */
export const LIVE_ACTIVITY_ATTRIBUTES_TYPE = "RunActivityAttributes";
/** The fixed body of the alert a push-to-start shows: never the agent's words. */
export const LIVE_ACTIVITY_START_BODY = "Working";

export function isRunOver(phase: RunPushPhase): phase is "done" | "stopped" | "failed" {
  return phase === "done" || phase === "stopped" || phase === "failed";
}

/** A time as Swift's `Date` decodes it by default. */
export function swiftDate(ms: number): number {
  return ms / 1000 - SWIFT_REFERENCE_DATE_SEC;
}

/**
 * The newest whole progress note in a reply still arriving: a `[*]` line with
 * a line after it. The last line may still be arriving and is not read.
 */
export function newestProgressNote(text: string): string | undefined {
  const lines = text.split("\n").slice(0, -1);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (isProgressNoteLine(line)) {
      const note = line.replace(/^\s*\[\*\]\s?/, "").trim();
      if (note) {
        return note;
      }
    }
  }
  return undefined;
}

/** What the status says the run is doing, for a token that may or may not be shown words. */
export function runLabel(progress: RunProgress, previewAllowed: boolean): string {
  if (isRunOver(progress.phase)) {
    return ENDED_WORDS[progress.phase];
  }
  if (previewAllowed && progress.note && (progress.newest === "note" || !progress.toolName)) {
    return previewLine(progress.note) || (progress.toolName ? runToolLabel(progress.toolName) : "Working");
  }
  if (progress.toolName) {
    return previewAllowed ? runToolLabel(progress.toolName) : runToolLabelWithoutPreview(progress.toolName);
  }
  // The engine's words for a run with no tool and no note, so the phone's own label and a push agree.
  return progress.phase === "streaming" ? "Writing" : "Thinking";
}

/** `RunActivityAttributes.ContentState`, as ActivityKit decodes it. */
export function runContentState(progress: RunProgress, previewAllowed: boolean): Record<string, unknown> {
  return {
    label: runLabel(progress, previewAllowed),
    phase: progress.phase,
    startedAt: swiftDate(progress.startedAtMs),
    ...(typeof progress.endedAtMs === "number" ? { endedAt: swiftDate(progress.endedAtMs) } : {}),
  };
}

export type LiveActivityEvent = "start" | "update" | "end";

export type LiveActivityStart = {
  /** The app's own name for the account, from the push-to-start registration. */
  accountId: string;
};

/**
 * An APNs `liveactivity` push. `update` and `end` go to an activity's own
 * token; `start` to the phone's push-to-start token, with the attributes the
 * new activity is made of and an alert, as Apple requires.
 */
export function buildLiveActivityPush(params: {
  event: LiveActivityEvent;
  progress: RunProgress;
  previewAllowed: boolean;
  facts: Pick<PushInstanceFacts, "nowMs">;
  /** The token's `refKey`: a start names its chat by `chatRef` under it. */
  refKey: string;
  start?: LiveActivityStart;
}): ApnsPushMessage {
  const { event, progress, previewAllowed } = params;
  const nowSec = Math.floor(params.facts.nowMs / 1000);
  const aps: Record<string, unknown> = {
    timestamp: nowSec,
    event,
    "content-state": runContentState(progress, previewAllowed),
  };
  if (event === "end") {
    aps["dismissal-date"] = nowSec + LIVE_ACTIVITY_ENDED_FOR_SEC;
  } else {
    aps["stale-date"] = nowSec + LIVE_ACTIVITY_STALE_AFTER_SEC;
  }
  if (event === "start") {
    aps["attributes-type"] = LIVE_ACTIVITY_ATTRIBUTES_TYPE;
    aps.attributes = {
      accountId: params.start?.accountId ?? "",
      chatRef: pushChatRef(params.refKey, progress.chatId),
      agentName: progress.agentName,
      title: runTitle(progress, previewAllowed) ?? "",
    };
    aps.alert = { title: progress.agentName, body: LIVE_ACTIVITY_START_BODY };
    // The started activity gets a push token of its own, which the app registers.
    aps["input-push-token"] = 1;
  }
  return {
    family: "apns",
    payload: { aps },
    pushType: "liveactivity",
    // A start and an end are what the person sees change; the steps between may wait for a good moment.
    priority: event === "update" ? "5" : "10",
    // An update nobody received in time is replaced by the next; an end is kept for an hour.
    expiresAtSec: nowSec + (event === "end" ? 3600 : LIVE_ACTIVITY_STALE_AFTER_SEC),
  };
}

/** The chat's title for a token that may be shown words: one plain line, clamped; else none. */
function runTitle(progress: RunProgress, previewAllowed: boolean): string | undefined {
  return previewAllowed && progress.chatTitle ? previewLine(progress.chatTitle) || undefined : undefined;
}

/**
 * The Android collapse key of a chat's run status: one per chat and phone. A
 * keyed digest under the phone's `refKey`, as `pushCollapseId` is for a
 * notification, of a subject of its own (`run:`), so a run's status never
 * replaces the chat's reply notification.
 */
export function runCollapseKey(refKey: string, chatId: string): string {
  return createHmac("sha256", Buffer.from(refKey, "base64url"))
    .update(`run:${chatId}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

/**
 * The FCM data message for the Android app's ongoing notification. A data
 * message, with no `notification`, so it always reaches the app's own code,
 * which shows, updates or clears the notification. Every value is a string.
 */
export function buildRunFcmMessage(params: {
  token: string;
  /** The registration's `refKey`: the chat goes as `chatRef` under it. */
  refKey: string;
  /** `start` for the first message this token hears of the run, `end` for its last. */
  event: LiveActivityEvent;
  progress: RunProgress;
  previewAllowed: boolean;
  facts: Pick<PushInstanceFacts, "instanceOrigin">;
}): FcmPushMessage {
  const { progress, previewAllowed, event } = params;
  const over = event === "end";
  const title = runTitle(progress, previewAllowed);
  return {
    family: "fcm",
    message: {
      token: params.token, // secret-scan-ok: the caller's value passed on, no literal
      data: {
        kind: "run",
        event,
        ...(params.facts.instanceOrigin ? { instance: params.facts.instanceOrigin } : {}),
        chatRef: pushChatRef(params.refKey, progress.chatId),
        runId: progress.runId,
        phase: progress.phase,
        label: runLabel(progress, previewAllowed),
        agentName: progress.agentName,
        ...(title ? { title } : {}),
        startedAt: String(progress.startedAtMs),
        ...(typeof progress.endedAtMs === "number" ? { endedAt: String(progress.endedAtMs) } : {}),
      },
      android: {
        collapse_key: runCollapseKey(params.refKey, progress.chatId),
        // Only the start and the end wake a phone in Doze at once; a step may wait for its next window.
        priority: event === "update" ? "NORMAL" : "HIGH",
        // A step nobody received in time is replaced by the next; the end is kept for an hour.
        ttl: over ? "3600s" : "60s",
      },
    },
  };
}
