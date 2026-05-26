// Conductor backbone — the spawned llm-stepped runtime (Phase 2, Option A).
//
// llm-stepped's "real backbone": the driving agent does the work of each step in its
// own session; this spawned artifact owns the CONTROL LOOP + durable position and
// keeps the agent in sync. It is the step-coordination twin of the concierge backbone
// (which coordinates a conversation) and is built the same way — same runtime verbs,
// same suspend/resume, same useState.
//
// The gateway PARSES the FLOW.md once at spawn and passes the parsed `steps`
// (FlowStep[]) in `rt.input`, so the artifact vendors only the stepping logic
// (`flowdown-runtime/stepper`), not the parser.
//
// The loop:
//   rt.reason "direct" (action "start") {driverSessionKey, flowName, steps, inputs}
//     -> persist position at step 0, INJECT step 0 into the driver's session via a
//        session-target askHuman, await its correlation, suspend.
//   rt.reason "resume"  (the driver reported via flow_step, completing the ask)
//     -> record the outcome, resolveNextIndex (honouring branch/STOP/RETURN/GOTO),
//        then either rt.result (terminal) or INJECT the next step + await + suspend.
//
// Injection is full on first reach, a terse "do step <heading>" on a tight re-loop,
// and full again once stale — the same anti-drift model the inline flow_step uses.
//
// Imports are bare specifiers — the runtime is vendored into the flow dir at build.
import { FlowdownRuntime } from "flowdown-runtime";
import { runArtifact } from "flowdown-runtime/helpers";
import { useState } from "flowdown-runtime/state";
import { resolveNextIndex, escalationFor, buildBranchMap } from "flowdown-runtime/stepper";

// The driver answers in its own words via flow_step; we don't constrain the schema.
const FREEFORM = { type: "object", additionalProperties: true };
// One conductor process-group per flow run (the runtime's app-data dir is per-run), so
// the position lives under a single key; the resumed process loads it from disk.
const STATE_KEY = "run";
// Re-inject a step in FULL again once this many steps have passed since it was last
// shown full, or this much wall-clock — otherwise a tight re-loop gets a terse pointer.
const RESHOW_AFTER_STEPS = 3;
const RESHOW_AFTER_MS = 2 * 60_000;

export const main = async (rtOverride) => {
  const rt = rtOverride ?? FlowdownRuntime.fromEnv();
  try {
    if (rt.reason === "resume") return handleResume(rt);
    return handleStart(rt);
  } catch (err) {
    await rt.error?.("conductor_failed", { error: String(err?.message ?? err), stack: err?.stack });
    return rt.result({ data: { ok: false, code: "flow_error", reason: String(err?.message ?? err) } });
  }
};

// --- start: load the flow + inject step 1 -------------------------------------

const handleStart = async (rt) => {
  const input = rt.input ?? {};
  const driverSessionKey = requireStr(input.driverSessionKey, "driverSessionKey");
  const flowName = String(input.flowName ?? "flow");
  const steps = Array.isArray(input.steps) ? input.steps : [];
  if (steps.length === 0) return rt.result({ data: { ok: false, code: "empty_flow" } });

  const store = useState(rt, "conductor");
  const run = {
    ref: STATE_KEY,
    runId: rt.runId,         // surfaces in the injected briefing so an autonomous driver can quote it back in flow_step calls
    flowName,
    driverSessionKey,
    inputs: input.inputs ?? {},
    steps,                  // persisted so the resumed process has them (resume gives no rt.input)
    currentStepIndex: 0,
    stepResults: {},
    stepShows: {},
    turn: 0,
    asks: {},
    status: "running",
    createdAt: nowIso(),
  };
  store.save(STATE_KEY, run);
  await rt.info?.("conductor_start", { flowName, steps: steps.length, driverSessionKey });

  await injectStep(rt, store, run, steps);
  // Plain object (never rt.result) so the run stays non-terminal/suspended.
  return { ok: true, suspended: true, step: steps[0]?.name };
};

// --- resume: the driver reported a step outcome -------------------------------

const handleResume = async (rt) => {
  const store = useState(rt, "conductor");
  const ev = rt.resumeEvent ?? {};
  const correlationId = ev.matchedAwait?.id ?? ev.matchedAwait?.correlationId ?? ev.correlationId ?? null;
  const payload = extractPayload(ev);

  const run = store.load(STATE_KEY);
  if (!run || !(correlationId && run.asks[correlationId])) {
    await rt.error?.("conductor_resume_unmatched", { correlationId });
    return rt.result({ data: { ok: false, code: "resume_unmatched", correlationId } });
  }
  const steps = run.steps ?? [];
  const currentStep = steps[run.currentStepIndex];
  if (!currentStep) return rt.result({ data: { ok: false, code: "lost_position", ref: run.ref } });

  // A correlation await also fires on ask.timeout — not every resume is a report.
  const evType = String((ev.event ?? ev)?.type ?? "");
  if (/timeout|timed_out/i.test(evType)) {
    await rt.info?.("conductor_step_timeout", { ref: run.ref, step: currentStep.name, correlationId });
    return { ok: true, suspended: true, ref: run.ref, waiting: currentStep.name };
  }

  const result = payload?.result ?? payload?.text ?? payload ?? null;
  const branchId = typeof payload?.branchId === "string" ? payload.branchId : undefined;
  const action = String(payload?.action ?? "complete");
  run.stepResults[currentStep.name] = result;
  delete run.asks[correlationId];

  if (action === "fail") {
    await rt.error?.("conductor_step_failed", { ref: run.ref, step: currentStep.name, reason: String(payload?.reason ?? "") });
    run.status = "failed";
    store.save(run.ref, run);
    return rt.result({ data: { ok: false, code: "step_failed", step: currentStep.name, results: run.stepResults } });
  }
  if (action === "stop") { run.status = "stopped"; store.save(run.ref, run); return rt.result({ data: { ok: true, status: "stopped", results: run.stepResults } }); }
  if (action === "return") { run.status = "completed"; store.save(run.ref, run); return rt.result({ data: { ok: true, status: "completed", output: result, results: run.stepResults } }); }

  const next = resolveNextIndex(steps, run.currentStepIndex, currentStep, branchId);
  if (next === null || next === -2) { run.status = "completed"; store.save(run.ref, run); return rt.result({ data: { ok: true, status: "completed", results: run.stepResults } }); }
  if (next === -1) { run.status = "stopped"; store.save(run.ref, run); return rt.result({ data: { ok: true, status: "stopped", results: run.stepResults } }); }

  const nextStep = steps[next];
  const escalate = escalationFor(nextStep);
  if (escalate) {
    await rt.info?.("conductor_escalate", { ref: run.ref, step: nextStep.name, reason: escalate });
    return rt.result({ data: { ok: false, code: "escalate_to_state_machine", step: nextStep.name, reason: escalate } });
  }

  run.currentStepIndex = next;
  await injectStep(rt, store, run, steps);
  return { ok: true, suspended: true, ref: run.ref, step: nextStep.name };
};

// --- inject one step into the driver session + await the report ---------------

const injectStep = async (rt, store, run, steps) => {
  run.turn += 1;
  const step = steps[run.currentStepIndex];
  const message = buildBriefing(run, step, steps);
  const { correlationId } = await rt.askHuman({
    target: { kind: "session", sessionKey: run.driverSessionKey },
    // INJECT delivery: put the step straight into the driver session's transcript
    // (no channel). The driver reports via flow_step, which completes this ask.
    deliver: "inject",
    goal: message,
    schema: FREEFORM,
    idleTimeoutMs: 24 * 60 * 60 * 1000,
    hardTimeoutMs: 24 * 60 * 60 * 1000,
    metadata: { conductor: { ref: run.ref, step: step.name, index: run.currentStepIndex } },
  });
  run.asks[correlationId] = { step: step.name, index: run.currentStepIndex, at: nowIso() };
  store.save(run.ref, run);
  await rt.awaitMatch({ match: { kind: "correlation", id: correlationId } });
  await rt.info?.("conductor_injected", { ref: run.ref, step: step.name, correlationId });
};

// Full on first reach, terse on a tight re-loop, full again when stale.
const buildBriefing = (run, step, steps) => {
  const prior = run.stepShows[step.name];
  const stale = !prior
    || run.turn - prior.lastFullTurn >= RESHOW_AFTER_STEPS
    || Date.now() - prior.lastFullAt >= RESHOW_AFTER_MS;
  const total = steps.length;
  const n = run.currentStepIndex + 1;
  const branches = buildBranchMap(step);
  const branchLine = branches
    ? `\nBranches: ${branches.map((b) => `${b.id}=${b.kind}${b.condition ? ` (${b.condition})` : ""}`).join(", ")} — report the chosen branchId.`
    : "";
  if (stale) {
    run.stepShows[step.name] = { lastFullTurn: run.turn, lastFullAt: Date.now(), visits: (prior?.visits ?? 0) + 1 };
    return `Flow "${run.flowName}" — step ${n} of ${total}: **${step.name}**\n\n${step.body}${branchLine}\n\n` +
      `runId: \`${run.runId}\`. Do ONLY this step. When done, report with flow_step({action:"complete", runId:"${run.runId}", result}) ` +
      `(or "branch"/"fail"/"return"/"stop"). Lost the thread? flow_step({action:"whereami", runId:"${run.runId}"}).`;
  }
  run.stepShows[step.name] = { lastFullTurn: prior.lastFullTurn, lastFullAt: prior.lastFullAt, visits: prior.visits + 1 };
  return `Now do step ${n}/${total}: **${step.name}**${branchLine}\n(runId \`${run.runId}\`. You have the full step above; flow_step({action:"whereami", runId:"${run.runId}"}) to re-show it.)`;
};

// --- helpers ------------------------------------------------------------------

const extractPayload = (ev) => {
  const e = ev?.event ?? ev;
  return e?.payload ?? ev?.payload ?? ev?.reply ?? null;
};

const requireStr = (v, name) => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${name} is required`);
  return v.trim();
};
const nowIso = () => new Date().toISOString();

// Run when spawned; importing for a unit test (VITEST set) does not auto-run.
if (!process.env.VITEST) runArtifact(main);
