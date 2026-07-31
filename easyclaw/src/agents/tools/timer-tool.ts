import { Type } from "@sinclair/typebox";
import { loadConfig, type OpenClawConfig } from "../../config/config.js";
import { truncateUtf16Safe } from "../../utils.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readNumberParam, readStringParam, ToolInputError } from "./common.js";
import { callGatewayTool } from "./gateway.js";
import {
  resolveInternalSessionKey,
  resolveMainAliasTargetKey,
  resolveMainSessionAlias,
} from "./sessions-helpers.js";

const MIN_DELAY_SECONDS = 2;
const MAX_REPEAT_COUNT = 10;
const MAX_SYSTEM_MESSAGE_CHARS = 8_000;
const MAX_UI_MESSAGE_CHARS = 1_000;

const TimerToolSchema = Type.Object(
  {
    system_message: Type.String({
      minLength: 1,
      maxLength: MAX_SYSTEM_MESSAGE_CHARS,
      description: "System message injected into this chat for the agent when the timer fires.",
    }),
    ui_message: Type.String({
      minLength: 1,
      maxLength: MAX_UI_MESSAGE_CHARS,
      description: "Message shown to the user in this chat when the timer fires.",
    }),
    delay_seconds: Type.Number({
      minimum: MIN_DELAY_SECONDS,
      description: "Seconds until the first callback and between any repeated callbacks.",
    }),
    repeat_count: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_REPEAT_COUNT,
        description:
          "Total callbacks including the first. Defaults to 1; maximum 10. For polling that should stop when a condition becomes terminal, keep this at 1 and schedule another one-shot callback only after confirming the condition is still pending. Repeating timers cannot be cancelled from chat and always use their full count.",
      }),
    ),
  },
  { additionalProperties: false },
);

export type TimerToolOptions = {
  agentSessionKey?: string;
  config?: OpenClawConfig;
};

type TimerToolDeps = {
  callGatewayTool?: typeof callGatewayTool;
  nowMs?: () => number;
};

function timerName(uiMessage: string): string {
  const firstLine =
    uiMessage
      .split("\n")
      .find((line) => line.trim())
      ?.trim() ?? "callback";
  return `Timer: ${truncateUtf16Safe(firstLine, 52)}`;
}

export function createTimerTool(options?: TimerToolOptions, deps?: TimerToolDeps): AnyAgentTool {
  const callGateway = deps?.callGatewayTool ?? callGatewayTool;
  const nowMs = deps?.nowMs ?? (() => Date.now());
  return {
    label: "Timer",
    name: "timer",
    description:
      "Schedule a quick reminder or callback into this current chat only. Use it to revisit a background command, process or external condition that will not emit its own completion event. Never poll jobs, tasks, workers, delegated agents or Flowdown builds: their lifecycle events or team chat messages wake the session. Cron-backed callbacks survive gateway restarts and auto-delete after their final run. For stop-on-condition polling, use a one-shot callback and schedule the next only if the condition is still pending; repeating callbacks cannot be cancelled from chat and continue for their full count. delay_seconds has a minimum of 2; repeat_count defaults to 1 and is capped at 10. Use Scheduled Tasks for absolute dates, cron expressions or another session.",
    parameters: TimerToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const systemMessage = readStringParam(params, "system_message", { required: true });
      const uiMessage = readStringParam(params, "ui_message", { required: true });
      if (systemMessage.length > MAX_SYSTEM_MESSAGE_CHARS) {
        throw new ToolInputError(
          `system_message must be at most ${MAX_SYSTEM_MESSAGE_CHARS} characters`,
        );
      }
      if (uiMessage.length > MAX_UI_MESSAGE_CHARS) {
        throw new ToolInputError(`ui_message must be at most ${MAX_UI_MESSAGE_CHARS} characters`);
      }

      const rawSessionKey = options?.agentSessionKey?.trim();
      if (!rawSessionKey) {
        throw new ToolInputError("timer requires an originating chat");
      }

      const delaySeconds = readNumberParam(params, "delay_seconds", {
        required: true,
        strict: true,
      });
      if (delaySeconds === undefined || delaySeconds < MIN_DELAY_SECONDS) {
        throw new ToolInputError(`delay_seconds must be at least ${MIN_DELAY_SECONDS}`);
      }

      const repeatCountValue = readNumberParam(params, "repeat_count", { strict: true }) ?? 1;
      if (
        !Number.isInteger(repeatCountValue) ||
        repeatCountValue < 1 ||
        repeatCountValue > MAX_REPEAT_COUNT
      ) {
        throw new ToolInputError(`repeat_count must be an integer from 1 to ${MAX_REPEAT_COUNT}`);
      }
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
      const agentId = resolveSessionAgentId({ sessionKey, config: cfg });
      const schedule =
        repeatCountValue === 1
          ? { kind: "at" as const, at: firstRunAt.toISOString() }
          : {
              kind: "every" as const,
              everyMs: delayMs,
              anchorMs: currentTime,
            };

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
          },
          delivery: { mode: "none" },
          failureAlert: false,
        },
      );

      return jsonResult({
        status: "scheduled",
        timerId: created.id,
        recipient: "this chat",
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
