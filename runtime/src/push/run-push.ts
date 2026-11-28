import type { LiveActivityRegistration } from "../infra/push-live-activities.js";
import type { PushRegistration } from "../infra/push-registrations.js";
import type { ChatKind } from "../sessions/session-kind.js";
import {
  buildLiveActivityPush,
  buildRunFcmMessage,
  type LiveActivityEvent,
  newestProgressNote,
  type RunProgress,
} from "./live-activity.js";
import { type BuiltPushMessage, type PushInstanceFacts, previewAllowed } from "./notification.js";
import type { PushOutbox } from "./outbox.js";
import type { PushProviders, PushSendTarget } from "./providers.js";

/**
 * A run's status on a phone whose app is not running: the iPhone's Live
 * Activity and the Android app's ongoing notification, moved by push while the
 * agent works.
 *
 * The agent-event handler tells this module four things about a run in a
 * chat: it started, it started a tool, its reply text grew, it ended. Nothing
 * is sent on that path; a send is queued on the push outbox.
 *
 * Who is told:
 *
 * - every Live Activity token registered for the chat (the app started that
 *   activity and handed its token over): update, then end;
 * - for a person's own chat (not a helper, a scheduled run or a channel's
 *   chat), every iPhone with a push-to-start token and no live connection, and
 *   that has no activity for the chat yet: a start, once per run. The activity
 *   it starts hands the app its own token, which joins the first list;
 * - for the same chats, every Android phone with no live connection: an FCM
 *   data message per step, and one for the end.
 *
 * A phone with a live connection follows the run itself (`observeRuns` in the
 * engine): it is not started for, and its own activity is not sent the steps
 * (the app moves it, in the engine's words), only the end. One already being
 * told is told to the end.
 *
 * How often: nothing before the run has gone on for `RUN_PUSH_START_AFTER_MS`
 * (a short run never flashes on a lock screen), then at most one step every
 * `RUN_PUSH_MIN_INTERVAL_MS`, the newest state winning. The end always goes,
 * at once, and the chat's activity tokens go with it.
 */

export const RUN_PUSH_START_AFTER_MS = 5_000;
export const RUN_PUSH_MIN_INTERVAL_MS = 5_000;
/** A run that never said it ended is forgotten after this long. */
const RUN_PUSH_FORGET_AFTER_MS = 12 * 60 * 60_000;

export type RunPushEvent =
  | { type: "start"; chatId: string; runId: string; startedAtMs?: number }
  | { type: "tool"; chatId: string; runId: string; toolName: string }
  | { type: "text"; chatId: string; runId: string; text: string }
  | { type: "end"; chatId: string; runId: string; outcome: "done" | "stopped" | "failed" };

export type RunPushChatFacts = {
  chatKind: ChatKind;
  agentName: string;
  onChannel: boolean;
  /** The chat's title, which only a preview may carry. */
  title?: string;
};

export type RunPushTimer = unknown;

export type RunPushDeps = {
  listLiveActivities: () => Promise<LiveActivityRegistration[]>;
  removeLiveActivities: (match: (row: LiveActivityRegistration) => boolean) => Promise<number>;
  listRegistrations: () => Promise<PushRegistration[]>;
  pruneToken: (registration: Pick<PushRegistration, "token" | "kind">) => Promise<boolean>; // secret-scan-ok: the caller's value passed on, no literal
  providers: PushProviders;
  outbox: PushOutbox;
  chatFacts: (chatId: string) => RunPushChatFacts;
  /** The devices with a live chat-client connection now. */
  connectedDevices: () => ReadonlySet<string>;
  instanceOrigin: () => string | undefined;
  allowPreviews: () => boolean;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => RunPushTimer;
  clearTimer: (timer: RunPushTimer) => void;
  log: { warn: (message: string, meta?: Record<string, unknown>) => void };
};

export type RunPushService = {
  /** Something happened in a run. Returns at once; never throws. */
  progress: (event: RunPushEvent) => void;
};

type Followed = {
  progress: RunProgress;
  lastSentAtMs?: number;
  timer?: RunPushTimer;
  /** Devices a push-to-start went to in this run. */
  startedOn: Set<string>;
  /** Android tokens told about this run, so each hears the end. */
  androidTold: Set<string>;
  /** What the last step sent showed. */
  lastShown?: string;
  /** The reply so far, read for its newest note only when a step is due, not on every delta. */
  pendingText?: string;
  seenAtMs: number;
};

/** What a step shows, so a step that changes nothing a phone shows is not sent. */
function shownOf(progress: RunProgress): string {
  return JSON.stringify([progress.phase, progress.toolName ?? "", progress.note ?? "", progress.newest ?? ""]);
}

export function createRunPushService(deps: RunPushDeps): RunPushService {
  const followed = new Map<string, Followed>();

  const forgetOld = (nowMs: number) => {
    for (const [chatId, run] of followed) {
      if (nowMs - run.seenAtMs > RUN_PUSH_FORGET_AFTER_MS) {
        if (run.timer !== undefined) {
          deps.clearTimer(run.timer);
        }
        followed.delete(chatId);
      }
    }
  };

  const previewFor = (token: { preview: boolean }) => previewAllowed(token, { allowPreviews: deps.allowPreviews() });

  /** Read the reply that arrived since the last look for a new progress note. */
  const settleText = (run: Followed) => {
    if (run.pendingText === undefined) {
      return;
    }
    const note = newestProgressNote(run.pendingText);
    run.pendingText = undefined;
    if (note && note !== run.progress.note) {
      run.progress = { ...run.progress, note, newest: "note" };
    }
  };

  const isPersonsChat = (facts: RunPushChatFacts) => facts.chatKind === "chat" && !facts.onChannel;

  /** One send; a token the provider calls gone is dropped. True when it went. */
  const sendOne = async (
    target: PushSendTarget,
    message: BuiltPushMessage,
    onGone: () => Promise<unknown>,
  ): Promise<boolean> => {
    const sender = await deps.providers.resolve(message.family);
    if (!sender.ok) {
      return false;
    }
    const outcome = await sender.value.send(target, message);
    if (!outcome.ok) {
      if (outcome.gone) {
        await onGone();
      }
      deps.log.warn("run status push refused by the provider", {
        evt: "push-run-refused",
        device: target.deviceId,
        kind: target.kind,
        transport: outcome.transport,
        status: outcome.status,
        reason: (outcome.reason ?? "").slice(0, 120),
        gone: outcome.gone,
      });
    }
    return outcome.ok;
  };

  const dropActivityToken = async (token: string) => await deps.removeLiveActivities((row) => row.token === token); // secret-scan-ok: the caller's value passed on, no literal

  /** Send the run's state as it stands to everyone who is to hear it. */
  const send = async (chatId: string, run: Followed, ending: boolean) => {
    const progress = { ...run.progress };
    const nowMs = deps.now();
    const facts: PushInstanceFacts = {
      instanceOrigin: deps.instanceOrigin(),
      allowPreviews: deps.allowPreviews(),
      nowMs,
    };
    const activities = await deps.listLiveActivities();
    const own = activities.filter((row) => row.chatId === chatId);
    const connected = ending ? new Set<string>() : deps.connectedDevices();
    const sends: Array<Promise<unknown>> = [];
    for (const row of own) {
      if (connected.has(row.deviceId)) {
        // The app is running and moves its own activity.
        continue;
      }
      const event: LiveActivityEvent = ending ? "end" : "update";
      const message = buildLiveActivityPush({ event, progress, previewAllowed: previewFor(row), facts });
      sends.push(sendOne(row, message, async () => await dropActivityToken(row.token)));
    }
    const chat = deps.chatFacts(chatId);
    const persons = isPersonsChat(chat);
    if (persons && !ending) {
      const withActivity = new Set(own.map((row) => row.deviceId));
      for (const row of activities) {
        if (
          row.chatId !== undefined ||
          withActivity.has(row.deviceId) ||
          connected.has(row.deviceId) ||
          run.startedOn.has(row.deviceId)
        ) {
          continue;
        }
        run.startedOn.add(row.deviceId);
        const message = buildLiveActivityPush({
          event: "start",
          progress: { ...progress, agentName: chat.agentName, ...(chat.title ? { chatTitle: chat.title } : {}) },
          previewAllowed: previewFor(row),
          facts,
          start: { accountId: row.accountId ?? "" },
        });
        sends.push(sendOne(row, message, async () => await dropActivityToken(row.token)));
      }
    }
    if (persons) {
      const phones = (await deps.listRegistrations()).filter(
        (row) => row.kind === "fcm" && (run.androidTold.has(row.token) || (!ending && !connected.has(row.deviceId))),
      );
      for (const phone of phones) {
        const first = !run.androidTold.has(phone.token);
        run.androidTold.add(phone.token);
        const message = buildRunFcmMessage({
          token: phone.token, // secret-scan-ok: the caller's value passed on, no literal
          event: ending ? "end" : first ? "start" : "update",
          progress: { ...progress, ...(chat.title ? { chatTitle: chat.title } : {}) },
          previewAllowed: previewFor(phone),
          facts,
        });
        sends.push(sendOne(phone, message, async () => await deps.pruneToken(phone)));
      }
    }
    await Promise.all(sends);
    if (ending && own.length > 0) {
      // The end went: the activity is over, and so is its token.
      const sent = new Set(own.map((row) => row.token));
      await deps.removeLiveActivities((row) => row.chatId === chatId && sent.has(row.token));
    }
  };

  const submit = (chatId: string, run: Followed, ending: boolean) => {
    settleText(run);
    const shown = shownOf(run.progress);
    // A look that found nothing new counts as a step, so the reply is read at most once a window.
    run.lastSentAtMs = deps.now();
    if (!ending && shown === run.lastShown) {
      return;
    }
    run.lastShown = shown;
    deps.outbox.submit(ending ? "run-end" : "run-step", async () => {
      // A step queued before the run ended is not sent after its end.
      if (!ending && followed.get(chatId) !== run) {
        return;
      }
      await send(chatId, run, ending);
    });
  };

  const schedule = (chatId: string, run: Followed) => {
    if (run.timer !== undefined) {
      return;
    }
    const nowMs = deps.now();
    const due = Math.max(
      run.progress.startedAtMs + RUN_PUSH_START_AFTER_MS,
      (run.lastSentAtMs ?? 0) + RUN_PUSH_MIN_INTERVAL_MS,
    );
    if (due <= nowMs) {
      submit(chatId, run, false);
      return;
    }
    run.timer = deps.setTimer(() => {
      run.timer = undefined;
      if (followed.get(chatId) === run) {
        submit(chatId, run, false);
      }
    }, due - nowMs);
  };

  const begin = (chatId: string, runId: string, startedAtMs: number): Followed => {
    const previous = followed.get(chatId);
    if (previous?.timer !== undefined) {
      deps.clearTimer(previous.timer);
    }
    // A run that starts while the last one in the chat has not ended carries
    // its turn on (a continuation): the same clock, the same phones.
    const run: Followed = {
      progress: {
        chatId,
        runId,
        phase: "working",
        agentName: deps.chatFacts(chatId).agentName,
        startedAtMs: previous?.progress.startedAtMs ?? startedAtMs,
      },
      startedOn: previous?.startedOn ?? new Set(),
      androidTold: previous?.androidTold ?? new Set(),
      ...(previous?.lastSentAtMs !== undefined ? { lastSentAtMs: previous.lastSentAtMs } : {}),
      seenAtMs: deps.now(),
    };
    followed.set(chatId, run);
    return run;
  };

  const handle = (event: RunPushEvent) => {
    const nowMs = deps.now();
    forgetOld(nowMs);
    if (event.type === "start") {
      const current = followed.get(event.chatId);
      if (current?.progress.runId === event.runId) {
        return;
      }
      schedule(event.chatId, begin(event.chatId, event.runId, event.startedAtMs ?? nowMs));
      return;
    }
    const run = followed.get(event.chatId);
    if (event.type === "end") {
      if (run?.timer !== undefined) {
        deps.clearTimer(run.timer);
      }
      const ended: Followed = run ?? begin(event.chatId, event.runId, nowMs);
      followed.delete(event.chatId);
      ended.progress = { ...ended.progress, phase: event.outcome, endedAtMs: nowMs };
      // Always: an activity the app started is waiting for its end even when no step was sent.
      submit(event.chatId, ended, true);
      return;
    }
    if (!run) {
      // A step of a run this module never saw start (the gateway restarted under it).
      schedule(event.chatId, begin(event.chatId, event.runId, nowMs));
      return;
    }
    run.seenAtMs = nowMs;
    if (event.type === "tool") {
      // A note written before this tool started is older than it.
      settleText(run);
      run.progress = { ...run.progress, toolName: event.toolName, newest: "tool" };
    } else {
      run.pendingText = event.text;
      if (run.progress.phase !== "streaming") {
        run.progress = { ...run.progress, phase: "streaming" };
      }
    }
    schedule(event.chatId, run);
  };

  return {
    progress: (event) => {
      try {
        handle(event);
      } catch (err) {
        deps.log.warn("run status push failed", {
          evt: "push-run-failed",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  };
}
