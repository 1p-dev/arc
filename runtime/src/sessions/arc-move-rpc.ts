/**
 * `arc.move` (ADMIN): the operator brings an existing chat into a division of
 * an arc (re-organising, `arc-adopt.ts`). `{ sessionKey, arcDivision, role?,
 * label?, under? }`: the chat, the division it joins, and optionally its role,
 * the label of its position, and the manager when the division's id is led in
 * more than one arc. The chat goes under the session that leads the division
 * and keeps its conversation, pins and todos; its own helpers come with it.
 *
 * Only the operator does it, from their own connection (`isOperatorCaller`),
 * as `arc.approve` is given: an agent's tool, a plugin or a coding harness on
 * the runtime's backend client is refused `operator_only`. A manager moves the
 * sessions below it with `teammate action=move`; whether a manager may also
 * adopt a chat on its own word waits on Frank. Refusals are answers,
 * `{ ok: false, code, message }`, as `arc.approve` gives them.
 */

import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { followArcMove } from "../agents/team-chat/teammate-move.js";
import { loadConfig } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import { invalidRequest, readRequestParams, readSessionKeyParam } from "../gateway/server-methods/request-params.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { resolveGatewaySessionStoreTargets } from "../gateway/session-utils.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { adoptArcSession } from "./arc-adopt-store.js";
import { chooseDivisionManager, hasArcSessionEnded } from "./arc-division-managers.js";
import { runArcMoveSerially } from "./arc-move-store.js";
import { listArcCoManagersInTree } from "./arc-team-store.js";
import { isA2aSessionKeyShape } from "./session-key-utils.js";
import { isTeamExcludedSessionKey } from "./session-lineage.js";
import { isManagerRole } from "./session-role.js";

export const ARC_MOVE_METHOD = "arc.move";

const PARAMS: ReadonlySet<string> = new Set(["sessionKey", "arcDivision", "role", "label", "under"]);

const log = createSubsystemLogger("arc");

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Why the division's lead may not manage a chat of the operator's. */
function closedManager(underKey: string | undefined): string | undefined {
  if (!underKey) {
    return undefined;
  }
  if (isA2aSessionKeyShape(underKey)) {
    return "The division is led by a chat another instance opened, which cannot manage a chat of yours.";
  }
  if (resolveSandboxRuntimeStatus({ cfg: loadConfig(), sessionKey: underKey }).sandboxed) {
    return "The division is led by a sandboxed session, which cannot manage a chat outside its sandbox.";
  }
  return undefined;
}

/** Why a chat is not one to bring into an arc, when it is not. */
function notAdoptable(sessionKey: string): string | undefined {
  if (isTeamExcludedSessionKey(sessionKey)) {
    return "A scheduled run, a flow's run or a chat an app opened on the API is not brought into an arc.";
  }
  if (isA2aSessionKeyShape(sessionKey)) {
    return "A chat another instance opened is not brought into an arc.";
  }
  if (resolveSandboxRuntimeStatus({ cfg: loadConfig(), sessionKey }).sandboxed) {
    return "A sandboxed chat is not brought into an arc.";
  }
  return undefined;
}

/**
 * The sessions a chat joining a division goes under. A division's id is kept
 * apart within one arc only, and the led division sits inside each row's
 * document with no index across the installation, so this reads every store
 * once: the operator's own action, and rare.
 *
 * Named by the operator, `under` is the session that leads the division or one
 * of its other managers (a division may have several, `arc-team.ts`). Otherwise
 * it is each arc's lead of the division, or, when that lead has ended, the
 * first manager of the division that still lives in its arc: never a dead lead.
 * One answer per arc, so more than one means the id is in more than one arc.
 */
function findDivisionLeads(division: string, under: string | undefined): string[] {
  if (under) {
    const row = loadSessionEntry(under);
    const manages =
      row.entry?.arcTeamsLed?.includes(division) || (row.entry?.arcTeam === division && isManagerRole(row.entry.role));
    return manages ? [row.canonicalKey] : [];
  }
  const leads: string[] = [];
  for (const target of resolveGatewaySessionStoreTargets(loadConfig())) {
    SessionStore.forEach(target.storePath, (row) => {
      if (row.entry.arcTeamsLed?.includes(division)) {
        leads.push(row.sessionKey);
      }
    });
  }
  return leads.flatMap((lead) => {
    const chosen = chooseDivisionManager({
      team: division,
      lead,
      leadName: () => lead,
      coManagers: () => listArcCoManagersInTree({ sessionKey: lead, team: division }),
      isEnded: hasArcSessionEnded,
      canTake: () => true,
    });
    return chosen.ok ? [chosen.key] : [];
  });
}

export function createArcMoveHandlers(): GatewayRequestHandlers {
  return {
    [ARC_MOVE_METHOD]: async ({ params: raw, respond, client, req }) => {
      const params = readRequestParams(raw, PARAMS, ARC_MOVE_METHOD);
      if (!params.ok) {
        return invalidRequest(respond, params.message);
      }
      const sessionKey = readSessionKeyParam(params.value.sessionKey, `${ARC_MOVE_METHOD} needs sessionKey: the chat.`);
      if (!sessionKey.ok) {
        return invalidRequest(respond, sessionKey.message);
      }
      const arcDivision = text(params.value.arcDivision);
      if (!arcDivision) {
        return invalidRequest(respond, `${ARC_MOVE_METHOD} needs arcDivision: the division the chat joins.`);
      }
      if (!isOperatorCaller(client)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "only the operator brings a chat into an arc, from their own connection",
            {
              details: { reason: "operator_only" },
            },
          ),
        );
        return;
      }
      try {
        const key = loadSessionEntry(sessionKey.value).canonicalKey;
        const closed = notAdoptable(key);
        const role = text(params.value.role);
        const label = text(params.value.label);
        // The whole-store read runs before the queue, so it holds no other move up.
        const leads = closed ? [] : findDivisionLeads(arcDivision, text(params.value.under));
        const underClosed = closedManager(leads.length === 1 ? leads[0] : undefined);
        const result = await runArcMoveSerially(async () => {
          const adopted = await adoptArcSession({
            sessionKey: key,
            arcDivision,
            leads,
            ...(closed ? { closed } : {}),
            ...(underClosed ? { underClosed } : {}),
            ...(role ? { role } : {}),
            ...(label ? { label } : {}),
          });
          if (!adopted.ok) {
            return { ok: false as const, code: adopted.status, message: adopted.error };
          }
          return { ok: true as const, ...(await followArcMove(adopted.done, `arc.move:${key}:${req.id}`)) };
        });
        if (result.ok) {
          log.info(`chat brought into an arc: ${key} under ${result.to.manager}`, {
            evt: "arc-move",
            session: key,
            manager: result.to.manager,
            division: result.to.division,
          });
        }
        respond(true, result);
      } catch (error) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
        );
      }
    },
  };
}
