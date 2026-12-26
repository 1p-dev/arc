/**
 * Running a build's acceptance smoke, including the v4 tape-reply path that
 * drives a suspended run to completion through the real reply path.
 *
 * A sibling of `build-gateway.ts`, split under rule 10: every declaration is
 * exported here, and what is INTERNAL to the build runtime is internal by
 * being absent from that entry point's surface rather than by a keyword.
 */

/**
 * Compiling, accepting and smoke-testing a Flowdown build.
 *
 * The 75 api-free declarations of `plugin/src/flowRuntimeGateway.ts`, moved
 * verbatim under rule 10's two controls (coverage: every non-blank line lands
 * in exactly one module; identity: each body re-derived from the original's
 * line ranges and compared). What stayed is the 31 that reach
 * `PlayerOnePluginApi` -- `registerFlowRuntimeGateway`, the handler map it
 * installs, `injectMessageIntoSession`, `callAgent` -- which wait on the boot
 * wiring's retirement.
 *
 * The boundary is DIRECT api use, not reachability. A pure helper an api
 * function happens to call is still pure, and the whole reachable set would
 * have stranded 1,700 lines. This only became true when `_gatewayApi` died in
 * the previous series: one module-level handle, used for one call, pinned all
 * of this to the plugin.
 *
 * The credential executor moved as a unit -- variable, setter and reader --
 * because a setter split from its reader is two variables and an executor that
 * is silently unavailable. It is on a process-wide slot for the same reason
 * every other crossing registry in this chunk is: the loader evaluates runtime
 * modules a second time, and the plugin's boot writes through the seam.
 */
import { randomUUID } from "crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DEFAULT_PROJECT_ID } from "../../projects/store.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import {
  type AcceptanceSmokeCase,
  type AcceptanceSmokeResult,
  type AcceptanceSmokeRunResult,
  buildAcceptanceAgentFixtureEnvironment,
  resolveAcceptanceRuntimeFixtures,
  summariseAcceptanceResult,
} from "../builds/acceptance.js";
import { type FlowArtifactSpec } from "../builds/artifact-spec.js";
import { type FlowRun, type FlowShape } from "../lib/types.js";
import { getRun, listEvents } from "../store/runs.js";
import { maskCommandTextForResponse } from "./artifact-response-mask.js";
import {
  cleanupFlowdownAcceptanceAppData,
  FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV,
  FLOWDOWN_VAULT_BINDINGS_ENV,
  type FlowVaultBindingDefinition,
  parseFlowVaultBindingDefinitions,
  startArtifactRun,
  stopArtifactRun,
} from "./artifact-runner.js";
import { completeAskWithReply } from "./ask-reply.js";
import { TERMINAL_STATUSES, isPlainObject, throwAcceptanceAgentFixtureFailure } from "./build-shared.js";
import { listAsks } from "./pending-asks.js";
import { readEntryPointFromManifest } from "./recipient-gate.js";
import { listOpenWaits } from "./run-waits.js";

export function validateBuildAcceptanceInputs(params: {
  artifact: FlowArtifactSpec;
  smokeCases: AcceptanceSmokeCase[];
}): void {
  const errors: string[] = [];

  if (params.smokeCases.length === 0) {
    errors.push("at least one normalised smoke case is required for build acceptance.");
  }

  if (!params.artifact || typeof params.artifact.command !== "string" || !params.artifact.command.trim()) {
    errors.push("artifact.command is required and must be a non-empty string.");
  }
  if (!Array.isArray(params.artifact?.args)) {
    errors.push("artifact.args is required and must be an array.");
  }

  // Every channel-message fixture MUST have envelope fields inside
  // payload.message — the canonical shape buildChannelMessageTriggerInput
  // emits at fire time. Check the normalised start input so this covers both
  // smokeRuns[].trigger and legacy for:"trigger:..." tape entries.
  for (const smokeCase of params.smokeCases) {
    const trigger = isPlainObject(smokeCase.input.trigger) ? smokeCase.input.trigger : null;
    const declaration = trigger && isPlainObject(trigger.declaration) ? trigger.declaration : null;
    if (declaration?.eventType !== "channel.message") {
      continue;
    }
    const payload = isPlainObject(smokeCase.input.payload) ? smokeCase.input.payload : null;
    const message = payload && isPlainObject(payload.message) ? payload.message : null;
    if (!message) {
      errors.push(
        `smoke case "${smokeCase.name}" is missing payload.message — channel-message triggers receive the inbound at payload.message.{channel,accountId,senderId,messageType,text,...}.`,
      );
      continue;
    }
    const missing = ["channel", "accountId", "senderId", "messageType"].filter(
      (key) => typeof message[key] !== "string",
    );
    if (missing.length > 0) {
      const topLevelHas = missing.filter((key) => typeof payload?.[key] === "string");
      const hint =
        topLevelHas.length > 0
          ? ` — those fields exist at payload.* top-level but the artifact's validator reads payload.message.*. The runtime canonicalises real inbound via buildChannelMessageTriggerInput which puts them at payload.message.*.`
          : "";
      errors.push(
        `smoke case "${smokeCase.name}" payload.message is missing envelope fields: ${missing.join(", ")}${hint}`,
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(`Flowdown build acceptance failed:\n- ${errors.join("\n- ")}`);
  }
}

export interface RunAcceptanceSmokeParams {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  artifact: FlowArtifactSpec;
  shape?: FlowShape;
  invocationReason?: "trigger" | "direct";
  smokeInput: Record<string, unknown>;
  smokeTape?: unknown[] | null;
  requireAgentFixtures?: boolean;
  expectedResultCode?: string | null;
  acceptanceAttemptId?: string;
  smokeTimeoutMs?: number;
  /** The build admission's maker origin, so owner builds stay unrestricted during smoke. */
  makerOrigin?: MessageOrigin | null;
}

export async function runAcceptanceSmoke(params: RunAcceptanceSmokeParams): Promise<AcceptanceSmokeRunResult> {
  const acceptanceAttemptId = params.acceptanceAttemptId ?? randomUUID();
  try {
    return await runAcceptanceSmokeAttempt({
      ...params,
      acceptanceAttemptId,
    });
  } finally {
    if (!params.acceptanceAttemptId) {
      cleanupFlowdownAcceptanceAppData({
        workspaceId: params.workspaceId,
        flowName: params.flowName,
        acceptanceAttemptId,
      });
    }
  }
}

export async function runAcceptanceSmokeAttempt(
  params: RunAcceptanceSmokeParams & { acceptanceAttemptId: string },
): Promise<AcceptanceSmokeRunResult> {
  const timeoutMs = clampSmokeTimeoutMs(params.smokeTimeoutMs);
  const agentFixtureEnvironment = buildAcceptanceAgentFixtureEnvironment({
    tape: params.smokeTape,
    required: params.requireAgentFixtures === true,
  });
  // Compatibility mode: a legacy top-level smokeTape may prove only that the
  // artifact reached a suspension. Modern smokeRuns must finish every case and
  // save a terminal semantic result.
  // ask_*/await on its trigger invocation and exit-0-with-open-waits
  // ("suspended"). Full in-process tape replay is the longer-term goal
  // (SURFACE.md § 9); this bridge accepts "suspended" as proof that the
  // artifact's state machine started cleanly. Trigger-only flows that
  // call rt.result without suspending end up "completed" — also accepted.
  const v4Mode = Array.isArray(params.smokeTape);
  const modernMode = params.requireAgentFixtures === true;
  const ownerSmoke = params.makerOrigin === "operator";
  let run: FlowRun;
  try {
    run = await startArtifactRun({
      workspaceId: params.workspaceId,
      flowName: params.flowName,
      projectId: DEFAULT_PROJECT_ID,
      flowPath: params.flowPath,
      artifact: {
        ...params.artifact,
        env: {
          ...params.artifact.env,
          FLOWDOWN_TEST_MODE: "1",
          FLOWDOWN_ACCEPTANCE_SMOKE: "1",
          FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS: "1",
          [FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV]: params.acceptanceAttemptId,
          ...agentFixtureEnvironment,
        },
      },
      shape: params.shape,
      input: params.smokeInput,
      agentId: "passthrough",
      triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
      invocationReason: params.invocationReason ?? "trigger",
      starterOrigin: ownerSmoke ? "operator" : null,
      runtimeGrant: {
        enforceAskAgentGrant: !ownerSmoke,
      },
    });
  } catch (err) {
    throw new Error(maskCommandTextForResponse(err instanceof Error ? err.message : String(err)), { cause: err });
  }
  try {
    return await verifyAcceptanceSmokeRun(params, run, { timeoutMs, v4Mode, modernMode });
  } catch (error) {
    await stopAbandonedAcceptanceRun(run.id);
    throw withGrantRefusal(run.id, error);
  }
}

/**
 * The first call this run's grant refused, as the bridge recorded it (#919).
 * A refused agent call usually kills the artifact, so the run ends `exit_1`;
 * the refusal is the part that says what to change.
 */
function grantRefusalMessage(events: Array<{ kind: string; payload: unknown }>): string | null {
  for (const event of events) {
    if (event.kind !== "runtime_grant_refused" || !isPlainObject(event.payload)) {
      continue;
    }
    const message = event.payload.message;
    if (typeof message === "string" && message.trim()) {
      return message.trim();
    }
  }
  return null;
}

/**
 * Name the grant refusal in a failure that does not already, whichever check
 * the refusal tripped: an artifact that caught the 403 may still fail on its
 * result or its business code rather than on its exit.
 */
function withGrantRefusal(runId: string, error: unknown): unknown {
  if (!(error instanceof Error)) {
    return error;
  }
  let refusal: string | null = null;
  try {
    refusal = grantRefusalMessage(listEvents({ runId, kinds: ["runtime_grant_refused"], limit: 10 }));
  } catch {
    return error;
  }
  if (!refusal || error.message.includes(refusal)) {
    return error;
  }
  return new Error(`${error.message} The runtime refused a call during this run: ${refusal}`, { cause: error });
}

/**
 * A smoke that gave up (it timed out, or a check failed) leaves its run behind,
 * often suspended on a wait nothing will ever satisfy, and anything still
 * working for that run with it: an ask_flow fixture delivery polls until the
 * parent suspends or ends, which could be the ask's 24 h default (#891). Stop
 * the run, so it ends and its work stops with it. Best effort: the smoke's own
 * error is the one to report.
 */
async function stopAbandonedAcceptanceRun(runId: string): Promise<void> {
  try {
    const run = getRun(runId);
    if (run && !TERMINAL_STATUSES.has(run.status)) {
      await stopArtifactRun(runId, "acceptance_smoke_ended");
    }
  } catch {
    // the smoke's own failure is what the caller reports
  }
}

async function verifyAcceptanceSmokeRun(
  params: RunAcceptanceSmokeParams & { acceptanceAttemptId: string },
  run: FlowRun,
  mode: { timeoutMs: number; v4Mode: boolean; modernMode: boolean },
): Promise<AcceptanceSmokeRunResult> {
  const { timeoutMs, v4Mode, modernMode } = mode;
  let final = await waitForTerminalRun(run.id, timeoutMs, { acceptSuspended: v4Mode });
  throwAcceptanceAgentFixtureFailure(run.id);

  const subFlowFixtures = resolveAcceptanceRuntimeFixtures(params.smokeTape).filter((fixture) =>
    fixture.marker.startsWith("ask_flow:"),
  );
  if (v4Mode && subFlowFixtures.length > 0) {
    final = await waitForAcceptanceFixtureProgress(
      run.id,
      timeoutMs,
      subFlowFixtures.map((fixture) => parseAcceptanceFlowFixtureMarker(fixture.marker)),
    );
    throwAcceptanceAgentFixtureFailure(run.id);
  }

  // Live-resume build check. If the smokeTape carries scripted replies, drive the
  // suspended run to COMPLETION through the real reply path (completeAskWithReply —
  // the same code a live inbound takes: schema-parse → ask.completed → resume) and
  // require it to finish. A broken suspend/resume/parse/decode then fails the build
  // instead of a live run. Opt-in + additive: tapes with no replies behave as
  // before (the older "suspended is proof it started" acceptance).
  const tapeReplies = extractTapeReplies(params.smokeTape);
  if (v4Mode && tapeReplies.length > 0) {
    // Track which asks we've answered by correlationId. Completing an ask wakes the
    // run ASYNCHRONOUSLY (publish ask.completed -> dispatcher resumes a fresh
    // artifact process), so right after completeAskWithReply the run is still in its
    // OLD "suspended" state for a beat. We must wait for genuine progress — the run
    // reaching a terminal state, or suspending on a NEW (unanswered) ask — not accept
    // that stale suspend (which used to make the check give up one tick before the
    // flow actually completed).
    const answered = new Set<string>();
    const isOpenHuman = (a: { kind?: string; status?: string; correlationId: string }) =>
      a.kind === "human" &&
      !["completed", "timed_out", "cancelled", "failed"].includes(String(a.status)) &&
      !answered.has(a.correlationId);
    let guard = 0;
    while (!TERMINAL_STATUSES.has(final.status) && guard++ < 16) {
      const open = listAsks({ ownerRunId: run.id }).filter(isOpenHuman);
      if (open.length === 0) {
        break;
      } // suspended on a timer/webhook, not a human ask
      let delivered = 0;
      for (const ask of open) {
        const reply = matchTapeReply(tapeReplies, ask);
        if (reply == null) {
          continue;
        }
        await completeAskWithReply(
          {
            correlationId: ask.correlationId,
            ownerRunId: ask.ownerRunId,
            ownerStep: ask.ownerStep,
            metadata: ask.metadata,
            schema: ask.schema,
          },
          reply,
        );
        answered.add(ask.correlationId);
        delivered++;
      }
      if (delivered === 0) {
        throw new Error(
          "Flowdown live-resume check: the run suspended on ask(s) with no matching smokeTape reply, so the resume path is untested. " +
            `Add a tape entry { for, reply } for: ${open.map((a) => `"${(a.ownerStep ?? a.goal ?? a.correlationId).slice(0, 40)}"`).join(", ")}.`,
        );
      }
      final = await waitForResumeOrNextAsk(run.id, answered, timeoutMs);
      throwAcceptanceAgentFixtureFailure(run.id);
    }
    if (final.status !== "completed") {
      throw new Error(
        `Flowdown live-resume check: the flow did not complete after its replies (status=${final.status}). ` +
          "The suspend/resume path is broken — a real reply would not drive this flow to completion.",
      );
    }
  }

  const events = listEvents({ runId: run.id, limit: 10_000 });
  const okStatuses = v4Mode && !modernMode ? ["completed", "suspended"] : ["completed"];
  if (!okStatuses.includes(final.status)) {
    const lastError = events
      .slice()
      .toReversed()
      .find(
        (event) => event.kind === "runtime_log" || event.kind === "artifact_failed" || event.kind === "artifact_stderr",
      );
    const ended = final.terminalReason ?? final.status;
    const refusal = grantRefusalMessage(events);
    throw new Error(
      refusal
        ? `Flowdown acceptance smoke failed for run ${run.id}: ${refusal} (the run then ended ${ended})`
        : `Flowdown acceptance smoke failed for run ${run.id}: ${ended}${lastError ? ` (${JSON.stringify(lastError.payload)})` : ""}`,
    );
  }
  // A process can exit zero after saving a semantic failure. Inspect the durable
  // result for every acceptance mode, not only the live-resume branch.
  const resultEvents = listEvents({ runId: run.id, kinds: ["result_saved"], limit: 10_000 });
  const result = summariseAcceptanceResult(resultEvents, final.output);
  if (result.failureReason) {
    throw new Error(
      `Flowdown acceptance smoke failed for run ${run.id}: terminal result reported ${result.failureReason}.`,
    );
  }
  if (modernMode && (result.source === "none" || result.ok !== true)) {
    const detail =
      result.source === "none"
        ? "completed without saving a terminal result"
        : "saved a terminal result that did not explicitly report ok:true";
    throw new Error(`Flowdown acceptance smoke failed for run ${run.id}: the modern smoke case ${detail}.`);
  }
  if (params.expectedResultCode && result.code !== params.expectedResultCode) {
    throw new Error(
      `Flowdown acceptance smoke failed for run ${run.id}: business outcome mismatch; expected result code "${params.expectedResultCode}", received ${result.code ? `"${result.code}"` : "no code"}.`,
    );
  }
  return {
    status: "passed",
    runId: run.id,
    events: events.length,
    runtimeStatus: final.status,
    result,
  };
}

export async function runAcceptanceSmokeSuite(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  artifact: FlowArtifactSpec;
  shape?: FlowShape;
  directCallable?: boolean;
  cases: AcceptanceSmokeCase[];
  smokeTimeoutMs?: number;
  makerOrigin?: MessageOrigin | null;
}): Promise<AcceptanceSmokeResult> {
  if (params.cases.length === 0) {
    throw new Error("Flowdown build acceptance failed: no smoke cases were provided.");
  }
  const acceptanceAttemptId = randomUUID();
  try {
    const runs: AcceptanceSmokeResult["runs"] = [];
    for (const smokeCase of params.cases) {
      try {
        const run = await runAcceptanceSmoke({
          workspaceId: params.workspaceId,
          flowName: params.flowName,
          flowPath: params.flowPath,
          artifact: params.artifact,
          shape: params.shape,
          invocationReason:
            params.directCallable === true &&
            smokeCase.inputSource !== "trigger-fixture" &&
            smokeCase.inputSource !== "trigger-tape"
              ? "direct"
              : "trigger",
          smokeInput: smokeCase.input,
          smokeTape: smokeCase.tape,
          requireAgentFixtures: smokeCase.agentFixturesRequired === true,
          expectedResultCode: smokeCase.expectedResultCode,
          acceptanceAttemptId,
          smokeTimeoutMs: params.smokeTimeoutMs,
          makerOrigin: params.makerOrigin,
        });
        runs.push({
          ...run,
          caseIndex: smokeCase.index,
          caseName: smokeCase.name,
          inputSource: smokeCase.inputSource,
          ...(smokeCase.expectedResultCode ? { expectedResultCode: smokeCase.expectedResultCode } : {}),
        });
      } catch (error) {
        throw new Error(
          `Flowdown acceptance case ${smokeCase.index + 1} ("${smokeCase.name}") failed: ${(error as Error).message}`,
          { cause: error },
        );
      }
    }
    const primary = runs[0];
    return {
      status: "passed",
      runId: primary.runId,
      events: primary.events,
      runs,
    };
  } finally {
    cleanupFlowdownAcceptanceAppData({
      workspaceId: params.workspaceId,
      flowName: params.flowName,
      acceptanceAttemptId,
    });
  }
}

/** Pull `{ for?, reply }` entries out of a smokeTape — the scripted replies that
 *  drive the live-resume build check. Entries without a `reply` string are ignored
 *  (a normal trigger-payload tape), so the check is opt-in per flow. */
export function extractTapeReplies(tape: unknown): { for?: string; reply: string }[] {
  if (!Array.isArray(tape)) {
    return [];
  }
  const out: { for?: string; reply: string }[] = [];
  for (const e of tape) {
    if (e && typeof e === "object" && typeof (e as { reply?: unknown }).reply === "string") {
      const forVal = (e as { for?: unknown }).for;
      out.push({
        for: typeof forVal === "string" ? forVal : undefined,
        reply: (e as { reply: string }).reply,
      });
    }
  }
  return out;
}

/** Pick the scripted reply for an open ask: by `for` (matched against the ask's
 *  step or goal), else the first reply with no `for` (a single-ask flow). */
export function matchTapeReply(
  replies: { for?: string; reply: string }[],
  ask: { ownerStep?: string | null; goal?: string | null; correlationId: string },
): string | null {
  for (const r of replies) {
    if (!r.for) {
      continue;
    }
    const stepMarker = ask.ownerStep ? `ask_human:step=${ask.ownerStep}` : null;
    if (ask.ownerStep === r.for || stepMarker === r.for || (typeof ask.goal === "string" && ask.goal.includes(r.for))) {
      return r.reply;
    }
  }
  const wildcard = replies.find((r) => !r.for);
  return wildcard ? wildcard.reply : null;
}

/**
 * Wait for a resumed run to make real progress: return when it reaches a terminal
 * state, OR when it suspends on a NEW human ask we haven't answered yet (a
 * multi-ask flow). A bare "suspended" on an already-answered ask is NOT progress —
 * the resume just hasn't fired in this tick — so we keep polling. This closes the
 * race where completeAskWithReply wakes the run asynchronously and the check would
 * otherwise read the pre-resume "suspended" status and give up too early.
 */
export async function waitForResumeOrNextAsk(
  runId: string,
  answered: Set<string>,
  timeoutMs: number,
): Promise<FlowRun> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const run = getRun(runId);
    if (!run) {
      throw new Error(`flow run not found: ${runId}`);
    }
    if (TERMINAL_STATUSES.has(run.status)) {
      return run;
    }
    if (run.status === "suspended") {
      const openNew = listAsks({ ownerRunId: runId }).some(
        (a) =>
          a.kind === "human" &&
          !["completed", "timed_out", "cancelled", "failed"].includes(a.status) &&
          !answered.has(a.correlationId),
      );
      if (openNew) {
        return run;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Flowdown acceptance smoke timed out after ${timeoutMs}ms for run ${runId}.`);
}

/**
 * A sub-flow acceptance fixture is delivered only after the original
 * correlation wait exists. Do not accept that first suspension as success:
 * wait until the run reaches a terminal state or suspends again on a new wait.
 */
export async function waitForAcceptanceFixtureProgress(
  runId: string,
  timeoutMs: number,
  expectedFixtures: Array<{ flowName: string; step: string | null }>,
): Promise<FlowRun> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const run = getRun(runId);
    if (!run) {
      throw new Error(`flow run not found: ${runId}`);
    }
    const flowAsks = listAsks({ ownerRunId: runId }).filter((ask) => ask.kind === "flow");
    const matchedAsks = expectedFixtures.map((fixture) =>
      flowAsks.filter(
        (ask) =>
          isPlainObject(ask.target) &&
          ask.target.flowName === fixture.flowName &&
          (fixture.step === null || ask.ownerStep === fixture.step),
      ),
    );
    const everyFixtureCreated = matchedAsks.every((asks) => asks.length > 0);
    const everyFixtureSettled =
      everyFixtureCreated &&
      matchedAsks.every((asks) =>
        asks.some((ask) => ["completed", "timed_out", "cancelled", "failed"].includes(ask.status)),
      );
    if (TERMINAL_STATUSES.has(run.status)) {
      if (everyFixtureSettled) {
        return run;
      }
      throw new Error("Flowdown acceptance ended without creating and settling every declared ask_flow fixture.");
    }
    if (run.status === "suspended" && everyFixtureSettled) {
      const settledFlowIds = new Set(
        matchedAsks
          .flatMap((asks) => asks)
          .filter((ask) => ["completed", "timed_out", "cancelled", "failed"].includes(ask.status))
          .map((ask) => ask.correlationId),
      );
      const hasOpenFlowAsk = flowAsks.some(
        (ask) => !["completed", "timed_out", "cancelled", "failed"].includes(ask.status),
      );
      const openWaits = listOpenWaits({ runId, limit: 5_000 });
      const stillOnSettledFixture = openWaits.some((wait) =>
        Array.from(settledFlowIds).some((correlationId) => matcherContainsCorrelation(wait.matcher, correlationId)),
      );
      if (!hasOpenFlowAsk && openWaits.length > 0 && !stillOnSettledFixture) {
        return run;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Flowdown acceptance smoke timed out after ${timeoutMs}ms waiting for sub-flow fixture continuation for run ${runId}.`,
  );
}

export function parseAcceptanceFlowFixtureMarker(marker: string): {
  flowName: string;
  step: string | null;
} {
  const match = marker.match(/^ask_flow:flowName=([^:]+)(?::step=(.+))?$/u);
  if (!match?.[1]) {
    throw new Error(`Invalid Flowdown acceptance sub-flow fixture marker: ${marker}`);
  }
  return { flowName: match[1], step: match[2] ?? null };
}

export function matcherContainsCorrelation(matcher: unknown, correlationId: string): boolean {
  if (!isPlainObject(matcher)) {
    return false;
  }
  if (matcher.kind === "correlation") {
    return matcher.id === correlationId;
  }
  if (matcher.kind !== "any_of" || !Array.isArray(matcher.matchers)) {
    return false;
  }
  return matcher.matchers.some((child) => matcherContainsCorrelation(child, correlationId));
}

export async function waitForTerminalRun(
  runId: string,
  timeoutMs: number,
  opts: { acceptSuspended?: boolean } = {},
): Promise<FlowRun> {
  const acceptStatuses: Set<string> = opts.acceptSuspended
    ? new Set([...TERMINAL_STATUSES, "suspended"])
    : TERMINAL_STATUSES;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const run = getRun(runId);
    if (!run) {
      throw new Error(`flow run not found: ${runId}`);
    }
    if (acceptStatuses.has(run.status)) {
      return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Flowdown acceptance smoke timed out after ${timeoutMs}ms for run ${runId}.`);
}

export function clampSmokeTimeoutMs(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(1_000, Math.min(value, 120_000)) : 20_000;
}

export function resolveSmokeTimeoutMs(params: Record<string, unknown>): number | undefined {
  if (typeof params.smokeTimeoutMs === "number") {
    return params.smokeTimeoutMs;
  }
  const report = isPlainObject(params.compileReport) ? params.compileReport : null;
  const testMode = report && isPlainObject(report.testMode) ? report.testMode : null;
  const fromTestMode = testMode?.acceptanceSmokeTimeoutMs;
  if (typeof fromTestMode === "number") {
    return fromTestMode;
  }
  return undefined;
}

export function mergeCompileReportFromManifest(params: Record<string, unknown>): Record<string, unknown> | undefined {
  const fromCompileReport = isPlainObject(params.compileReport) ? { ...params.compileReport } : undefined;
  const merged: Record<string, unknown> = fromCompileReport ?? {};

  // The manifest is the contract accepted by this call. compileReport retains
  // historical analysis, but it must never override a promoted manifest field:
  // acceptance execution, trigger registration and later replay all read the
  // merged report. An empty top-level array/object is authoritative too.
  const promotedFields: Array<{
    key: string;
    accepts: (value: unknown) => boolean;
  }> = [
    { key: "triggerSubscriptions", accepts: Array.isArray },
    { key: "smokeInput", accepts: isPlainObject },
    { key: "smokeRuns", accepts: Array.isArray },
    { key: "smokeTape", accepts: Array.isArray },
    { key: "bindings", accepts: isPlainObject },
    { key: "entryPoint", accepts: isPlainObject },
    { key: "description", accepts: (value) => typeof value === "string" },
  ];

  const smokeFields = new Set(["smokeInput", "smokeRuns", "smokeTape"]);
  const hasTopLevelSmokeContract = promotedFields.some(
    ({ key, accepts }) => smokeFields.has(key) && accepts(params[key]),
  );
  if (hasTopLevelSmokeContract) {
    // smokeInput, smokeRuns and smokeTape are one logical contract. Remove any
    // stale nested alias that was not supplied at the top level, otherwise a
    // replay could execute a different case set from the one just accepted.
    for (const { key, accepts } of promotedFields) {
      if (smokeFields.has(key) && !accepts(params[key])) {
        delete merged[key];
      }
    }
  }

  for (const { key, accepts } of promotedFields) {
    if (accepts(params[key])) {
      merged[key] = params[key];
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function resolveEntryPointInputSchema(
  params: Record<string, unknown>,
  artifactCwd?: string,
): Record<string, unknown> | null {
  // Manifest top-level `entryPoint.inputSchema` is the canonical place.
  // Workers writing the manifest should emit it when the source FLOW.md
  // declared a `## Entry Point` section (the linter populates the schema
  // and stashes it on the parsed flow; the compiler reads it through).
  const ep = params.entryPoint;
  if (isPlainObject(ep) && isPlainObject(ep.inputSchema)) {
    return ep.inputSchema;
  }
  // Fallback: read the on-disk manifest.json in the flow dir. A REVISE that
  // edits business-logic and calls flow_build WITHOUT re-passing entryPoint
  // would otherwise lose the schema and fail the entry-point gate (a costly
  // retry — observed on the first real revise). Reading the existing manifest
  // makes "don't touch the manifest" deterministically preserve the entry
  // point, so a logic-only edit re-accepts in one pass.
  const artifact = isPlainObject(params.artifact) ? params.artifact : undefined;
  const cwd =
    artifactCwd?.trim() ||
    (artifact && typeof artifact.cwd === "string" && artifact.cwd.trim() ? artifact.cwd : undefined);
  const flowPath =
    typeof params.flowPath === "string"
      ? params.flowPath
      : typeof params.sourcePath === "string"
        ? params.sourcePath
        : undefined;
  const dir = cwd ?? (flowPath ? dirname(flowPath) : undefined);
  return dir ? readEntryPointFromManifest(dir) : null;
}

export function resolveFlowVaultBindings(
  params: Record<string, unknown>,
  artifact: FlowArtifactSpec | undefined,
): FlowVaultBindingDefinition[] {
  if (isPlainObject(params.bindings)) {
    return parseFlowVaultBindingDefinitions(params.bindings);
  }
  const directory =
    artifact?.cwd && isAbsolute(artifact.cwd)
      ? artifact.cwd
      : typeof params.flowPath === "string"
        ? dirname(params.flowPath)
        : undefined;
  if (!directory) {
    return [];
  }
  const manifestPath = join(directory, "manifest.json");
  if (!existsSync(manifestPath)) {
    return [];
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (cause) {
    throw new Error(`Flowdown manifest is invalid JSON: ${manifestPath}`, { cause });
  }
  const bindings = isPlainObject(manifest) && isPlainObject(manifest.bindings) ? manifest.bindings : undefined;
  return parseFlowVaultBindingDefinitions(bindings);
}

export function attachFlowVaultBindings(
  artifact: FlowArtifactSpec | undefined,
  definitions: FlowVaultBindingDefinition[],
): FlowArtifactSpec {
  if (!artifact) {
    throw new Error("artifact is required");
  }
  const env = { ...artifact.env };
  if (definitions.length > 0) {
    env[FLOWDOWN_VAULT_BINDINGS_ENV] = JSON.stringify(definitions);
  } else {
    delete env[FLOWDOWN_VAULT_BINDINGS_ENV];
  }
  return {
    ...artifact,
    env: Object.keys(env).length > 0 ? env : undefined,
  };
}
