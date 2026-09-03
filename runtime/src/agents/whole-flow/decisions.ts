/**
 * Structured capture of the candidate walk (PLAN.md W6).
 *
 * `logModelFallbackDecision` emits one record per decision with the fields that
 * matter already structured: `decision`, `candidateProvider`, `candidateModel`,
 * `reason`, `nextCandidate*`. It also emits a `consoleMessage` rendering of the
 * same facts.
 *
 * This module reads the structured fields and ignores `consoleMessage`
 * completely. That is a deliberate constraint rather than a convenience: a
 * scenario that asserts on the rendered sentence is pinned to today's wording,
 * and would fail for the wrong reason the moment somebody improves the phrasing.
 * The rendering is for humans reading logs; the record is for tests.
 *
 * When W4 moves classification behind the per-provider `ProviderResultClassifier`
 * interfaces, `reason` becomes the canonical enum rather than whatever today's
 * matcher families produce. Because scenarios already assert on `reason` and
 * never on prose, that migration should change this file and no scenario.
 */

import { registerLogTransport, type LogTransportRecord } from "../../logging/logger.js";

const DECISION_EVENT = "model_fallback_decision";

/** One decision, reduced to the facts a scenario is allowed to assert on. */
export interface CapturedDecision {
  decision: string;
  candidate: string;
  reason: string | null;
  /** `provider/model`, or the literal "none" when the walk has nowhere left. */
  next: string;
  status?: number;
  code?: string;
  attempt?: number;
  total?: number;
}

export interface DecisionCapture {
  /** Decisions in emission order, which is the order the walk took them. */
  decisions: CapturedDecision[];
  /** Unregister the transport. Always call this, including on failure. */
  stop: () => void;
}

function str(record: LogTransportRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function num(record: LogTransportRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" ? value : undefined;
}

/**
 * tslog nests the call's payload under a numeric key rather than spreading it
 * onto the record, and the exact shape has moved between versions. Rather than
 * pin a shape that can drift underneath us, find the object that declares
 * itself a decision by carrying our event marker.
 */
function findDecisionPayload(record: LogTransportRecord): LogTransportRecord | null {
  if (record.event === DECISION_EVENT) {
    return record;
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const candidate = value as LogTransportRecord;
      if (candidate.event === DECISION_EVENT) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * One transport for the whole process, registered lazily and never removed.
 *
 * This is not an optimisation, it is the fix for a real defect. Registering a
 * transport per scenario and unregistering it afterwards silently stops all
 * capture after the first scenario: transports bind to a logger instance, and
 * a transport registered later does not reliably reach the import-bound child
 * loggers that subsystems actually write through (`model-fallback-observation`
 * holds `createSubsystemLogger("model-fallback").child("decision")` from import
 * time).
 *
 * The symptom is badly misleading. The first scenario captures its walk
 * perfectly and every scenario afterwards captures nothing, while still
 * attempting the right candidates and serving the right result -- so it reads
 * as a runner bug, or as the platform not emitting decisions, rather than as a
 * test-harness lifetime bug. It was proved with a canary: a direct `warn()`
 * through an import-bound child logger is received in the first scenario and
 * not in any scenario after it, with the resolved level still `warn`.
 *
 * So: register once, keep it forever, and open and close collection windows
 * against it instead.
 */
let installed = false;
let sink: ((decision: CapturedDecision) => void) | null = null;

function ensureTransportInstalled(): void {
  if (installed) {
    return;
  }
  installed = true;
  registerLogTransport((record: LogTransportRecord) => {
    if (!sink) {
      return;
    }
    const payload = findDecisionPayload(record);
    if (!payload) {
      return;
    }

    const provider = str(payload, "candidateProvider");
    const model = str(payload, "candidateModel");
    const nextProvider = str(payload, "nextCandidateProvider");
    const nextModel = str(payload, "nextCandidateModel");

    sink({
      decision: str(payload, "decision") ?? "unknown",
      candidate: provider && model ? `${provider}/${model}` : (provider ?? model ?? "unknown"),
      reason: str(payload, "reason") ?? null,
      next: nextProvider && nextModel ? `${nextProvider}/${nextModel}` : "none",
      status: num(payload, "status"),
      code: str(payload, "code"),
      attempt: num(payload, "attempt"),
      total: num(payload, "total"),
    });
  });
}

/**
 * Open a collection window. Call `stop()` afterwards, unconditionally, so a
 * failing scenario cannot leak its window into the next one and make that
 * scenario's walk look longer than it was.
 */
export function captureDecisions(): DecisionCapture {
  ensureTransportInstalled();
  const decisions: CapturedDecision[] = [];
  sink = (decision) => decisions.push(decision);
  return {
    decisions,
    stop: () => {
      sink = null;
    },
  };
}

/** Render a captured walk for an assertion failure message. */
export function formatWalk(decisions: CapturedDecision[]): string {
  if (decisions.length === 0) {
    return "(no decisions emitted)";
  }
  return decisions
    .map((d, i) => `  ${i + 1}. ${d.decision} ${d.candidate} reason=${d.reason ?? "-"} next=${d.next}`)
    .join("\n");
}
