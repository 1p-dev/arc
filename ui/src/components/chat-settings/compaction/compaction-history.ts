import type { GatewayClient } from "@/gateway/client";
import { readCompactionReports, type CompactionReportRow } from "@/lib/compaction-report-rows";

/**
 * The chat's finished compactions, from the same report list the chat's own
 * compaction result reads (`chat.reports.list` with the session key): one row for
 * each compaction that finished, newest first, as the list gives them. Each has
 * its summary and the range it covers, and, when the compaction had status
 * entries (task 5.4), what started it and the sizes its result shows. A
 * compaction that failed, was skipped or was cancelled has no row, and is not
 * listed (Frank, 2026-11-13: "finished only").
 */
export async function loadPastCompactions(gateway: GatewayClient, sessionKey: string): Promise<CompactionReportRow[]> {
  const response = await gateway.request("chat.reports.list", { sessionKey });
  if (!response.ok) throw new Error("The compaction history could not be read.");
  return readCompactionReports(response.payload);
}

/**
 * What started a compaction, in words; null when the row says nothing. An older
 * build recorded who asked and not what started it: "automatic" for one the
 * runtime asked for, and the person or the agent for the other two.
 */
export function startedByText(row: Pick<CompactionReportRow, "startedBy" | "requestSource">): string | null {
  switch (row.startedBy) {
    case "operator":
      return "You asked for it";
    case "agent":
      return "The agent asked for it";
    case "trigger":
      return "The conversation passed its compaction point";
    case "idle":
      return "Made while the chat was idle";
    case "overflow":
      return "A request did not fit";
  }
  switch (row.requestSource) {
    case "user":
      return "You asked for it";
    case "agent":
      return "The agent asked for it";
    case "auto":
      return "Automatic";
    default:
      return null;
  }
}
