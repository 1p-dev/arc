// Flow runs in the Dashboard's rows. The Runs tab, a flow's Runs tab and its
// overview draw every run with the Dashboard's `RunRow` over the Dashboard's
// progress model, so a run reads the same in both places.

import type { FlowRun } from "@flowdown/types.js";
import { RunRow } from "@/components/dashboard/RunTable";
import { formatRelative, formatRuntime } from "@/lib/automations";
import { useAgentsMonitor } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { isAcceptanceRun, isLiveRun, type FlowPendingAsk } from "./flow-model";
import { viewFlowRun } from "./flow-run-view";
import { useRowClock } from "./useRowClock";
import { flowRunHref } from "./flow-links";

function ms(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function clockTime(msValue: number): string {
  return new Date(msValue).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function FlowRunRows({
  runs,
  asks,
  titleOf,
  onStop,
  stoppingRunId,
}: {
  runs: FlowRun[];
  asks: Map<string, FlowPendingAsk>;
  /** The row's name: the flow's for a list of every flow, how it started for one flow's runs. */
  titleOf: (run: FlowRun) => string;
  /** Live rows get a stop button that calls this (the caller confirms). */
  onStop?: (run: FlowRun) => void;
  stoppingRunId?: string | null;
}) {
  const { data: agentsData } = useAgentsMonitor();
  const agents = new Map<string, AgentEntry>((agentsData?.agents ?? []).map((agent) => [agent.id, agent]));
  const now = useRowClock(runs.some(isLiveRun));
  return (
    <>
      {runs.map((run) => {
        const live = isLiveRun(run);
        const startedAt = ms(run.startedAt);
        const endedAt = ms(run.completedAt);
        const view = viewFlowRun(run, asks, now);
        const title = titleOf(run);
        return (
          <RunRow
            key={run.id}
            kind="flow"
            title={title}
            href={flowRunHref(run.id)}
            agentId={run.agentId || undefined}
            agent={run.agentId ? agents.get(run.agentId) : undefined}
            view={isAcceptanceRun(run) && !view.detail ? { ...view, detail: "Acceptance test" } : view}
            time={startedAt == null
              ? "–"
              : formatRuntime(Math.max(0, (live ? now : endedAt ?? now) - startedAt))}
            when={live
              ? (startedAt == null ? "" : formatRelative(startedAt, now))
              : endedAt == null ? "" : formatRelative(endedAt, now)}
            whenTitle={live
              ? (startedAt == null ? undefined : clockTime(startedAt))
              : endedAt == null ? undefined : clockTime(endedAt)}
            onStop={live && onStop ? () => onStop(run) : undefined}
            stopping={stoppingRunId === run.id}
          />
        );
      })}
    </>
  );
}
