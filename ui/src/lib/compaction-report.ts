import { useCallback, useMemo, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import type { CompactionRequestSource } from "./compaction-episode";
import { compactionTurnLabel, readCompactionReports } from "./compaction-report-rows";
import type { CompactionStarter } from "./compaction-starter";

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
  /** What started it and who asked, when the list says: the result tells the person, whichever surface shows it. */
  startedBy?: CompactionStarter;
  requestSource?: CompactionRequestSource;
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

/** The production loader: the session's report list through the gateway, matched by operation id and then by entry id. */
export function useGatewayCompactionReportLoader(): CompactionReportLoader {
  const gw = useGateway();
  const { sessionKey } = useChatComposer();
  return useCallback<CompactionReportLoader>(
    async ({ entryId, operationId }) => {
      const res = await gw.request("chat.reports.list", { sessionKey });
      if (!res.ok) throw new Error(res.error?.message ?? "Could not load compaction history");
      const reports = readCompactionReports(res.payload);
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
        ...(report.startedBy ? { startedBy: report.startedBy } : {}),
        ...(report.requestSource ? { requestSource: report.requestSource } : {}),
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

  const turnLabel = useMemo(() => compactionTurnLabel(data?.firstTurnNo, data?.lastTurnNo), [data]);

  return { loading, data, error, fetchSummary, turnLabel };
}
