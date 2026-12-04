import type { LiveActivityRegistration } from "../infra/push-live-activities.js";
import type { PushRegistration, RunPushTargets } from "../infra/push-registrations.js";
import type { ChatViewer } from "../notifications/reply-alerts.js";
import type { ChatKind } from "../sessions/session-kind.js";
import {
  buildLiveActivityPush,
  buildRunFcmMessage,
  type LiveActivityEvent,
  newestProgressNote,
  type RunProgress,
  runLabel,
} from "./live-activity.js";
import { type BuiltPushMessage, type PushInstanceFacts, previewAllowed } from "./notification.js";
import type { PushOutbox } from "./outbox.js";
import type { PushProviders, PushSendTarget, PushTransport } from "./providers.js";

/**
 * A run's status on a phone whose app is not running: the iPhone's Live
 * Activity and the Android app's ongoing notification, moved by push while the
 * agent works.
 *
 * The agent-event handler tells this module four things about a run in a
 * chat: it started, it started a tool, its reply text grew, it ended. Nothing
 * is sent on that path; a send is queued on the run status's own outbox, never
 * on the notifications' one, so run telemetry cannot crowd out or drop a
 * question, an approval or a reply.
 *
 * NO PHONE, NO WORK. Every event first asks the registration file's cached
 * summary (`peekRunPushTargets`, no disk read): with no Android phone, no
 * push-to-start token and no activity token for this chat, the event is
 * dropped before anything is tracked, timed or read.
 *
 * Who is told:
 *
 * - every Live Activity token registered for the chat (the app started that
 *   activity and handed its token over): update, then end;
 * - for a person's own chat that this instance started (not a helper, a
 *   scheduled run, a flow, a channel's chat, a room another instance started,
 *   or a coding harness's chat), while no voice call is live on it: every
 *   iPhone with a push-to-start token, no live connection and no activity for
 *   the chat yet, and whose person is not reading the chat elsewhere: a start,
 *   once per run. The activity it starts hands the app its own token, which
 *   joins the first list;
 * - for the same chats, every Android phone with no live connection whose
 *   person is not reading the chat: an FCM data message per step, and one for
 *   the end.
 *
 * A phone with a live connection follows the run itself (`observeRuns` in the
 * engine): it is not started for, and its own activity is not sent the steps
 * (the app moves it, in the engine's words), only the end. One already being
 * told is told to the end.
 *
 * How often, so a busy instance stays inside the relay's per-instance limit
 * (120 sends a minute hosted, 20 self-hosted) and leaves it to the
 * notifications:
 *
 * - nothing before the run has gone on for `RUN_PUSH_START_AFTER_MS` (a short
 *   run never flashes on a lock screen);
 * - then at most one step every `RUN_PUSH_MIN_INTERVAL_MS` per chat, and at
 *   most one step queued per chat: a queued step sends the newest state when
 *   its turn comes;
 * - at most `RUN_PUSH_MAX_STEPS_PER_RUN` steps per run; a longer run's status
 *   goes stale on the phone until its end;
 * - at most `RUN_PUSH_SENDS_PER_MINUTE` sends a minute for the whole instance
 *   per transport (steps and starts; a step over it is skipped, the next one
 *   carries the newest state), and none for a minute after the relay says 429.
 *
 * The end always goes, at once, outside every limit, and the chat's activity
 * tokens it reached go with it.
 *
 * THE PLATFORM'S RELAY MAY NOT TAKE A LIVE ACTIVITY'S PUSH (its topic, or an
 * ActivityKit token longer than its 512 hex characters). Once it refuses one,
 * the activities are skipped on the relay until the gateway restarts, said
 * once in the log; Android's FCM messages and the notifications go on.
 */

export const RUN_PUSH_START_AFTER_MS = 5_000;
export const RUN_PUSH_MIN_INTERVAL_MS = 10_000;
/** Steps (not the end) one run sends at most. Ten minutes at the interval. */
export const RUN_PUSH_MAX_STEPS_PER_RUN = 60;
/** Step and start sends a minute the whole instance makes at most, per transport. */
export const RUN_PUSH_SENDS_PER_MINUTE: Record<PushTransport, number> = { relay: 12, direct: 60 };
/** How long steps wait after the relay answered 429. */
export const RUN_PUSH_RATE_LIMITED_PAUSE_MS = 60_000;
/** The platform relay's limit on a Live Activity APNs token: 512 hex characters. */
export const RELAY_MAX_APNS_TOKEN_CHARS = 512;
/** A queued step that has not run after this long was dropped by a full outbox: another may be queued. */
const RUN_PUSH_QUEUED_LOST_AFTER_MS = 60_000;
/** A run that never said it ended is forgotten after this long. */
const RUN_PUSH_FORGET_AFTER_MS = 12 * 60 * 60_000;
/** Runs remembered as not worth following, so their every delta is not asked about again. */
const RUN_PUSH_SKIPPED_MAX = 512;
const MINUTE_MS = 60_000;

export type RunPushEvent =
  | { type: "start"; chatId: string; runId: string; startedAtMs?: number }
  | { type: "tool"; chatId: string; runId: string; toolName: string }
  | { type: "text"; chatId: string; runId: string; text: string }
  | { type: "end"; chatId: string; runId: string; outcome: "done" | "stopped" | "failed" };

export type RunPushChatFacts = {
  chatKind: ChatKind;
  agentName: string;
  onChannel: boolean;
  /** Another instance started the chat (a shared or team room). */
  startedElsewhere: boolean;
  voiceCallLive: boolean;
  /** A coding harness's chat (an ACP session): it runs in the background, and starts nothing on a phone. */
  harness: boolean;
  /** A helper's or teammate's chat, under the chat that started it. */
  workerSession?: boolean;
  /** A pretend project's chat, which stays inside its fence (D-1127). */
  pretend?: boolean;
  /** The chat's title, which only a preview may carry. */
  title?: string;
};

export type RunPushTimer = unknown;

export type RunPushDeps = {
  /** Who a run could reach, from the registration file's cached summary; undefined before it was first read. */
  targets: () => RunPushTargets | undefined;
  listLiveActivities: () => Promise<LiveActivityRegistration[]>;
  removeLiveActivities: (match: (row: LiveActivityRegistration) => boolean) => Promise<number>;
  listRegistrations: () => Promise<PushRegistration[]>;
  pruneToken: (registration: Pick<PushRegistration, "token" | "kind">) => Promise<boolean>; // secret-scan-ok: the caller's value passed on, no literal
  providers: PushProviders;
  /** The run status's own outbox, never the notifications'. */
  outbox: PushOutbox;
  chatFacts: (chatId: string) => RunPushChatFacts;
  /** The chat clients that have the chat open now. */
  chatViewers: (chatId: string) => ChatViewer[];
  /** The devices with a live chat-client connection now. */
  connectedDevices: () => ReadonlySet<string>;
  instanceOrigin: () => string | undefined;
  allowPreviews: () => boolean;
  /**
   * Whether the person's notification mode sends a normal alert (a finished reply's) to the phone now: a run's
   * status starts on a phone only then, so Sleep, or a mode that keeps the phone quiet, starts nothing.
   */
  phoneTakesAlerts: () => boolean;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => RunPushTimer;
  clearTimer: (timer: RunPushTimer) => void;
  log: { warn: (message: string, meta?: Record<string, unknown>) => void };
};

export type RunPushService = {
  /** Something happened in a run. Returns at once; never throws. */
  progress: (event: RunPushEvent) => void;
};

type SendResult = "sent" | "held" | "failed";

type Followed = {
  progress: RunProgress;
  facts: RunPushChatFacts;
  lastSentAtMs?: number;
  timer?: RunPushTimer;
  /** When a step was put on the outbox and has not run: another is not queued, the waiting one sends the newest state. */
  queuedAtMs?: number;
  /** Steps sent in this run (a continuation's included). */
  steps: number;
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

/** Is this phone's person looking at the chat on some connection? */
function isBeingReadBy(
  registration: Pick<PushRegistration, "deviceId" | "userId">,
  viewers: readonly ChatViewer[],
): boolean {
  return viewers.some(
    (viewer) =>
      viewer.deviceId === registration.deviceId ||
      viewer.userId === null ||
      registration.userId === null ||
      viewer.userId === registration.userId,
  );
}

/** Whether the instance may start a run's status on a phone for this chat: a person's own, here, in the background. */
export function mayAutoStart(facts: RunPushChatFacts): boolean {
  return (
    facts.chatKind === "chat" &&
    !facts.onChannel &&
    !facts.startedElsewhere &&
    !facts.harness &&
    !facts.workerSession &&
    !facts.pretend
  );
}

/** Whether a reason from the platform's relay says it does not take a Live Activity's push. */
function isRelayLiveActivityRefusal(outcome: { status: number; reason?: string }): boolean {
  return (
    (outcome.status === 403 && outcome.reason === "topic-not-allowed") ||
    (outcome.status === 403 && outcome.reason === "liveactivity-not-allowed") ||
    (outcome.status === 400 && outcome.reason === "bad-request")
  );
}

export function createRunPushService(deps: RunPushDeps): RunPushService {
  const followed = new Map<string, Followed>();
  /** chatId -> runId of a run found not worth following. */
  const skipped = new Map<string, string>();
  /** When each step or start was sent, per transport, for the minute's budget. */
  const recent: Record<PushTransport, number[]> = { relay: [], direct: [] };
  let pausedUntilMs = 0;
  /** Why the relay refused a Live Activity's push, once it has: then they are not sent through it. */
  let relayRefusesActivities: string | undefined;
  let relayLongTokenSaid = false;
  /** `${deviceId}:${family}` keys already warned about while their family is off. */
  const unconfiguredLogged = new Set<string>();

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

  /** What a step shows: the labels a phone can be shown, so a note nobody may see sends nothing. */
  const shownOf = (progress: RunProgress): string =>
    JSON.stringify([progress.phase, runLabel(progress, false), deps.allowPreviews() ? runLabel(progress, true) : ""]);

  const sendsInLastMinute = (transport: PushTransport, nowMs: number): number => {
    const list = recent[transport];
    while (list.length > 0 && (list[0] ?? 0) <= nowMs - MINUTE_MS) {
      list.shift();
    }
    return list.length;
  };

  /**
   * One send; a token the provider calls gone is dropped. `sent` when it went,
   * `held` when the minute's budget or a 429 pause kept a step back (a later
   * step may go), `failed` otherwise. `step` sends count against the budget.
   */
  const sendOne = async (
    target: PushSendTarget,
    message: BuiltPushMessage,
    onGone: () => Promise<unknown>,
    step: boolean,
  ): Promise<SendResult> => {
    const familyKey = `${target.deviceId}:${message.family}`;
    const sender = await deps.providers.resolve(message.family);
    if (!sender.ok) {
      if (!unconfiguredLogged.has(familyKey)) {
        if (unconfiguredLogged.size >= RUN_PUSH_SKIPPED_MAX) {
          const oldest = unconfiguredLogged.values().next().value;
          if (oldest !== undefined) {
            unconfiguredLogged.delete(oldest);
          }
        }
        unconfiguredLogged.add(familyKey);
        deps.log.warn("run status push skipped: push family is not configured", {
          evt: "push-run-family-off",
          device: target.deviceId,
          family: message.family,
          kind: target.kind,
          reason: sender.error.slice(0, 200),
        });
      }
      return "failed";
    }
    unconfiguredLogged.delete(familyKey);
    const transport = sender.value.transport;
    const activity = message.family === "apns" && message.pushType === "liveactivity";
    if (activity && transport === "relay") {
      if (relayRefusesActivities !== undefined) {
        return "failed";
      }
      if (target.token.length > RELAY_MAX_APNS_TOKEN_CHARS) {
        if (!relayLongTokenSaid) {
          relayLongTokenSaid = true;
          deps.log.warn("a Live Activity token is longer than the push relay takes; its status is not sent", {
            evt: "push-run-relay-token-too-long",
            device: target.deviceId,
            chars: target.token.length,
          });
        }
        return "failed";
      }
    }
    const nowMs = deps.now();
    if (step) {
      if (nowMs < pausedUntilMs || sendsInLastMinute(transport, nowMs) >= RUN_PUSH_SENDS_PER_MINUTE[transport]) {
        return "held";
      }
      recent[transport].push(nowMs);
    }
    const outcome = await sender.value.send(target, message);
    if (outcome.ok) {
      return "sent";
    }
    if (outcome.status === 429 && outcome.transport === "relay") {
      pausedUntilMs = deps.now() + RUN_PUSH_RATE_LIMITED_PAUSE_MS;
    }
    if (activity && outcome.transport === "relay" && !outcome.gone && isRelayLiveActivityRefusal(outcome)) {
      if (relayRefusesActivities === undefined) {
        relayRefusesActivities = outcome.reason ?? String(outcome.status);
        deps.log.warn("the push relay does not take Live Activity pushes; they are skipped until restart", {
          evt: "push-run-relay-no-liveactivity",
          status: outcome.status,
          reason: relayRefusesActivities,
        });
      }
      return "failed";
    }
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
    return "failed";
  };

  const dropActivityToken = async (token: string) => await deps.removeLiveActivities((row) => row.token === token); // secret-scan-ok: the caller's value passed on, no literal

  /** Send the run's state as it stands to everyone who is to hear it. */
  const send = async (chatId: string, run: Followed, ending: boolean) => {
    const nowMs = deps.now();
    const facts: PushInstanceFacts = {
      instanceOrigin: deps.instanceOrigin(),
      allowPreviews: deps.allowPreviews(),
      nowMs,
    };
    // Read once a send, not once a delta: whether a call went live, and the title.
    run.facts = deps.chatFacts(chatId);
    const chat = run.facts;
    const progress: RunProgress = {
      ...run.progress,
      agentName: chat.agentName,
      ...(chat.title ? { chatTitle: chat.title } : {}),
    };
    const activities = await deps.listLiveActivities();
    const own = activities.filter((row) => row.chatId === chatId);
    const connected = ending ? new Set<string>() : deps.connectedDevices();
    const sends: Array<Promise<unknown>> = [];
    const endedTokens: string[] = [];
    for (const row of own) {
      if (connected.has(row.deviceId)) {
        // The app is running and moves its own activity.
        continue;
      }
      const event: LiveActivityEvent = ending ? "end" : "update";
      const message = buildLiveActivityPush({
        event,
        progress,
        previewAllowed: previewFor(row),
        facts,
        refKey: row.refKey,
      });
      sends.push(
        sendOne(row, message, async () => await dropActivityToken(row.token), !ending).then((result) => {
          if (result === "sent" && ending) {
            endedTokens.push(row.token);
          }
        }),
      );
    }
    const autoStart = mayAutoStart(chat) && !chat.voiceCallLive && !ending && deps.phoneTakesAlerts();
    const viewers = autoStart && !ending ? deps.chatViewers(chatId) : [];
    if (autoStart && !ending) {
      const withActivity = new Set(own.map((row) => row.deviceId));
      for (const row of activities) {
        if (
          row.chatId !== undefined ||
          withActivity.has(row.deviceId) ||
          connected.has(row.deviceId) ||
          run.startedOn.has(row.deviceId) ||
          isBeingReadBy(row, viewers)
        ) {
          continue;
        }
        run.startedOn.add(row.deviceId);
        const message = buildLiveActivityPush({
          event: "start",
          progress,
          previewAllowed: previewFor(row),
          facts,
          refKey: row.refKey,
          start: { accountId: row.accountId ?? "" },
        });
        sends.push(
          sendOne(row, message, async () => await dropActivityToken(row.token), true).then((result) => {
            if (result === "held") {
              // Over the minute's budget: a later step may start it.
              run.startedOn.delete(row.deviceId);
            }
          }),
        );
      }
    }
    // An Android phone already told hears the run to its end; a new one only where a start may be.
    if (autoStart || run.androidTold.size > 0) {
      const phones = (await deps.listRegistrations()).filter(
        (row) =>
          row.kind === "fcm" &&
          (run.androidTold.has(row.token) ||
            (autoStart && !ending && !connected.has(row.deviceId) && !isBeingReadBy(row, viewers))),
      );
      for (const phone of phones) {
        const first = !run.androidTold.has(phone.token);
        run.androidTold.add(phone.token);
        const message = buildRunFcmMessage({
          token: phone.token, // secret-scan-ok: the caller's value passed on, no literal
          refKey: phone.refKey,
          event: ending ? "end" : first ? "start" : "update",
          progress,
          previewAllowed: previewFor(phone),
          facts,
        });
        sends.push(
          sendOne(phone, message, async () => await deps.pruneToken(phone), !ending).then((result) => {
            if (result === "held" && first) {
              // Its start was held back: the next step is its start.
              run.androidTold.delete(phone.token);
            }
          }),
        );
      }
    }
    await Promise.all(sends);
    if (endedTokens.length > 0) {
      // The end reached them: the activity is over, and so is its token. One the end did not reach waits for its age.
      const sent = new Set(endedTokens);
      await deps.removeLiveActivities((row) => row.chatId === chatId && sent.has(row.token));
    }
  };

  const submit = (chatId: string, run: Followed, ending: boolean) => {
    // A look that found nothing new counts as a step, so the reply is read at most once a window.
    run.lastSentAtMs = deps.now();
    if (!ending) {
      const waiting = run.queuedAtMs !== undefined && deps.now() - run.queuedAtMs < RUN_PUSH_QUEUED_LOST_AFTER_MS;
      if (waiting || run.steps >= RUN_PUSH_MAX_STEPS_PER_RUN) {
        return;
      }
      run.queuedAtMs = deps.now();
    }
    deps.outbox.submit(ending ? "run-end" : "run-step", async () => {
      if (!ending) {
        run.queuedAtMs = undefined;
        // A step queued before the run ended is not sent after its end.
        if (followed.get(chatId) !== run) {
          return;
        }
      }
      settleText(run);
      const shown = shownOf(run.progress);
      if (!ending && shown === run.lastShown) {
        return;
      }
      run.lastShown = shown;
      if (!ending) {
        run.steps += 1;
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

  const begin = (chatId: string, runId: string, startedAtMs: number, facts: RunPushChatFacts): Followed => {
    const previous = followed.get(chatId);
    if (previous?.timer !== undefined) {
      deps.clearTimer(previous.timer);
    }
    // A run that starts while the last one in the chat has not ended carries
    // its turn on (a continuation): the same clock, the same phones, the same budget.
    const run: Followed = {
      progress: {
        chatId,
        runId,
        phase: "working",
        agentName: facts.agentName,
        startedAtMs: previous?.progress.startedAtMs ?? startedAtMs,
      },
      facts,
      steps: previous?.steps ?? 0,
      startedOn: previous?.startedOn ?? new Set(),
      androidTold: previous?.androidTold ?? new Set(),
      ...(previous?.lastSentAtMs !== undefined ? { lastSentAtMs: previous.lastSentAtMs } : {}),
      seenAtMs: deps.now(),
    };
    followed.set(chatId, run);
    return run;
  };

  const skip = (chatId: string, runId: string) => {
    skipped.delete(chatId);
    skipped.set(chatId, runId);
    if (skipped.size > RUN_PUSH_SKIPPED_MAX) {
      const oldest = skipped.keys().next().value;
      if (oldest !== undefined) {
        skipped.delete(oldest);
      }
    }
  };

  /**
   * The run to follow for this event, begun now if it is worth following, or
   * undefined: no phone could hear of it.
   */
  const runFor = (event: RunPushEvent, nowMs: number): Followed | undefined => {
    const current = followed.get(event.chatId);
    if (current && (event.type !== "start" || current.progress.runId === event.runId)) {
      return current;
    }
    const targets = deps.targets();
    // Before the file was first read nothing is known: follow, and let the send read it.
    const hasActivity = targets === undefined || targets.chats.has(event.chatId);
    const mayStart = targets === undefined || targets.fcm > 0 || targets.pushToStart > 0;
    if (!hasActivity && !current) {
      if (!mayStart || skipped.get(event.chatId) === event.runId) {
        return undefined;
      }
    }
    const facts = deps.chatFacts(event.chatId);
    if (!hasActivity && !current && !mayAutoStart(facts)) {
      skip(event.chatId, event.runId);
      return undefined;
    }
    skipped.delete(event.chatId);
    const startedAtMs = event.type === "start" ? (event.startedAtMs ?? nowMs) : nowMs;
    return begin(event.chatId, event.runId, startedAtMs, facts);
  };

  const handle = (event: RunPushEvent) => {
    if (event.type === "start" && followed.get(event.chatId)?.progress.runId === event.runId) {
      return;
    }
    const nowMs = deps.now();
    if (followed.size > 0) {
      forgetOld(nowMs);
    }
    const targets = deps.targets();
    // No phone at all, and no run followed: nothing to track, time or read.
    if (
      targets !== undefined &&
      followed.size === 0 &&
      targets.fcm === 0 &&
      targets.pushToStart === 0 &&
      targets.chats.size === 0
    ) {
      if (skipped.size > 0) {
        skipped.clear();
      }
      return;
    }
    if (event.type === "end" && !followed.has(event.chatId)) {
      skipped.delete(event.chatId);
      // Only an activity the app made waits for the end of a run never followed.
      if (targets !== undefined && !targets.chats.has(event.chatId)) {
        return;
      }
    }
    const run = runFor(event, nowMs);
    if (!run) {
      return;
    }
    run.seenAtMs = nowMs;
    if (event.type === "end") {
      if (run.timer !== undefined) {
        deps.clearTimer(run.timer);
        run.timer = undefined;
      }
      followed.delete(event.chatId);
      run.progress = { ...run.progress, phase: event.outcome, endedAtMs: nowMs };
      // Always: an activity the app started is waiting for its end even when no step was sent.
      submit(event.chatId, run, true);
      return;
    }
    if (event.type === "tool") {
      // A note written before this tool started is older than it.
      settleText(run);
      run.progress = { ...run.progress, toolName: event.toolName, newest: "tool" };
    } else if (event.type === "text") {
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
