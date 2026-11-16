import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import type { CompactionReportRow } from "@/lib/compaction-report-rows";
import { lastSeen } from "../last-seen";
import { loadPastCompactions } from "./compaction-history";

/** The list as the tab shows it: loading, failed to load, or its rows. */
export type CompactionHistory =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; rows: readonly CompactionReportRow[] };

/**
 * The report list answers "eventually consistent": the row for a compaction that
 * has just finished can lag the end of the compaction. `reload` reads at once
 * and once more a moment later, so the new row is there either way.
 */
const LATE_READ_MS = 3_000;

/** The rows each chat last showed, so History opens on them while it reads them again. */
const LAST_ROWS = lastSeen<readonly CompactionReportRow[]>();

/** The chat's finished compactions for the tab, read on open and again on `reload` (a compaction ended). */
export function useCompactionHistory(sessionKey: string) {
  const gateway = useGateway();
  const [history, setHistory] = useState<CompactionHistory>(() => {
    const rows = LAST_ROWS.get(sessionKey);
    return rows ? { status: "ready", rows } : { status: "loading" };
  });
  const alive = useRef(true);
  const lateRead = useRef<ReturnType<typeof setTimeout> | null>(null);

  const read = useCallback(async () => {
    try {
      const rows = await loadPastCompactions(gateway, sessionKey);
      if (alive.current) setHistory({ status: "ready", rows });
    } catch {
      // A later read that fails leaves the rows already on screen.
      if (alive.current) setHistory((current) => (current.status === "ready" ? current : { status: "failed" }));
    }
  }, [gateway, sessionKey]);

  useEffect(() => {
    alive.current = true;
    void read();
    return () => {
      alive.current = false;
      if (lateRead.current) clearTimeout(lateRead.current);
    };
  }, [read]);

  useEffect(() => {
    if (history.status === "ready") LAST_ROWS.set(sessionKey, history.rows);
  }, [history, sessionKey]);

  const reload = useCallback(() => {
    void read();
    if (lateRead.current) clearTimeout(lateRead.current);
    lateRead.current = setTimeout(() => void read(), LATE_READ_MS);
  }, [read]);

  const retry = useCallback(() => {
    setHistory({ status: "loading" });
    void read();
  }, [read]);

  return { history, reload, retry };
}
