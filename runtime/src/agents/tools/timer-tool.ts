import { Type } from "@sinclair/typebox";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { parentLineageOf } from "../../cron/scheduled-lineage.js";
import { CRON_SESSION_INPUT_SET_BY, type CronSessionInputSetBy, resolveTimerSetBy } from "../../cron/types.js";
import { originToRecord } from "../../sessions/message-origin.js";
import { truncateUtf16Safe } from "../../utils.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import { optionalStringEnum } from "../schema/typebox.js";
import { readRunTurnOrigin } from "../turn-origin.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readNumberParam, readStringParam, ToolInputError } from "./common.js";
import { callGatewayTool } from "./gateway.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import { resolveInternalSessionKey, resolveMainAliasTargetKey, resolveMainSessionAlias } from "./sessions-helpers.js";
import { describeWaitingCallback, listWaitingCallbacks } from "./timer-waiting-callbacks.js";
import { PlatformRefusalError } from "./tool-refusal.js";

const MIN_DELAY_SECONDS = 2;
const MAX_REPEAT_COUNT = 10;
const MAX_SYSTEM_MESSAGE_CHARS = 8_000;
const MAX_UI_MESSAGE_CHARS = 1_000;

const TIMER_ACTIONS = ["set", "cancel", "list"] as const;

// The runtime caps cron.list pages at 200 jobs; the page cap bounds the scan
// on stores with an unexpectedly large job list.
const TIMER_LIST_PAGE_LIMIT = 200;
const TIMER_LIST_MAX_PAGES = 25;

const TimerToolSchema = Type.Object(
  {
    action: optionalStringEnum(TIMER_ACTIONS, {
      description:
        '"set" schedules a callback (default). "cancel" removes a pending timer by timer_id before its remaining callbacks fire. "list" returns this chat\'s pending timers, with any that has fired and waits for this chat\'s current turn to end.',
    }),
    system_message: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: MAX_SYSTEM_MESSAGE_CHARS,
        description:
          'System message injected into this chat for the agent when the timer fires. Required for action:"set".',
      }),
    ),
    ui_message: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: MAX_UI_MESSAGE_CHARS,
        description:
          'Short status label shown in this chat when the timer fires (a thin system notice strip when set_by:"person", or inside the collapsed turn detail when set_by:"agent"). It is NOT a chat reply and nobody reads it as one: anything the user is waiting to see must be said in the callback turn. Required for action:"set".',
      }),
    ),
    delay_seconds: Type.Optional(
      Type.Number({
        minimum: MIN_DELAY_SECONDS,
        description: 'Seconds until the first callback and between any repeated callbacks. Required for action:"set".',
      }),
    ),
    repeat_count: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_REPEAT_COUNT,
        description:
          'Total callbacks including the first. Defaults to 1; maximum 10. For polling that should stop when a condition becomes terminal, keep this at 1 and schedule another one-shot callback only after confirming the condition is still pending, or cancel a repeating timer with action:"cancel" once it is done.',
      }),
    ),
    set_by: optionalStringEnum(CRON_SESSION_INPUT_SET_BY, {
      description:
        'Who asked for this timer: "agent" (default) for your own check-back or polling timer; "person" only when the person asked for this reminder in their message. Used with action:"set".',
    }),
    timer_id: Type.Optional(
      Type.String({
        description: 'Timer id, as returned by action:"set" (timerId) or action:"list". Required for action:"cancel".',
      }),
    ),
  },
  { additionalProperties: false },
);

export type TimerToolOptions = {
  agentSessionKey?: string;
  config?: PlayerOneConfig;
  /** The channel the current turn arrived on (a person on Telegram, say); the callback replies there too. */
  agentChannel?: string;
  agentAccountId?: string;
  agentTo?: string;
  agentThreadId?: string | number;
  /** The turn setting the timer: its callback carries this turn's origin (`agents/turn-origin.ts`). */
  operatorDeviceTurn?: OperatorDeviceTurn;
};

type TimerToolDeps = {
  callGatewayTool?: typeof callGatewayTool;
  nowMs?: () => number;
};

type TimerCronJob = {
  id?: string;
  name?: string;
  sessionKey?: string;
  schedule?: { kind?: string; everyMs?: number };
  payload?: { kind?: string; maxRuns?: number; setBy?: CronSessionInputSetBy };
  state?: {
    nextRunAtMs?: number;
    completedRuns?: number;
    governorDeferredAtMs?: number;
    governorDeferredReason?: string;
  };
};

function timerName(uiMessage: string): string {
  const firstLine =
    uiMessage
      .split("\n")
      .find((line) => line.trim())
      ?.trim() ?? "callback";
  return `Timer: ${truncateUtf16Safe(firstLine, 52)}`;
}

/**
 * Collect this chat's timers: sessionInput cron jobs bound to the caller's
 * resolved session key. The timer tool is available to every ordinary role,
 * so cancel/list must never see another session's jobs. A sandboxed agent
 * does not have it (operator ruling, 2026-10-20), and the tool refuses one.
 */
async function listChatTimers(params: {
  callGateway: typeof callGatewayTool;
  sessionKey: string;
}): Promise<TimerCronJob[]> {
  const timers: TimerCronJob[] = [];
  let offset = 0;
  for (let page = 0; page < TIMER_LIST_MAX_PAGES; page += 1) {
    const res = await params.callGateway<{
      jobs?: TimerCronJob[];
      nextOffset?: number | null;
    }>("cron.list", { timeoutMs: 30_000 }, { includeDisabled: true, limit: TIMER_LIST_PAGE_LIMIT, offset });
    const jobs = Array.isArray(res?.jobs) ? res.jobs : [];
    for (const job of jobs) {
      if (job?.payload?.kind === "sessionInput" && job.sessionKey === params.sessionKey) {
        timers.push(job);
      }
    }
    if (typeof res?.nextOffset !== "number") {
      break;
    }
    offset = res.nextOffset;
  }
  return timers;
}

function describeTimer(job: TimerCronJob) {
  const everyMs = job.schedule?.kind === "every" ? job.schedule.everyMs : undefined;
  const deferred = typeof job.state?.governorDeferredAtMs === "number";
  return {
    timerId: job.id,
    name: job.name,
    // Deferred: the load governor moved its callback to nextCallbackAt (`cron/service/timer.ts`, #138).
    status: deferred ? ("deferred-by-load-governor" as const) : ("pending" as const),
    ...(deferred && job.state?.governorDeferredReason ? { deferredReason: job.state.governorDeferredReason } : {}),
    nextCallbackAt:
      typeof job.state?.nextRunAtMs === "number" ? new Date(job.state.nextRunAtMs).toISOString() : undefined,
    completedCallbacks: job.state?.completedRuns ?? 0,
    repeatCount: job.payload?.maxRuns,
    setBy: resolveTimerSetBy(job.payload?.setBy),
    ...(typeof everyMs === "number" ? { intervalSeconds: everyMs / 1_000 } : {}),
  };
}

function jailedTimerRefusal(): PlatformRefusalError {
  return new PlatformRefusalError(
    "timer is not available to a sandboxed agent. Answer in this turn, or record a follow-up for the owner with suggestion_record.",
  );
}

export function createTimerTool(options?: TimerToolOptions, deps?: TimerToolDeps): AnyAgentTool {
  const callGateway = deps?.callGatewayTool ?? callGatewayTool;
  const nowMs = deps?.nowMs ?? (() => Date.now());
  return {
    label: "Timer",
    name: "timer",
    description:
      'Schedule a quick reminder or callback into this current chat only, and manage those timers. Use it to revisit a background command, process or external condition that will not emit its own completion event. To say a sequence with pauses (count, countdown, staged report), set ONE timer with repeat_count and reply with the next item in each callback turn; do not put the items in ui_message and answer NO_REPLY, the strip is not the reply. Never poll jobs, tasks, workers, delegated agents or Flowdown builds: their lifecycle events or team chat messages wake the session. Actions: "set" (default) schedules a callback; "list" returns this chat\'s pending timers; "cancel" removes one by timer_id before its remaining callbacks fire (one-shot or repeating). Cron-backed callbacks survive gateway restarts and auto-delete after their final run. For stop-on-condition polling, use a one-shot callback and schedule the next only if the condition is still pending, or cancel a repeating timer once its condition is met instead of letting it run out its count. delay_seconds has a minimum of 2; repeat_count defaults to 1 and is capped at 10. set_by defaults to "agent" for your own check-backs and polling; pass set_by:"person" only when the person asked for this reminder. Use Scheduled Tasks for absolute dates, cron expressions or another session. A callback set from a channel (Telegram, say) answers on that channel as well as here. A command a callback starts that outlives its turn comes back as an "Exec completed" event: that is the callback\'s own work, not an auto-message, and the report is delivered then, never answered with NO_REPLY.',
    parameters: TimerToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action") ?? "set";
      if (!(TIMER_ACTIONS as readonly string[]).includes(action)) {
        throw new ToolInputError(`Unknown action: ${action}`);
      }

      const rawSessionKey = options?.agentSessionKey?.trim();
      if (!rawSessionKey) {
        throw new ToolInputError("timer requires an originating chat");
      }

      const cfg = options?.config ?? loadConfig();
      const { mainKey, alias } = resolveMainSessionAlias(cfg);
      const mainTargetKey = resolveMainAliasTargetKey({
        cfg,
        requesterInternalKey: rawSessionKey,
      });
      const sessionKey = resolveInternalSessionKey({
        key: rawSessionKey,
        alias,
        mainKey,
        requesterInternalKey: rawSessionKey,
        mainTargetKey,
      });

      // A sandboxed agent does not have this tool (operator ruling,
      // 2026-10-20): every action is refused for its chats, set, list and
      // cancel alike. The floor, the ceiling and every turn's allow list leave
      // it out; this is the refusal for a path that did not.
      if (isAgentJailed(resolveSessionAgentId({ sessionKey, config: cfg }), { sessionKey })) {
        throw jailedTimerRefusal();
      }

      if (action === "list") {
        const timers = await listChatTimers({ callGateway, sessionKey });
        const waiting = await listWaitingCallbacks({ callGateway, sessionKey });
        const now = nowMs();
        const listed: Array<Record<string, unknown>> = timers.map((job) => {
          const callback = waiting?.find((entry) => entry.timerId === job.id);
          return {
            ...describeTimer(job),
            ...(callback ? { waitingCallback: describeWaitingCallback(callback, now) } : {}),
          };
        });
        for (const callback of waiting ?? []) {
          if (timers.some((job) => job.id === callback.timerId)) {
            continue;
          }
          listed.push({
            timerId: callback.timerId,
            name: timerName(callback.uiMessage ?? ""),
            ...describeWaitingCallback(callback, now),
            completedCallbacks: Math.max(0, (callback.occurrence ?? 1) - 1),
            repeatCount: callback.repeatCount,
          });
        }
        return jsonResult({
          status: "ok",
          count: listed.length,
          timers: listed,
          ...(waiting === undefined ? { waitingCallbacksUnknown: true } : {}),
        });
      }

      if (action === "cancel") {
        const timerId = readStringParam(params, "timer_id", { required: true });
        const timers = await listChatTimers({ callGateway, sessionKey });
        const match = timers.find((job) => job.id === timerId);
        if (!match) {
          const waiting = await listWaitingCallbacks({ callGateway, sessionKey });
          if (waiting?.some((callback) => callback.timerId === timerId)) {
            throw new ToolInputError(
              `timer ${timerId} has already fired: its callback is queued for this chat and arrives when the chat's current turn ends. It cannot be canceled now.`,
            );
          }
          throw new ToolInputError(
            `timer ${timerId} was not found among this chat's pending timers; it may have already completed. Use action:"list" to see pending timers.`,
          );
        }
        await callGateway("cron.remove", { timeoutMs: 30_000 }, { id: timerId });
        // `isError: false` rides the payload the model reads: the shakedown's
        // Spine lane pins `status: "canceled"` with it, and every reader that
        // classifies results by that field then sees a cancel as the success
        // it is rather than guessing from the status word.
        return jsonResult({ status: "canceled", isError: false, timerId, name: match.name });
      }

      const systemMessage = readStringParam(params, "system_message", { required: true });
      const uiMessage = readStringParam(params, "ui_message", { required: true });
      if (systemMessage.length > MAX_SYSTEM_MESSAGE_CHARS) {
        throw new ToolInputError(`system_message must be at most ${MAX_SYSTEM_MESSAGE_CHARS} characters`);
      }
      if (uiMessage.length > MAX_UI_MESSAGE_CHARS) {
        throw new ToolInputError(`ui_message must be at most ${MAX_UI_MESSAGE_CHARS} characters`);
      }

      const delaySeconds = readNumberParam(params, "delay_seconds", {
        required: true,
        strict: true,
      });
      if (delaySeconds === undefined || delaySeconds < MIN_DELAY_SECONDS) {
        throw new ToolInputError(`delay_seconds must be at least ${MIN_DELAY_SECONDS}`);
      }

      const repeatCountValue = readNumberParam(params, "repeat_count", { strict: true }) ?? 1;
      if (!Number.isInteger(repeatCountValue) || repeatCountValue < 1 || repeatCountValue > MAX_REPEAT_COUNT) {
        throw new ToolInputError(`repeat_count must be an integer from 1 to ${MAX_REPEAT_COUNT}`);
      }
      const setByRaw = readStringParam(params, "set_by") ?? "agent";
      const normalizedSetBy = setByRaw.toLowerCase();
      if (!(CRON_SESSION_INPUT_SET_BY as readonly string[]).includes(normalizedSetBy)) {
        throw new ToolInputError(`Unknown set_by: ${setByRaw}. Expected "agent" or "person".`);
      }
      const setBy = normalizedSetBy as CronSessionInputSetBy;
      const currentTime = nowMs();
      const delayMs = Math.round(delaySeconds * 1_000);
      if (!Number.isSafeInteger(delayMs) || delayMs < 2_000) {
        throw new ToolInputError("delay_seconds is outside the supported date range");
      }
      const firstRunAtMs = currentTime + delayMs;
      const firstRunAt = new Date(firstRunAtMs);
      if (!Number.isFinite(firstRunAt.getTime())) {
        throw new ToolInputError("timer date is outside the supported date range");
      }

      const agentId = resolveSessionAgentId({ sessionKey, config: cfg });
      const schedule =
        repeatCountValue === 1
          ? { kind: "at" as const, at: firstRunAt.toISOString() }
          : {
              kind: "every" as const,
              everyMs: delayMs,
              anchorMs: currentTime,
            };

      // The route this turn arrived on. Recorded so the callback's reply
      // reaches the person where they asked, not only the web chat (#725); a
      // turn with no external channel records nothing.
      const routeChannel = options?.agentChannel?.trim();
      const routeTo = options?.agentTo?.trim();
      const route =
        routeChannel && routeTo
          ? {
              channel: routeChannel,
              to: routeTo,
              ...(options?.agentAccountId?.trim() ? { accountId: options.agentAccountId.trim() } : {}),
              ...(options?.agentThreadId !== undefined && options.agentThreadId !== ""
                ? { threadId: options.agentThreadId }
                : {}),
            }
          : undefined;
      const settingTurn =
        options?.operatorDeviceTurn?.origin ?? readRunTurnOrigin(options?.operatorDeviceTurn?.runId ?? undefined);
      // As a job records it (`originToRecord`): a turn the inside rule refuses for its marks records no inside origin.
      const settingOrigin = originToRecord(settingTurn);
      const created = await callGateway<{
        id?: string;
        state?: { nextRunAtMs?: number };
      }>(
        "cron.add",
        { timeoutMs: 30_000 },
        {
          name: timerName(uiMessage),
          agentId,
          sessionKey,
          // The chat setting it made it: the runtime's stamp (`agents/harness-permissions/job-maker.ts`).
          makerSessionKey: sessionKey,
          // And the jobs the turn setting it descends from, with their maker stamps: a timer a scheduled turn sets is
          // that turn's work too, and each callback carries them (`cron/scheduled-lineage.ts`).
          ...parentLineageOf(settingTurn),
          enabled: true,
          deleteAfterRun: repeatCountValue === 1 ? true : undefined,
          schedule,
          sessionTarget: `session:${sessionKey}`,
          wakeMode: "now",
          payload: {
            kind: "sessionInput",
            systemMessage,
            uiMessage,
            maxRuns: repeatCountValue,
            setBy,
            ...(route ? { route } : {}),
            // Each callback's turn carries the origin of the turn setting it;
            // one with none is outside.
            ...(settingOrigin ? { origin: settingOrigin } : {}),
            ...(settingTurn?.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
          },
          delivery: { mode: "none" },
          failureAlert: false,
        },
      );

      return jsonResult({
        status: "scheduled",
        timerId: created.id,
        setBy,
        recipient: route ? `this chat and ${route.channel}` : "this chat",
        firstCallbackAt: new Date(created.state?.nextRunAtMs ?? firstRunAtMs).toISOString(),
        repeatCount: repeatCountValue,
        ...(repeatCountValue > 1 ? { intervalSeconds: delaySeconds } : {}),
        survivesRestart: true,
        warning:
          "Each callback wakes the agent but grants no new authority. It must re-check this chat's scope and current state before acting.",
      });
    },
  };
}
