/**
 * `arc.records.list`: an arc's filed tasks or decisions, for the org view's
 * Tasks and Decisions tabs (`list.ts` says what is read and how).
 *
 * READ scope, like `arc.tree`, and the operator's own connection only
 * (`isOperatorCaller`): it reads files off the host, so an agent's tool
 * connection, whatever agent it is (sandboxed, public or any other), an Arc
 * app's connection and the runtime's own backend client are refused here, in
 * the method, not left to the project check. An agent's call carries no turn
 * the gateway could check (`agents/tools/gateway.ts` connects with no session
 * or run), so it is refused outright; an agent equivalent is a tool that
 * checks its turn (`agents/tools/inside-turn.ts`) before it reads.
 */

import { ErrorCodes, errorShape } from "../../gateway/protocol/index.js";
import { isOperatorCaller } from "../../gateway/server-methods/agent-config-writer.js";
import { invalidRequest, readRequestParams, readSessionKeyParam } from "../../gateway/server-methods/request-params.js";
import type { GatewayRequestHandlers } from "../../gateway/server-methods/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { ArcLiveDeps } from "../deps.js";
import { listRecords } from "./list.js";

export const ARC_RECORDS_LIST_METHOD = "arc.records.list";
/** Items answered when the caller names no limit, and the most ever answered. */
export const ARC_RECORDS_DEFAULT_LIMIT = 200;
export const ARC_RECORDS_MAX_LIMIT = 1_000;

const PARAMS: ReadonlySet<string> = new Set(["sessionKey", "kind", "division", "status", "limit"]);
const KINDS = new Set(["task", "decision"]);

export const OPERATOR_ONLY_RECORDS =
  "arc.records.list answers only the operator's own connection: it reads files on the host.";

type Handler = GatewayRequestHandlers[string];

const log = createSubsystemLogger("arc-records");

function optionalText(value: unknown, name: string): { ok: true; value?: string } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true };
  }
  return typeof value === "string" && value.trim() && value.length <= 200
    ? { ok: true, value: value.trim() }
    : { ok: false, message: `${ARC_RECORDS_LIST_METHOD} ${name} must be a non-empty string.` };
}

export function createArcRecordsHandler(deps: () => ArcLiveDeps): Handler {
  return async ({ params: raw, respond, client }) => {
    if (!isOperatorCaller(client)) {
      return respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_RECORDS));
    }
    const params = readRequestParams(raw, PARAMS, ARC_RECORDS_LIST_METHOD);
    if (!params.ok) {
      return invalidRequest(respond, params.message);
    }
    const { sessionKey: rawKey, kind, division, status, limit } = params.value;
    const sessionKey = readSessionKeyParam(rawKey, `${ARC_RECORDS_LIST_METHOD} needs sessionKey: a chat in the arc.`);
    if (!sessionKey.ok) {
      return invalidRequest(respond, sessionKey.message);
    }
    if (typeof kind !== "string" || !KINDS.has(kind)) {
      return invalidRequest(respond, `${ARC_RECORDS_LIST_METHOD} needs kind: task or decision.`);
    }
    const divisionParam = optionalText(division, "division");
    const statusParam = optionalText(status, "status");
    if (!divisionParam.ok) {
      return invalidRequest(respond, divisionParam.message);
    }
    if (!statusParam.ok) {
      return invalidRequest(respond, statusParam.message);
    }
    if (
      limit !== undefined &&
      !(typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= ARC_RECORDS_MAX_LIMIT)
    ) {
      return invalidRequest(
        respond,
        `${ARC_RECORDS_LIST_METHOD} limit must be a whole number from 1 to ${ARC_RECORDS_MAX_LIMIT}.`,
      );
    }
    try {
      const live = deps();
      if (live.readTree(sessionKey.value, 1).rows.length === 0) {
        return respond(true, { ok: false, code: "unknown_session", message: "No chat with that key is known here." });
      }
      const answer = await listRecords(
        {
          sessionKey: sessionKey.value,
          kind: kind as "task" | "decision",
          division: divisionParam.value,
          status: statusParam.value,
          limit: (limit as number | undefined) ?? ARC_RECORDS_DEFAULT_LIMIT,
        },
        await live.records(),
      );
      respond(true, answer);
    } catch (error) {
      // The error can name a path on the host: the log keeps its code only, and the caller is told the read failed.
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? (error as Error | undefined)?.message;
      log.warn("arc.records.list could not read the record repository", {
        evt: "arc-records-read-failed",
        code: typeof code === "string" ? code.slice(0, 60) : "unknown",
      });
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "The record repository could not be read."));
    }
  };
}
