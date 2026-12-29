import { Type } from "@sinclair/typebox";
import type { SubagentTargetResolution } from "../../auto-reply/reply/subagents-utils.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { MAX_SUBTREE_DEPTH } from "../../sessions/session-lineage.js";
import { type AgentCompactionOffer, offerRunAgentCompaction } from "../pi-embedded-runner/run/agent-compaction-seam.js";
import {
  formatPinPreview,
  formatPreCompactionPinsList,
  readPreCompactionPinsForSession,
} from "../pins/pre-compaction-pins.js";
import { optionalStringEnum } from "../schema/typebox.js";
import { formatQueueSummaryPhrase, readSessionInputQueue } from "../session-input/queue-view.js";
import { parseStatusLine, writeSessionStatusLine } from "../session-status-line.js";
import {
  buildSubagentList,
  DEFAULT_RECENT_MINUTES,
  isActiveSubagentRun,
  killAllControlledSubagentRuns,
  killControlledSubagentRun,
  listControlledSubagentRunsAndSessions,
  MAX_RECENT_MINUTES,
  MAX_STEER_MESSAGE_CHARS,
  releaseControlledSubagentRestart,
  resolveControlledSubagentTarget,
  resolveSubagentController,
  steerControlledSubagentRun,
  createPendingDescendantCounter,
  describeBranchStopGaps,
  describeHalt,
  describeReplacement,
} from "../subagent-control.js";
import { resolveDescendantSubagentTarget } from "../subagent-descendant-target.js";
import { resolveSubagentReach } from "../subagent-reach.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readNumberParam, readStringParam, textResult } from "./common.js";
import { buildSubagentTreeView, renderSubagentTreeView } from "./subagents-tree-view.js";

const SUBAGENT_ACTIONS = ["list", "kill", "steer", "status", "compact", "release", "queue"] as const;
type SubagentAction = (typeof SUBAGENT_ACTIONS)[number];

const SubagentsToolSchema = Type.Object({
  action: optionalStringEnum(SUBAGENT_ACTIONS),
  target: Type.Optional(Type.String()),
  message: Type.Optional(
    Type.String({
      description:
        "steer: the message to send. status: this session's own one line on what it is doing now, shown to the sessions above it; an empty string clears it. release: why, for the journal and the session.",
    }),
  ),
  recentMinutes: Type.Optional(Type.Number({ minimum: 1 })),
  alone: Type.Optional(
    Type.Boolean({
      description:
        "kill: true halts only the target, and the sessions below it carry on, still reporting to it until a session started under its label (teammate action=start) takes its position over and they come under that one. Not with target all.",
    }),
  ),
  below: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_SUBTREE_DEPTH,
      description:
        "list: show the sessions below this one as a tree, this many levels down, each with its kind, state, what it is for and what it says it is doing now. Leave out for the run list.",
    }),
  ),
  above: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_SUBTREE_DEPTH,
      description: "list: show the sessions above this one, this many levels up, nearest first.",
    }),
  ),
  beside: Type.Optional(
    Type.Boolean({
      description:
        "list: show the sessions beside this one, under the same manager, each with what it is for, its state, its status line, and the label and session key to message it by.",
    }),
  ),
  confirmedPins: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description:
        "compact: ids of this session's pre-compaction pinned directives you have reviewed and followed before compacting.",
    }),
  ),
});

const subagentsLog = createSubsystemLogger("agents/subagents");

const COMPACT_REFUSALS: Record<Exclude<AgentCompactionOffer, { accepted: true }>["reason"], string> = {
  no_live_run:
    "No running turn of this session can take a compaction request, so nothing was compacted. Automatic compaction still runs when the context is full.",
  unavailable:
    "This session's compaction is not Arc's to start (its compaction mode, or a provider that compacts on its own server), so nothing was compacted. Automatic compaction still applies.",
  model_switch_pending:
    "A model switch is already pending in this turn, so nothing was compacted: the turn moves to the new model at its next step. Ask again after the switch if you still want to compact.",
};

/**
 * `action: "compact"`: the calling session asks its own running turn to compact
 * at the next safe seam (pi-embedded-runner/run/agent-compaction-seam.ts). Only
 * ever the caller's own session, and only from inside its run: a tool built
 * without the run's facts (the HTTP `/tools/invoke` route) names no turn of its
 * own, and its request would be recorded as the agent's (review finding 9).
 */
function compactOwnSession(params: {
  runId?: string;
  sessionKeys: readonly string[];
  sessionKey: string;
  confirmedPins?: unknown;
}) {
  if (!params.runId) {
    return { status: "error", action: "compact", reason: "no_live_run", error: COMPACT_REFUSALS.no_live_run };
  }
  const requiredPins = readPreCompactionPinsForSession(params.sessionKey);
  if (requiredPins.length > 0) {
    const confirmed = new Set(
      Array.isArray(params.confirmedPins)
        ? params.confirmedPins
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim())
            .filter(Boolean)
        : [],
    );
    const missing = requiredPins.filter((pin) => !confirmed.has(pin.id));
    if (missing.length > 0) {
      const requiredIds = requiredPins.map((pin) => pin.id);
      return {
        status: "error",
        action: "compact",
        reason: "unconfirmed_pins",
        sessionKey: params.sessionKey,
        unconfirmedPins: missing.map((pin) => ({
          id: pin.id,
          kind: pin.kind,
          label: pin.kind === "text" ? formatPinPreview(pin.value) : pin.value,
        })),
        requiredConfirmedPins: requiredIds,
        error:
          `Compaction paused: confirm these pre-compaction pinned directives first (review or read them if not in view, and follow them), then call compact again with confirmedPins: ${JSON.stringify(requiredIds)}.\n` +
          formatPreCompactionPinsList(missing),
      };
    }
  }
  const confirmedIds = requiredPins.map((pin) => pin.id);
  const offer = offerRunAgentCompaction(params.sessionKeys, confirmedIds.length > 0 ? confirmedIds : undefined);
  if (offer?.accepted) {
    if (confirmedIds.length > 0) {
      subagentsLog.info("agent compaction confirmed pre-compaction pins", {
        evt: "compact-confirmed-pins",
        session: params.sessionKey,
        confirmedPins: confirmedIds,
      });
    }
    return {
      status: "ok",
      action: "compact",
      sessionKey: params.sessionKey,
      ...(confirmedIds.length > 0 ? { confirmedPins: confirmedIds } : {}),
      text:
        "Compaction runs once this batch of tool calls finishes: before your next model call, or as your turn ends " +
        "if this batch ends it. You then continue from the summary, with anything pinned to this session given " +
        "again and your persistent skills and loaded tools in place.",
    };
  }
  const reason = offer?.reason ?? "no_live_run";
  return { status: "error", action: "compact", reason, error: COMPACT_REFUSALS[reason] };
}

export function createSubagentsTool(opts?: {
  agentSessionKey?: string;
  /** The run's sandbox, and who started the turn: both narrow how far it reaches. */
  sandboxed?: boolean;
  runId?: string;
  senderIsOwner?: boolean;
}): AnyAgentTool {
  return {
    label: "Subagents",
    name: "subagents",
    description:
      "List, kill, steer, or inspect the waiting input queue of spawned sub-agents for this requester session. Use this for sub-agent orchestration. Two actions act on this session itself: status sets its status line, and compact compacts its own context at the next safe point, after which the turn continues from the summary. queue shows waiting input count, age, and origin for a session below you (or your own when target is omitted). release lifts a session below you out of the restart-loop pause: give its target and, in message, why.",
    parameters: SubagentsToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = (readStringParam(params, "action") ?? "list") as SubagentAction;
      const cfg = loadConfig();
      const resolvedController = resolveSubagentController({
        cfg,
        agentSessionKey: opts?.agentSessionKey,
        callerRunId: opts?.runId,
      });
      if (action === "compact") {
        const self = resolvedController.callerSessionKey;
        return jsonResult(
          compactOwnSession({
            runId: opts?.runId,
            sessionKeys: [opts?.agentSessionKey ?? "", self],
            sessionKey: self,
            confirmedPins: params.confirmedPins,
          }),
        );
      }
      const reach = resolveSubagentReach({
        sessionKey: resolvedController.controllerSessionKey,
        sandboxed: opts?.sandboxed,
        runId: opts?.runId,
        senderIsOwner: opts?.senderIsOwner,
      });
      const controller = { ...resolvedController, reach };

      if (action === "status") {
        const parsed = parseStatusLine(params.message);
        if (!parsed.ok) {
          return jsonResult({ status: "error", action: "status", error: parsed.error });
        }
        const written = await writeSessionStatusLine({
          cfg,
          sessionKey: controller.callerSessionKey,
          statusLine: parsed.statusLine,
        });
        if (!written) {
          return jsonResult({
            status: "error",
            action: "status",
            error: "This session has no stored record yet, so it has nowhere to keep a status line.",
          });
        }
        return jsonResult({
          status: "ok",
          action: "status",
          sessionKey: controller.callerSessionKey,
          ...(parsed.statusLine ? { statusLine: parsed.statusLine } : { cleared: true }),
        });
      }

      const below = readNumberParam(params, "below");
      const above = readNumberParam(params, "above");
      const beside = params.beside === true;
      if (action === "list" && (below !== undefined || above !== undefined || beside)) {
        if (reach === "children" && ((below ?? 1) > 1 || above !== undefined || beside)) {
          return jsonResult({
            status: "forbidden",
            action: "list",
            maxBelow: 1,
            error:
              "This session sees only the sessions it spawned itself (sandboxed, or a turn another instance started): list with below=1 or without below, and without above or beside.",
          });
        }
        const view = buildSubagentTreeView({ sessionKey: controller.controllerSessionKey, below, above, beside });
        return textResult(renderSubagentTreeView(view), view);
      }

      const runs = listControlledSubagentRunsAndSessions({
        cfg,
        controllerSessionKey: controller.controllerSessionKey,
      });
      const recentMinutesRaw = readNumberParam(params, "recentMinutes");
      const recentMinutes = recentMinutesRaw
        ? Math.max(1, Math.min(MAX_RECENT_MINUTES, Math.floor(recentMinutesRaw)))
        : DEFAULT_RECENT_MINUTES;
      const pendingDescendantCount = createPendingDescendantCounter();
      const isActive = (entry: (typeof runs)[number]) => isActiveSubagentRun(entry, pendingDescendantCount);
      // This session's own runs first, as before arc; then, with positional
      // authority, a session further down. Either way the kill and steer
      // paths prove the controller is above what it names.
      const resolveTarget = (target: string): SubagentTargetResolution => {
        const own = resolveControlledSubagentTarget(runs, target, { recentMinutes, isActive });
        if (own.entry || reach !== "descendants") {
          return own;
        }
        const deeper = resolveDescendantSubagentTarget({
          cfg,
          controllerSessionKey: controller.controllerSessionKey,
          token: target,
        });
        return deeper.entry || deeper.error ? deeper : own;
      };

      if (action === "list") {
        const list = buildSubagentList({
          cfg,
          runs,
          recentMinutes,
        });
        return jsonResult({
          status: "ok",
          action: "list",
          requesterSessionKey: controller.controllerSessionKey,
          callerSessionKey: controller.callerSessionKey,
          callerIsSubagent: controller.callerIsSubagent,
          total: list.total,
          active: list.active.map(({ line: _line, ...view }) => view),
          recent: list.recent.map(({ line: _line, ...view }) => view),
          text: list.text,
        });
      }

      if (action === "kill") {
        const target = readStringParam(params, "target", { required: true });
        const alone = params.alone === true;
        if (alone && (target === "all" || target === "*")) {
          return jsonResult({
            status: "error",
            action: "kill",
            target,
            error: "alone halts one session and leaves those below it: name that session as target, not all.",
          });
        }
        if (target === "all" || target === "*") {
          const result = await killAllControlledSubagentRuns({
            cfg,
            controller,
            runs,
          });
          if (result.status === "forbidden") {
            return jsonResult({
              status: "forbidden",
              action: "kill",
              target: "all",
              error: result.error,
            });
          }
          const failed = "failed" in result ? result.failed : undefined;
          return jsonResult({
            status: "ok",
            action: "kill",
            target: "all",
            killed: result.killed,
            labels: result.labels,
            ...(failed ? { failed } : {}),
            halted: result.halted,
            stillStarting: result.stillStarting,
            wakesRemoved: result.wakesRemoved,
            commandsEnded: result.commandsEnded,
            commandsNotEnded: result.commandsNotEnded,
            heldLocks: result.heldLocks,
            heldLocksUnreadable: result.heldLocksUnreadable,
            text:
              (result.killed > 0
                ? `killed ${result.killed} subagent${result.killed === 1 ? "" : "s"}.`
                : "no running subagents to kill.") +
              describeBranchStopGaps({ failed }) +
              describeHalt(result) +
              (result.killed > 0 ? describeReplacement(reach) : ""),
          });
        }
        const resolved = resolveTarget(target);
        if (!resolved.entry) {
          return jsonResult({
            status: "error",
            action: "kill",
            target,
            error: resolved.error ?? "Unknown subagent target.",
          });
        }
        const result = await killControlledSubagentRun({
          cfg,
          controller,
          entry: resolved.entry,
          ...(alone ? { alone: true } : {}),
        });
        return jsonResult({
          status: result.status,
          action: "kill",
          target,
          runId: result.runId,
          sessionKey: result.sessionKey,
          label: result.label,
          cascadeKilled: "cascadeKilled" in result ? result.cascadeKilled : undefined,
          cascadeLabels: "cascadeLabels" in result ? result.cascadeLabels : undefined,
          cascadeFailed: "cascadeFailed" in result ? result.cascadeFailed : undefined,
          halted: result.halted,
          stillStarting: result.stillStarting,
          wakesRemoved: result.wakesRemoved,
          commandsEnded: result.commandsEnded,
          commandsNotEnded: result.commandsNotEnded,
          heldLocks: result.heldLocks,
          heldLocksUnreadable: result.heldLocksUnreadable,
          error: "error" in result ? result.error : undefined,
          text: result.text,
        });
      }

      if (action === "steer") {
        const target = readStringParam(params, "target", { required: true });
        const message = readStringParam(params, "message", { required: true });
        if (message.length > MAX_STEER_MESSAGE_CHARS) {
          return jsonResult({
            status: "error",
            action: "steer",
            target,
            error: `Message too long (${message.length} chars, max ${MAX_STEER_MESSAGE_CHARS}).`,
          });
        }
        const resolved = resolveTarget(target);
        if (!resolved.entry) {
          return jsonResult({
            status: "error",
            action: "steer",
            target,
            error: resolved.error ?? "Unknown subagent target.",
          });
        }
        const result = await steerControlledSubagentRun({
          cfg,
          controller,
          entry: resolved.entry,
          message,
        });
        return jsonResult({
          status: result.status,
          action: "steer",
          target,
          runId: result.runId,
          sessionKey: result.sessionKey,
          sessionId: result.sessionId,
          mode: "mode" in result ? result.mode : undefined,
          label: "label" in result ? result.label : undefined,
          error: "error" in result ? result.error : undefined,
          text: result.text,
        });
      }

      if (action === "queue") {
        const target = readStringParam(params, "target");
        let targetSessionKey = controller.callerSessionKey;
        let label: string | undefined;
        if (target) {
          const resolved = resolveTarget(target);
          if (!resolved.entry) {
            return jsonResult({
              status: "error",
              action: "queue",
              target,
              error: resolved.error ?? "Unknown subagent target.",
            });
          }
          targetSessionKey = resolved.entry.childSessionKey;
          label = resolved.entry.label;
        }
        const detail = readSessionInputQueue(getPlayerOneDb(), targetSessionKey);
        const text =
          detail.count === 0
            ? `${targetSessionKey}: queue is empty.`
            : `${targetSessionKey}: ${formatQueueSummaryPhrase({
                count: detail.count,
                waitingCount: detail.waitingCount,
                oldestAgeMs: detail.oldestAgeMs ?? 0,
                oldestAge: detail.oldestAge ?? "<1 s",
                oldestSentAt: detail.oldestSentAt ?? "",
                origins: detail.origins,
              })}.`;
        return jsonResult({
          status: "ok",
          action: "queue",
          ...(label ? { label } : {}),
          ...detail,
          text,
        });
      }

      if (action === "release") {
        const target = readStringParam(params, "target", { required: true });
        const reason = readStringParam(params, "message", { required: true });
        const resolved = resolveTarget(target);
        if (!resolved.entry) {
          return jsonResult({
            status: "error",
            action: "release",
            target,
            error: resolved.error ?? "Unknown subagent target.",
          });
        }
        const result = await releaseControlledSubagentRestart({ cfg, controller, entry: resolved.entry, reason });
        return jsonResult({
          status: result.status,
          action: "release",
          target,
          sessionKey: result.sessionKey,
          ...(result.status === "released" ? { label: result.label, text: result.text } : { error: result.error }),
        });
      }

      return jsonResult({
        status: "error",
        error: "Unsupported action.",
      });
    },
  };
}
