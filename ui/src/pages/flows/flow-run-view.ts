// One flow run's bar and words, from the Dashboard's model (run-rows.ts), so
// a run reads the same on the Flows pages as on the Dashboard.

import type { FlowRun } from "@flowdown/types.js";
import {
  liveRunFromCard,
  viewFinishedRun,
  viewLiveRun,
  type FinishedRun,
  type RunView,
} from "@/components/dashboard/run-rows";
import { fromFlowRun } from "@/lib/automations";
import { isLiveRun, runOutcome, runStartedBy, runWaitsForPerson, type FlowPendingAsk } from "./flow-model";

function ms(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** The bar and words for one run, from the Dashboard's model. */
export function viewFlowRun(run: FlowRun, asks: Map<string, FlowPendingAsk>, nowMs: number): RunView {
  const card = fromFlowRun(run);
  if (isLiveRun(run)) {
    const live = liveRunFromCard(
      runWaitsForPerson(run, asks) ? { ...card, stateKey: "needs_input" } : card,
    );
    if (live) {
      const view = viewLiveRun(live, nowMs);
      const question = asks.get(run.id)?.goal?.trim();
      return question ? { ...view, detail: question } : view;
    }
  }
  const finished: FinishedRun = {
    id: card.id,
    kind: "flow",
    title: card.title,
    href: card.href,
    outcome: runOutcome(run),
    endedAtMs: ms(run.completedAt) ?? ms(run.updatedAt) ?? 0,
    durationMs: card.runtimeMs,
    result: run.terminalReason || undefined,
    progress: card.progress,
  };
  return viewFinishedRun(finished);
}

/** A run's name in a list of one flow's runs: how it started, and its short code. */
export function runTitleForFlowPage(run: FlowRun): string {
  return run.runCode ? `${runStartedBy(run)} · ${run.runCode}` : runStartedBy(run);
}
