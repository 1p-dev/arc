import { useCallback, useMemo, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";

/**
 * Loading a compaction's durable history report and holding the expanded
 * result's state. The real reduction figures off the completed lifecycle entry
 * are already on the episode; the report itself is fetched lazily through
 * `chat.reports.list` the first time the disclosure opens.
 *
 * Two surfaces show the result and share this one implementation: the
 * compaction boundary divider (`components/chat/CompactionDivider.tsx`, for a
 * boundary no episode claims -- pi's own compactions and transcripts older
 * than the lifecycle) and the episode component's result state
 * (`components/chat/CompactionEpisodeCard.tsx`). The fetch, the matching rule
 * and the wording are the same in both, so a fix lands once. The panel's
 * markup is `components/chat/CompactionReportPanel.tsx`.
 */

export type CompactionReport = {
  summary: string;
  firstTurnNo?: number;
  lastTurnNo?: number;
};

export type CompactionReportKeys = {
  /** The compaction entry id: the second key, never a dead end (see the loader). */
  entryId?: string;
  /** The lifecycle operation id: the first key. */
  operationId?: string;
};

/**
 * Resolves the report for these keys, `null` when none is recorded, and
 * rejects with a readable message when it cannot be loaded at all.
 */
export type CompactionReportLoader = (keys: CompactionReportKeys) => Promise<CompactionReport | null>;

type CompactionReportPayload = {
  operationId: string;
  compactionEntryId: string;
  report: string;
  coveredRange: { firstTurnNo?: number; lastTurnNo?: number };
};

function readCompactionReport(value: unknown): CompactionReportPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const operationId = typeof record.operationId === "string" ? record.operationId.trim() : "";
  const compactionEntryId = typeof record.compactionEntryId === "string"
    ? record.compactionEntryId.trim()
    : "";
  if (!operationId || !compactionEntryId || typeof record.report !== "string") return null;
  const rawRange = record.coveredRange;
  const range = rawRange && typeof rawRange === "object" && !Array.isArray(rawRange)
    ? rawRange as Record<string, unknown>
    : {};
  const firstTurnNo = typeof range.firstTurnNo === "number" &&
    Number.isSafeInteger(range.firstTurnNo) && range.firstTurnNo > 0
    ? range.firstTurnNo
    : undefined;
  const lastTurnNo = typeof range.lastTurnNo === "number" &&
    Number.isSafeInteger(range.lastTurnNo) && range.lastTurnNo > 0
    ? range.lastTurnNo
    : undefined;
  return {
    operationId,
    compactionEntryId,
    report: record.report,
    coveredRange: {
      ...(firstTurnNo === undefined ? {} : { firstTurnNo }),
      ...(lastTurnNo === undefined ? {} : { lastTurnNo }),
    },
  };
}

/** The production loader: the session's report list through the gateway, matched by operation id and then by entry id. */
export function useGatewayCompactionReportLoader(): CompactionReportLoader {
  const gw = useGateway();
  const { sessionKey } = useChatComposer();
  return useCallback<CompactionReportLoader>(
    async ({ entryId, operationId }) => {
      const res = await gw.request("chat.reports.list", { sessionKey });
      if (!res.ok) throw new Error(res.error?.message ?? "Could not load compaction history");
      const reports = res.payload && typeof res.payload === "object" &&
        Array.isArray((res.payload as { reports?: unknown }).reports)
        ? (res.payload as { reports: unknown[] }).reports
            .map(readCompactionReport)
            .filter((report): report is CompactionReportPayload => report !== null)
        : [];
      // The completion marker's operationId only matches a row whose
      // compaction entry was stamped with it (the safeguard compactor).
      // Rows written for pi's own compaction entries are keyed by the entry
      // id instead, so the entry id is the second key, never a dead end.
      const report =
        (operationId ? reports.find((candidate) => candidate.operationId === operationId) : undefined) ??
        (entryId ? reports.find((candidate) => candidate.compactionEntryId === entryId) : undefined);
      if (!report) return null;
      return {
        summary: report.report,
        firstTurnNo: report.coveredRange.firstTurnNo,
        lastTurnNo: report.coveredRange.lastTurnNo,
      };
    },
    [gw, sessionKey],
  );
}

export function useCompactionReport(keys: CompactionReportKeys, load: CompactionReportLoader) {
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<CompactionReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fetchingRef = useRef(false);
  const { entryId, operationId } = keys;

  const fetchSummary = useCallback(async () => {
    if (data || fetchingRef.current) return;
    fetchingRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const report = await load({ entryId, operationId });
      if (!report) {
        setError("No compaction history is recorded for this compaction.");
        return;
      }
      setData(report);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load compaction history");
    } finally {
      fetchingRef.current = false;
      setLoading(false);
    }
  }, [data, entryId, load, operationId]);

  const turnLabel = useMemo(
    () =>
      data?.firstTurnNo && data.lastTurnNo
        ? data.firstTurnNo === data.lastTurnNo
          ? `Turn ${data.firstTurnNo}`
          : `Turns ${data.firstTurnNo}–${data.lastTurnNo}`
        : null,
    [data],
  );

  return { loading, data, error, fetchSummary, turnLabel };
}

const exactTokenFormatter = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });

export function formatExactTokens(value: number): string {
  return exactTokenFormatter.format(value);
}
