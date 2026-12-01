import { redactRunNoticeUrlInText } from "../../run-notice/redact.js";
import { isChatUiClient, isGatewayCliClient } from "../../utils/message-channel.js";
import { withCompactionReportFacts } from "../compaction-report-facts.js";
import { listCompactionReportsPage, listSessionCompactionReports } from "../compaction-reports-store.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayClient, GatewayRequestHandlers } from "./types.js";

function redactCompactionReport<T extends { report: string }>(item: T): T {
  const redacted = redactRunNoticeUrlInText(item.report);
  return redacted === item.report ? item : { ...item, report: redacted };
}

const PARAM_FIELDS = new Set(["sessionKey", "cursor", "limit"]);

function isOperatorUiCaller(client: GatewayClient | null): boolean {
  return (
    client?.connect.role === "operator" &&
    (isChatUiClient(client.connect.client) || isGatewayCliClient(client.connect.client))
  );
}

export const chatReportsHandlers: GatewayRequestHandlers = {
  "chat.reports.list": ({ params, client, respond }) => {
    const unexpected = Object.keys(params).find((field) => !PARAM_FIELDS.has(field));
    if (unexpected) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `invalid chat.reports.list params: unexpected field ${unexpected}`),
      );
      return;
    }
    const sessionKey = typeof params.sessionKey === "string" ? params.sessionKey.trim() : "";
    if (params.sessionKey !== undefined && !sessionKey) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "sessionKey must be a non-empty string"));
      return;
    }
    if (sessionKey) {
      if (params.cursor !== undefined || params.limit !== undefined) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "cursor and limit are available only for cross-session report listing",
          ),
        );
        return;
      }
      // One session's list carries what started each compaction and its
      // sizes, so the chat settings modal reads one list and not the transcript.
      respond(true, {
        sessionKey,
        reports: withCompactionReportFacts(sessionKey, listSessionCompactionReports(sessionKey)).map(
          redactCompactionReport,
        ),
        eventuallyConsistent: true,
      });
      return;
    }
    if (!isOperatorUiCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "cross-session report listing is available only to operator UI or CLI callers",
        ),
      );
      return;
    }
    const cursor = typeof params.cursor === "string" ? params.cursor.trim() : undefined;
    if (params.cursor !== undefined && !cursor) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "cursor must be a non-empty string"));
      return;
    }
    const limit = params.limit;
    if (
      limit !== undefined &&
      (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
    ) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "limit must be an integer between 1 and 200"));
      return;
    }
    const page = listCompactionReportsPage({
      ...(cursor ? { cursor } : {}),
      ...(typeof limit === "number" ? { limit } : {}),
    });
    respond(true, {
      ...page,
      reports: page.reports.map(redactCompactionReport),
      eventuallyConsistent: true,
    });
  },
};
