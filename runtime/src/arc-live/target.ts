/**
 * `arc.target`: which arc Live arc opens on for the project the person has selected (D-1127), decided here and not by
 * the page. A pretend project (`pretend.ts`) answers its own newest lead chat, so Live arc opens on that project's
 * arc, built from its own chats and records, and never on the arc that wrote to the journal last in another project.
 * Any other project answers `pretend: false` and the newest arc that is not a pretend one.
 *
 * It answers the operator's own connection (`isOperatorCaller`: the page, the CLI), and an agent's tool, an app that
 * does not act as the operator and a call with no connection are refused. The answer is a flag and a chat key, and
 * the app that is opened on it is held to the project by the fence (`apps/permissions/pretend-fence.ts`), not by this.
 */

import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOwnerOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import { invalidRequest, readRequestParams } from "../gateway/server-methods/request-params.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import type { ArcLiveDeps } from "./deps.js";

export const ARC_TARGET_METHOD = "arc.target";

const PARAMS: ReadonlySet<string> = new Set(["projectId"]);
const PROJECT_ID_MAX_CHARS = 100;

export type ArcTarget = { pretend: boolean; chat: string | null; notSetUp: boolean };

/**
 * The arc to open for a project: its own newest lead chat when it is pretend, else the arc that wrote to the journal
 * last in any project but a pretend one (`newest-arc.ts`), so while a test writes, the operator's bare Live arc never
 * opens on it. When the pretend setting was dropped at boot and not set again, no project can be told pretend:
 * `notSetUp` says so, and the page opens nothing by itself rather than open the real arc from what may be a test
 * project.
 */
export function arcTargetOf(
  projectId: string,
  deps: Pick<ArcLiveDeps, "isPretendProject" | "newestChatOf" | "newestArcChat" | "pretendSettingNotSetUp">,
): ArcTarget {
  if (deps.isPretendProject(projectId)) {
    return { pretend: true, chat: deps.newestChatOf(projectId), notSetUp: false };
  }
  if (deps.pretendSettingNotSetUp()) {
    return { pretend: false, chat: null, notSetUp: true };
  }
  return { pretend: false, chat: deps.newestArcChat(), notSetUp: false };
}

export function createArcTargetHandler(deps: () => ArcLiveDeps): GatewayRequestHandlers[string] {
  return ({ params: raw, respond, client }) => {
    if (!isOwnerOperatorCaller(client)) {
      return respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "arc.target answers only the operator's own connection."),
      );
    }
    const params = readRequestParams(raw, PARAMS, ARC_TARGET_METHOD);
    if (!params.ok) {
      return invalidRequest(respond, params.message);
    }
    const projectId = params.value.projectId;
    if (typeof projectId !== "string" || !projectId.trim() || projectId.length > PROJECT_ID_MAX_CHARS) {
      return invalidRequest(respond, `${ARC_TARGET_METHOD} needs projectId: the selected project.`);
    }
    try {
      respond(true, { ok: true, ...arcTargetOf(projectId.trim(), deps()) });
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
      );
    }
  };
}
