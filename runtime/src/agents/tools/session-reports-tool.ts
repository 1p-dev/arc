import { Type } from "@sinclair/typebox";
import { type PlayerOneConfig, loadConfig } from "../../config/config.js";
import { callGateway } from "../../gateway/call.js";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { PUBLIC_CHATS_PARAM, PUBLIC_CHATS_PARAM_DESCRIPTION } from "../../sessions/public-chat.js";
import { truncateUtf16Safe } from "../../utils.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringParam } from "./common.js";
import {
  createAgentToAgentPolicy,
  createSessionVisibilityGuard,
  isOutsideSessionToolTurn,
  resolveEffectiveSessionToolsVisibility,
  resolveSandboxedSessionToolContext,
  resolveSessionReference,
  resolveVisibleSessionReference,
} from "./sessions-helpers.js";
import { fencePublicChatReportText, publicChatMarker } from "./sessions-public-chat.js";

const SessionReportsToolSchema = Type.Object({
  sessionKey: Type.String(),
  [PUBLIC_CHATS_PARAM]: Type.Optional(Type.Boolean({ description: PUBLIC_CHATS_PARAM_DESCRIPTION })),
});

const SESSION_REPORTS_MAX_BYTES = 96 * 1024;
const SESSION_REPORT_TEXT_MAX_CHARS = 64 * 1024;

type GatewayCaller = typeof callGateway;

type SessionReport = {
  sessionKey: string;
  operationId: string;
  reportEntryId: string;
  compactionEntryId: string;
  coveredRange: {
    firstEntryId: string;
    lastEntryId: string;
    firstTurnNo?: number;
    lastTurnNo?: number;
    fromTs: number;
    toTs: number;
  };
  report: string;
  createdAt: string;
};

function sanitizeReport(report: SessionReport, hideKeys: boolean): { report: SessionReport; changed: boolean } {
  const redacted = hideKeys ? redactSensitiveText(report.report) : report.report;
  const truncated = redacted.length > SESSION_REPORT_TEXT_MAX_CHARS;
  return {
    report: {
      ...report,
      report: truncated ? `${truncateUtf16Safe(redacted, SESSION_REPORT_TEXT_MAX_CHARS)}\n…(truncated)…` : redacted,
    },
    changed: truncated || redacted !== report.report,
  };
}

function capReports(reports: SessionReport[]): {
  reports: SessionReport[];
  bytes: number;
  truncated: boolean;
} {
  const selected: SessionReport[] = [];
  let bytes = 2;
  for (const report of reports) {
    const reportBytes = jsonUtf8Bytes(report);
    const nextBytes = bytes + reportBytes + (selected.length > 0 ? 1 : 0);
    if (nextBytes > SESSION_REPORTS_MAX_BYTES) {
      break;
    }
    selected.push(report);
    bytes = nextBytes;
  }
  if (selected.length === 0 && reports.length > 0) {
    const first = reports[0];
    const placeholder: SessionReport = {
      ...first,
      report: "[session_reports omitted: compaction history too large]",
    };
    return { reports: [placeholder], bytes: jsonUtf8Bytes([placeholder]), truncated: true };
  }
  return { reports: selected, bytes, truncated: selected.length < reports.length };
}

export function createSessionReportsTool(opts?: {
  agentSessionKey?: string;
  sandboxed?: boolean;
  runId?: string;
  config?: PlayerOneConfig;
  callGateway?: GatewayCaller;
}): AnyAgentTool {
  return {
    label: "Compaction History",
    name: "session_reports",
    description:
      "Fetch compaction history summaries for one visible session, including navigation anchors and covered entry or turn ranges. Sessions from before history rollout legitimately return no summaries.",
    parameters: SessionReportsToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const sessionKeyParam = readStringParam(params, "sessionKey", { required: true });
      const cfg = opts?.config ?? loadConfig();
      const { mainKey, alias, mainSessionKey, effectiveRequesterKey, restrictToSpawned } =
        resolveSandboxedSessionToolContext({
          cfg,
          agentSessionKey: opts?.agentSessionKey,
          sandboxed: opts?.sandboxed,
        });
      const resolvedSession = await resolveSessionReference({
        sessionKey: sessionKeyParam,
        alias,
        mainKey,
        requesterInternalKey: effectiveRequesterKey,
        restrictToSpawned,
        mainTargetKey: mainSessionKey,
      });
      if (!resolvedSession.ok) {
        return jsonResult({ status: resolvedSession.status, error: resolvedSession.error });
      }
      const visibleSession = await resolveVisibleSessionReference({
        resolvedSession,
        requesterSessionKey: effectiveRequesterKey,
        restrictToSpawned,
        visibilitySessionKey: sessionKeyParam,
      });
      if (!visibleSession.ok) {
        return jsonResult({ status: visibleSession.status, error: visibleSession.error });
      }
      const outsideTurn = isOutsideSessionToolTurn(opts?.runId);
      const a2aPolicy = createAgentToAgentPolicy(cfg, {
        requesterSandboxed: opts?.sandboxed === true,
        outsideTurn,
      });
      const visibility = resolveEffectiveSessionToolsVisibility({
        cfg,
        sandboxed: opts?.sandboxed === true,
        outsideTurn,
      });
      const visibilityGuard = await createSessionVisibilityGuard({
        action: "history",
        requesterSessionKey: effectiveRequesterKey,
        visibility,
        a2aPolicy,
        publicChats: params[PUBLIC_CHATS_PARAM] === true,
      });
      const access = visibilityGuard.check(visibleSession.key);
      if (!access.allowed) {
        return jsonResult({ status: access.status, error: access.error });
      }

      const result = await (opts?.callGateway ?? callGateway)<{
        reports?: SessionReport[];
        eventuallyConsistent?: boolean;
      }>({
        method: "chat.reports.list",
        params: { sessionKey: visibleSession.key },
      });
      const rawReports = Array.isArray(result?.reports) ? result.reports : [];
      const sanitized = rawReports.map((report) => sanitizeReport(report, opts?.sandboxed === true || outsideTurn));
      // A public chat's report is an account of strangers' words: fenced after
      // the cut, so the cap measures what is sent (audit item A3).
      const publicChat = access.publicChat ? publicChatMarker(visibleSession.key) : undefined;
      const reports = sanitized.map((item) =>
        publicChat
          ? { ...item.report, report: fencePublicChatReportText(item.report.report, visibleSession.key) }
          : item.report,
      );
      const capped = capReports(reports);
      return jsonResult({
        sessionKey: visibleSession.displayKey,
        ...(publicChat ? { publicChat } : {}),
        reports: capped.reports,
        eventuallyConsistent: result?.eventuallyConsistent !== false,
        truncated: capped.truncated || sanitized.some((item) => item.changed),
        bytes: capped.bytes,
      });
    },
  };
}
