import { ownRunFailureReason } from "../../gateway/run-failure-reason.js";
import { wrapExternalContent } from "../../security/external-content.js";
import { shortenOwnerFailureIn } from "../../sessions/owner-failure-text.js";
import { flowRunInputProvenance } from "../builds/maker-origin.js";
import { type FlowBuild, getFlowBuild } from "../builds/registry.js";
import type { FlowEvent, FlowRun } from "../lib/types.js";
import { appendRuntimeEvent, getRun, listEvents, newId } from "../store/runs.js";
import {
  maskCommandTextForResponse,
  maskFlowArtifactForResponse,
  maskFlowEventForResponse,
  maskFlowRunForResponse,
} from "./artifact-response-mask.js";
import { fenceSourceFor, flowRunOutsideSources } from "./email-run.js";
import {
  getFlowRuntimeHealingFallbackBackend,
  getFlowRuntimeHealingHost,
  type FlowRuntimeHealingHost,
  type FlowRuntimeHealingSubagentBackend,
} from "./healing-host.js";
import { takeCallerInputRefusal } from "./local-bridge.js";
import { extractLastAssistantText } from "./subagent-messages.js";

export interface RequestFlowRunHealingParams {
  runId: string;
  reason: string;
  error?: string;
  payload?: Record<string, unknown>;
}

/**
 * How long the outcome observer waits for the healing subagent before it
 * records that it stopped waiting. A healing analysis is a handful of tool
 * calls (25 s on mai), but a slow model or a queued lane can take minutes;
 * past this the trail says `healing_timed_out` -- outcome unknown -- rather
 * than guessing. The observer is off the caller's path, so the length costs
 * the flow nothing; what it costs is one open loopback socket per healing run
 * on installs without the in-process subagent runtime.
 */
export const HEALING_OUTCOME_TIMEOUT_MS = 15 * 60_000;

/** The vocabulary the healing prompt asks the subagent to answer with. */
export const HEALING_DECISIONS = [
  "no_change",
  "fix_artifact",
  "fix_flow_source",
  "notify_operator",
  "unsafe_to_fix",
] as const;
export type HealingDecision = (typeof HEALING_DECISIONS)[number];

/** Characters of the subagent's conclusion carried on the outcome event. */
const HEALING_SUMMARY_MAX_CHARS = 600;

type SubagentBackend = FlowRuntimeHealingSubagentBackend;

const healingRequests = new Set<string>();

/**
 * Ask the healing subagent to analyse a failed run, and record on the run's
 * trail both that it was asked and -- once it settles -- what it did (#479).
 *
 * Returns as soon as the work is handed over. The artifact runner awaits this
 * on its failure path, and a healing analysis can take minutes, so the outcome
 * is observed detached: `healing_completed` / `healing_failed` /
 * `healing_timed_out` land on the trail later, from {@link observeHealingOutcome}.
 * If the runtime restarts while the observer is waiting, the observer dies with
 * it and the trail keeps `healing_requested` with no successor -- exactly the
 * pre-#479 shape, and the one reading that still means "unknown".
 */
export async function requestFlowRunHealing(params: RequestFlowRunHealingParams): Promise<void> {
  const run = getRun(params.runId);
  if (!run) {
    return;
  }

  // Nothing registered the host, so there is no subagent to run a pass on and
  // no way to tell the operator. Say so on the run's own trail rather than
  // returning quietly: a healing request that silently does nothing reads
  // exactly like one that ran and found nothing to change.
  const host = getFlowRuntimeHealingHost();
  if (!host) {
    appendRuntimeEvent(
      run.id,
      "healing_unavailable",
      {
        reason: params.reason,
        error: params.error,
        message: "no flow runtime healing host is registered, so no healing pass was attempted",
      },
      "healing",
    );
    return;
  }

  // A caller-input refusal is not something healing can repair (#599): the flow
  // asked for something that does not exist, and no rewrite of the artifact
  // brings it back. Record the refusal and decline, so the trail says what
  // happened instead of showing a pass that could only restate the 422.
  const refusal = takeCallerInputRefusal(run.id);
  if (refusal) {
    appendRuntimeEvent(
      run.id,
      "runtime_refused",
      {
        reason: params.reason,
        error: refusal.error,
        message: refusal.message,
      },
      "healing",
    );
    // The operator is always told, and this is deliberately NOT the flow's
    // decision (#599). The Healing section governs what healing may REPAIR;
    // whether a person hears that the run stopped for good is a different
    // question, and the five-outcome vocabulary happens to bundle the two.
    // Reading the flow's prose to decide would need the classifier this
    // decline exists to avoid.
    //
    // Once per run: `takeCallerInputRefusal` deletes on read, and this is the
    // only reader.
    // The bridge's message is a fragment and does not end in a stop, so the
    // notice supplied its own sentence boundary and got "does not exist No
    // healing pass was run" in front of an operator. Ended here rather than
    // assumed: the message comes from an error the bridge classified, and
    // nothing promises how it is punctuated.
    const detail = /[.!?]$/.test(refusal.message.trim()) ? refusal.message.trim() : `${refusal.message.trim()}.`;
    await host.notifyOperator(
      `Flow run ${run.id} (${run.flowName}) stopped: ${refusal.error}. ` +
        `${detail} No healing pass was run -- this is a permanent ` +
        `caller-side condition and re-running the artifact will not change it.`,
    );
    return;
  }

  if (healingRequests.has(run.id)) {
    return;
  }
  healingRequests.add(run.id);

  try {
    const events = listEvents({ runId: run.id, limit: 300 });
    const artifactStarted = [...events].toReversed().find((event) => event.kind === "artifact_started");
    const artifactPayload = isPlainObject(artifactStarted?.payload) ? artifactStarted.payload : {};
    const buildId = typeof artifactPayload.buildId === "string" ? artifactPayload.buildId : null;
    const build = buildId ? getFlowBuild(buildId) : null;

    const event = appendRuntimeEvent(
      run.id,
      "healing_requested",
      {
        reason: params.reason,
        error: params.error ?? null,
        payload: params.payload ?? null,
        buildId,
        sourceHash: typeof artifactPayload.sourceHash === "string" ? artifactPayload.sourceHash : null,
      },
      "healing",
    );

    const message = buildHealingPrompt({
      reason: params.reason,
      error: params.error,
      payload: params.payload,
      run,
      build,
      events: events.slice(-80),
    });

    const request = {
      sessionKey: `flow-healing:${run.id}`,
      message,
      // `deliver: false` because the healing subagent's result is consumed
      // internally by the flow runtime -- there is no user-facing destination
      // to route to. The sessionKey here is a synthetic `flow-healing:<run>`
      // (not the `agent:<id>:<channel>:<rest>` shape), so the channel-from-
      // sessionKey extraction used by tools_load / handoff doesn't apply.
      // With deliver:true, Player One's outbound resolver throws "Channel is
      // required when multiple channels are configured" on installs with >1
      // channel plugin (e.g. mai with telegram + email).
      deliver: false,
      idempotencyKey: `flow-healing:${run.id}:${event.id}:${newId()}`,
      // The flow's own message, as its steps are (`flowRunInputProvenance`): the runtime's entry, so nobody watches the
      // turn (unattended, Use in Arc T-1206), with the maker's origin the runtime records for the run, which the
      // plugin door narrows to again (`narrowPluginStatedProvenance`).
      inputProvenance: flowRunInputProvenance(run, true),
    };
    // The last-resort backend, read from the slot rather than imported: the
    // loopback runtime client and its ~300-module tail are the runtime's, and
    // importing them here put every one of them on `player-one/plugin-sdk/player-one-flowdown`
    // for the sake of one fallback. Registered from the runtime's own boot.
    const fallback = getFlowRuntimeHealingFallbackBackend();
    let backend: SubagentBackend = host.createSubagentBackend();
    let started: { runId: string };
    try {
      started = await backend.run(request);
    } catch (err) {
      if (!fallback?.handles(err)) {
        await backend.close().catch(() => undefined);
        throw err;
      }
      await backend.close().catch(() => undefined);
      backend = await fallback.create();
      try {
        started = await backend.run(request);
      } catch (fallbackErr) {
        await backend.close().catch(() => undefined);
        throw fallbackErr;
      }
    }

    // Handed over. From here the backend belongs to the observer, which closes
    // it when the outcome has been recorded.
    void observeHealingOutcome(host, {
      backend,
      runId: run.id,
      agentRunId: started.runId,
      sessionKey: request.sessionKey,
      reason: params.reason,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      appendRuntimeEvent(
        params.runId,
        "healing_request_failed",
        {
          reason: params.reason,
          error: message,
        },
        "healing",
      );
    } catch {
      host.warn(`[flow-runtime] failed to record healing request failure: ${message}`);
    }
  }
}

/**
 * Wait for the healing subagent to settle and record the outcome on the run's
 * trail. Exactly one of `healing_completed`, `healing_failed` or
 * `healing_timed_out` follows a successful `healing_requested`:
 *
 * - completed: the run finished; the event carries the decision the subagent
 *   stated (from the prompt's own vocabulary; null when it did not state one --
 *   never invented) and the head of its conclusion.
 * - failed: the run died after handover (the canary case: a dead model profile
 *   228 ms in), or observing it threw; the event carries the error.
 * - timed_out: we stopped waiting after {@link HEALING_OUTCOME_TIMEOUT_MS}. The
 *   subagent may still finish; the trail says so rather than calling it failed.
 */
async function observeHealingOutcome(
  host: FlowRuntimeHealingHost,
  params: {
    backend: SubagentBackend;
    runId: string;
    agentRunId: string;
    sessionKey: string;
    reason: string;
  },
): Promise<void> {
  const startedAt = Date.now();
  const base = {
    reason: params.reason,
    agentRunId: params.agentRunId,
    sessionKey: params.sessionKey,
  };
  try {
    const waited = await params.backend.waitForRun({
      runId: params.agentRunId,
      timeoutMs: HEALING_OUTCOME_TIMEOUT_MS,
    });
    if (waited.status === "timeout") {
      appendRuntimeEvent(
        params.runId,
        "healing_timed_out",
        {
          ...base,
          timeoutMs: HEALING_OUTCOME_TIMEOUT_MS,
        },
        "healing",
      );
      return;
    }
    if (waited.status === "error") {
      appendRuntimeEvent(
        params.runId,
        "healing_failed",
        {
          ...base,
          error: ownRunFailureReason(params.agentRunId, waited.error) || "healing run failed",
          durationMs: Date.now() - startedAt,
        },
        "healing",
      );
      return;
    }
    const { messages } = await params.backend.getSessionMessages({
      sessionKey: params.sessionKey,
      limit: 30,
    });
    const text = extractLastAssistantText(messages);
    appendRuntimeEvent(
      params.runId,
      "healing_completed",
      {
        ...base,
        decision: parseHealingDecision(text),
        summary: summariseHealingText(text),
        durationMs: Date.now() - startedAt,
      },
      "healing",
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      appendRuntimeEvent(
        params.runId,
        "healing_failed",
        {
          ...base,
          error: message,
          stage: "observe",
          durationMs: Date.now() - startedAt,
        },
        "healing",
      );
    } catch {
      host.warn(`[flow-runtime] failed to record healing outcome for ${params.runId}: ${message}`);
    }
  } finally {
    await params.backend.close().catch(() => undefined);
  }
}

/**
 * The decision the subagent stated, if it stated one. Matches the prompt's
 * "decision: <value>" line leniently (markdown emphasis, a dash, an equals
 * sign) but only ever returns a value from {@link HEALING_DECISIONS}.
 */
export function parseHealingDecision(text: string): HealingDecision | null {
  const match =
    /\bdecision\b[^a-z_]{0,12}(no_change|fix_artifact|fix_flow_source|notify_operator|unsafe_to_fix)\b/i.exec(text);
  if (!match) {
    return null;
  }
  const value = match[1].toLowerCase();
  return (HEALING_DECISIONS as readonly string[]).includes(value) ? (value as HealingDecision) : null;
}

/** The head of the subagent's conclusion, whitespace-collapsed, or null for an empty reply. */
export function summariseHealingText(text: string): string | null {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return null;
  }
  return collapsed.length > HEALING_SUMMARY_MAX_CHARS
    ? `${collapsed.slice(0, HEALING_SUMMARY_MAX_CHARS - 1)}…`
    : collapsed;
}

function buildHealingPrompt(params: {
  reason: string;
  error?: string;
  payload?: Record<string, unknown>;
  run: FlowRun;
  build: FlowBuild | null;
  events: FlowEvent[];
}): string {
  const compileReport = params.build?.compileReport ?? null;
  const maskedRun = maskFlowRunForResponse(params.run);
  const maskedError = typeof params.error === "string" ? maskCommandTextForResponse(params.error) : null;
  const maskedPayload =
    isPlainObject(params.payload) && typeof params.payload.error === "string"
      ? { ...params.payload, error: maskCommandTextForResponse(params.payload.error) }
      : (params.payload ?? null);
  const failureJson = JSON.stringify(
    {
      reason: params.reason,
      error: maskedError,
      payload: maskedPayload,
    },
    null,
    2,
  );
  const runJson = JSON.stringify(
    {
      id: maskedRun.id,
      flowName: maskedRun.flowName,
      flowPath: maskedRun.flowPath,
      status: maskedRun.status,
      terminalReason: maskedRun.terminalReason ?? null,
      workspaceId: maskedRun.workspaceId,
      agentId: maskedRun.agentId,
      startedAt: maskedRun.startedAt,
      completedAt: maskedRun.completedAt,
      inputs: maskedRun.inputs,
      output: maskedRun.output ?? null,
    },
    null,
    2,
  );
  const eventsJson = JSON.stringify(
    params.events.map((rawEvent) => {
      const event = shortenOwnerFailureIn(maskFlowEventForResponse(rawEvent));
      return {
        ts: event.ts,
        kind: event.kind,
        payload: event.payload,
        triggeredBy: event.triggeredBy,
      };
    }),
    null,
    2,
  );
  // A run that carries an email's or a webhook's text: its failure, inputs, output and events can hold it, fenced as
  // untrusted.
  const sources = flowRunOutsideSources(params.run);
  const carried = (json: string) =>
    sources.length > 0
      ? wrapExternalContent(json, {
          source: fenceSourceFor(sources),
          sender: `flow:${params.run.flowName}`,
          includeWarning: false,
        })
      : json;
  return `Flowdown runtime healing analysis requested.

You are analysing a failed compiled Flowdown run. Decide whether a code/build fix is needed, whether the source FLOW.md needs clarification, whether the operator must be notified, or whether no change is required.

Do not make unsafe changes. Use the source flow's ## Healing policy, compile report, run events, and failure details to decide what is safe to repair automatically and what requires operator attention.

Return a concise recommendation with:
- decision: one of no_change, fix_artifact, fix_flow_source, notify_operator, unsafe_to_fix
- reason
- evidence from events
- proposed next action
- operator message if the operator should be warned

Failure:
${carried(failureJson)}

Run:
${carried(runJson)}

Build:
${JSON.stringify(
  params.build
    ? {
        id: params.build.id,
        flowPath: params.build.flowPath,
        sourceHash: params.build.sourceHash,
        artifact: maskFlowArtifactForResponse(params.build.artifact),
        compileReport,
        specHashes: params.build.specHashes,
        createdAt: params.build.createdAt,
      }
    : null,
  null,
  2,
)}

Recent events:
${carried(eventsJson)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
