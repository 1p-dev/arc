import { Type } from "@sinclair/typebox";
import { loadConfig } from "../../config/config.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import type { LockBoardEntry } from "../../locks/board.js";
import { lockNow } from "../../locks/service-state.js";
import { breakLock, claimLock, lockStatus, releaseLock } from "../../locks/service.js";
import { LOCK_KINDS, LOCK_WAKE_MODES, type LockHolder } from "../../locks/types.js";
import {
  isLockRefusal,
  LOCK_LIMITS,
  readLockBreakReason,
  readLockClaim,
  readLockResource,
} from "../../locks/validate.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { readArcTeamEntryFromStore } from "../../sessions/arc-team-store.js";
import { readArcTeamPlace } from "../../sessions/arc-team.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import { checkStoppedSessionLockRelease } from "../subagent-control.js";
import { jsonResult, ToolInputError } from "./common.js";
import { toolErrorResult } from "./registry/tool-result.js";

/**
 * `lock`: the installation's shared-resource locks, made like the
 * repository's own `scripts/lock.sh` (private-repo/1p/plans/arc/sections/
 * 06-approvals-secrets-and-locks.md, "Locks"). In the on-demand `arc` toolset
 * and loadable by every active agent, never force-loaded. The holder is the
 * session the run belongs to; no parameter names another. When to take a
 * lock is a manager's to say, in its directives (the arc skills).
 */

export const LOCK_TOOL_NAME = "lock";

const ACTIONS = ["claim", "wait", "release", "status", "break"] as const;

const DESCRIPTION =
  "Locks across this installation on things only one session may use at a time (a test runner, a deploy target, a file one writer edits at a time), or a few at once (a machine's seats: kind shared). " +
  "claim takes it now or says who holds it; wait takes it now or queues and wakes you when granted; release frees your own claim or leaves the queue, or with claim_id frees the claim of a stopped session below you; status shows holders and queue; break (operator only) releases a holder with a reason. " +
  "Pass a reason and the shortest ttl_minutes that covers the job, and release immediately when done; expired claims notify you via on_expire.";

/** The tool's arguments, which a coding harness's `lock` on the Player One MCP narrows (`mcp-server/tools/session-arc.ts`). */
export const LockInput = Type.Object(
  {
    action: stringEnum(ACTIONS, { description: "What to do." }),
    resource: Type.Optional(
      Type.String({
        maxLength: LOCK_LIMITS.resourceChars,
        description: "The thing locked, e.g. test-runner, deploy-mai, machine:box. Required except for status.",
      }),
    ),
    reason: Type.Optional(
      Type.String({
        maxLength: LOCK_LIMITS.reasonChars,
        description: "claim, wait, break (required): why, in a few words, with the issue number if there is one.",
      }),
    ),
    task: Type.Optional(
      Type.String({ maxLength: LOCK_LIMITS.taskChars, description: "claim, wait: the task it is for." }),
    ),
    kind: optionalStringEnum(LOCK_KINDS, { description: "exclusive (default): one holder. shared: a seat." }),
    seats: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: LOCK_LIMITS.maxSeats,
        description: "shared: at most this many hold it at once.",
      }),
    ),
    ttl_minutes: Type.Optional(
      Type.Number({
        exclusiveMinimum: 0,
        maximum: LOCK_LIMITS.maxTtlMinutes,
        description: `claim, wait: how long you hold it (default ${LOCK_LIMITS.defaultTtlMinutes}). Claiming again renews.`,
      }),
    ),
    wait_minutes: Type.Optional(
      Type.Number({
        exclusiveMinimum: 0,
        maximum: LOCK_LIMITS.maxWaitMinutes,
        description: `wait: how long you stay queued (default ${LOCK_LIMITS.defaultWaitMinutes}).`,
      }),
    ),
    on_expire: optionalStringEnum(LOCK_WAKE_MODES, {
      description:
        "How you are told it timed out: wake (default) takes your next turn, interrupt joins a running one. Grants always steer a running turn or wake an idle one.",
    }),
    claim_id: Type.Optional(
      Type.String({
        maxLength: 64,
        description:
          "break: only this claim, from status. release: the claim of a stopped session below you, from status or the stop's result.",
      }),
    ),
  },
  { additionalProperties: false },
);

export type LockToolContext = {
  sessionKey?: string;
  sandboxed?: boolean;
  runId?: string;
  senderIsOwner?: boolean;
};

const NOT_OPERATOR =
  "break is the operator's: this turn does not carry the operator's authority. Ask the operator, or wait for the holder's claim to time out.";
const NOT_ABOVE_HOLDER =
  "Only a session above the holder can release its lock, once the holder is stopped. Ask its manager or the operator, or wait for the claim to time out.";
const HOLDER_NOT_STOPPED =
  "The holder isn't stopped, or its run hasn't ended yet. Stop it first, or wait for the claim to time out.";
const SANDBOXED = "lock is not available to a sandboxed session.";

function minutesLeft(at: number): number {
  return Math.max(0, Math.round((at - lockNow()) / 6_000) / 10);
}

/**
 * A board entry as the model reads it. Its own claims say `yours`: a coding
 * harness does not know its own session key, and after a gateway restart one
 * took its own held lock for "a different session's" (roll 55 on mai).
 */
function entryForModel(entry: LockBoardEntry, ownKey: string): Record<string, unknown> {
  return {
    claimId: entry.id,
    resource: entry.resource,
    kind: entry.kind,
    ...(entry.seats === undefined ? {} : { seats: entry.seats }),
    session: entry.sessionKey,
    ...(entry.sessionKey === ownKey ? { yours: true } : {}),
    agent: entry.agentId,
    ...(entry.arcTeam ? { division: entry.arcTeam } : {}),
    reason: entry.reason,
    ...(entry.task ? { task: entry.task } : {}),
    ...(entry.passedOver
      ? {
          passedOver: entry.passedOver,
          ...(entry.passedOverAt ? { passedOverAt: new Date(entry.passedOverAt).toISOString() } : {}),
        }
      : {}),
    ...(entry.startBy !== undefined ? { turnNotStarted: true, startsWithinMinutes: minutesLeft(entry.startBy) } : {}),
    ...(entry.state === "held"
      ? entry.startBy === undefined
        ? { expiresInMinutes: minutesLeft(entry.expiresAt) }
        : {}
      : { position: entry.position, stopsWaitingInMinutes: minutesLeft(entry.expiresAt) }),
  };
}

function boardForModel(board: readonly LockBoardEntry[], ownKey: string) {
  return {
    holders: board.filter((entry) => entry.state === "held").map((entry) => entryForModel(entry, ownKey)),
    queue: board.filter((entry) => entry.state === "waiting").map((entry) => entryForModel(entry, ownKey)),
  };
}

/** The holder this run is: its canonical session, its agent and its arc division, read from the store. */
function holderOf(sessionKey: string): LockHolder {
  const { canonicalKey } = loadSessionEntry(sessionKey);
  const key = canonicalKey || sessionKey;
  const team = readArcTeamPlace(key, readArcTeamEntryFromStore)?.team;
  return { sessionKey: key, agentId: resolveAgentIdFromSessionKey(key), ...(team ? { arcTeam: team } : {}) };
}

function resourceOf(params: Record<string, unknown>): string {
  const resource = readLockResource(params.resource);
  if (isLockRefusal(resource)) {
    throw new ToolInputError(resource.error);
  }
  return resource;
}

export function createLockTool(ctx: LockToolContext) {
  return {
    name: LOCK_TOOL_NAME,
    label: "Lock",
    description: DESCRIPTION,
    parameters: LockInput,
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const sessionKey = ctx.sessionKey?.trim();
      if (!sessionKey) {
        return toolErrorResult("no_session", "This run has no session to hold a lock for.");
      }
      if (ctx.sandboxed) {
        return toolErrorResult("sandbox_forbidden", SANDBOXED);
      }
      const action = params.action;
      const holder = holderOf(sessionKey);
      const ownKey = holder.sessionKey;
      if (action === "status") {
        const resource = params.resource === undefined ? undefined : resourceOf(params);
        return jsonResult({ status: "ok", ...boardForModel(await lockStatus(resource), ownKey) });
      }
      if (action === "claim" || action === "wait") {
        const input = readLockClaim(params);
        if (isLockRefusal(input)) {
          throw new ToolInputError(input.error);
        }
        const outcome = await claimLock(holder, input, { queue: action === "wait" });
        if (outcome.status === "busy") {
          return jsonResult({
            status: "busy",
            resource: input.resource,
            message: 'Someone holds it. Use action:"wait" to queue and be woken when it is yours.',
            ...boardForModel(outcome.board, ownKey),
          });
        }
        if (outcome.status === "kind-mismatch") {
          return toolErrorResult(
            "kind_mismatch",
            `You already have ${input.resource} as ${outcome.claim.kind}. Release it first to take it as ${input.kind}.`,
          );
        }
        return jsonResult({
          status: outcome.status,
          resource: input.resource,
          claimId: outcome.claim.id,
          ...(outcome.status === "held"
            ? {
                expiresAt: new Date(outcome.claim.expiresAt).toISOString(),
                ...(outcome.renewed ? { renewed: true } : {}),
              }
            : {
                position: outcome.position,
                message: "Queued. You will be woken when it is yours; do not poll.",
              }),
          ...boardForModel(outcome.board, ownKey),
        });
      }
      const claimId =
        typeof params.claim_id === "string" && params.claim_id.trim() ? params.claim_id.trim() : undefined;
      if (action === "release") {
        const resource = resourceOf(params);
        if (claimId) {
          const board = await lockStatus(resource);
          const target = board.find((entry) => entry.id === claimId);
          if (!target) {
            return jsonResult({ status: "not-held", resource, ...boardForModel(board, ownKey) });
          }
          if (target.sessionKey !== ownKey) {
            const checkTarget = () =>
              checkStoppedSessionLockRelease({
                cfg: loadConfig(),
                callerSessionKey: ownKey,
                targetSessionKey: target.sessionKey,
                sandboxed: ctx.sandboxed,
                runId: ctx.runId,
                senderIsOwner: ctx.senderIsOwner,
              });
            let check = checkTarget();
            const outcome =
              check === "ok"
                ? await releaseLock(target.sessionKey, resource, {
                    claimId,
                    heldOnly: true,
                    canRelease: () => (check = checkTarget()) === "ok",
                  })
                : undefined;
            if (!outcome || outcome.status === "refused") {
              return toolErrorResult(
                check === "forbidden" ? "lock_not_above_holder" : "lock_holder_active",
                check === "forbidden" ? NOT_ABOVE_HOLDER : HOLDER_NOT_STOPPED,
              );
            }
            return jsonResult({ status: outcome.status, resource, ...boardForModel(outcome.board, ownKey) });
          }
        }
        const outcome = await releaseLock(ownKey, resource, claimId ? { claimId } : undefined);
        return jsonResult({ status: outcome.status, resource, ...boardForModel(outcome.board, ownKey) });
      }
      if (action === "break") {
        if (ctx.senderIsOwner !== true) {
          return toolErrorResult("operator_only", NOT_OPERATOR);
        }
        const resource = resourceOf(params);
        const reason = readLockBreakReason(params.reason);
        if (isLockRefusal(reason)) {
          throw new ToolInputError(reason.error);
        }
        const outcome = await breakLock({ resource, reason, ...(claimId ? { claimId } : {}) });
        return jsonResult({
          status: outcome.status,
          resource,
          broken: outcome.broken.map((entry) => entryForModel(entry, ownKey)),
          ...boardForModel(outcome.board, ownKey),
        });
      }
      throw new ToolInputError(`action must be one of ${ACTIONS.join(", ")}.`);
    },
  };
}
