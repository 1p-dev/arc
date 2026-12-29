import { isCliProxyRouterTrace } from "../../agents/providers/cliproxy-trace.js";
import { setSystemUsageSink } from "../../agents/usage-sink.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { recordUsageEvent } from "./store.js";

// Installs the runtime's sink for model calls the system makes for itself.
//
// The seam lives in `agents/` and imports nothing, so compaction can report its
// spend without dragging the storage stack into that path. This is the other
// half: it turns a report into a usage event under the `system-call` source.

const log = createSubsystemLogger("gateway/usage-system-calls");

export function installSystemUsageRecording(): void {
  setSystemUsageSink((report) => {
    try {
      const routerTrace = isCliProxyRouterTrace(report.routerTrace)
        ? { authIndex: report.routerTrace.authIndex, requestId: report.routerTrace.requestId }
        : undefined;
      recordUsageEvent({
        source: "system-call",
        // The purpose is the subject: "compaction" reads as itself in the
        // By Agent breakdown, where an opaque id would not.
        subjectId: report.purpose,
        model: report.model,
        ...(report.sessionKey ? { sessionKey: report.sessionKey } : {}),
        ...(report.accountProfileId ? { accountProfileId: report.accountProfileId } : {}),
        ...(routerTrace ? { routerTrace } : {}),
        ...(routerTrace && report.routerProvider?.trim() ? { routerProvider: report.routerProvider } : {}),
        tokens: {
          input: report.inputTokens,
          output: report.outputTokens,
          cacheRead: report.cacheReadTokens ?? 0,
          cacheWrite: report.cacheWriteTokens ?? 0,
          costUsd: report.costUsd ?? 0,
        },
      });
    } catch (err) {
      log.warn(`system usage accounting failed for ${report.purpose}: ${String(err)}`);
    }
  });
}
