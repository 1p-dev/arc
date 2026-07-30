// SDK race primitive — fire two racers (a human and an agent) for the SAME
// question, suspend on a single any_of wait over both, and on resume decode which
// one answered first. Human wins a tie.
//
// WHY THIS EXISTS: hand-assembled race code in generated artifacts kept getting
// the same three things wrong. This helper owns all three so the artifact only
// supplies the question + acts on the winner:
//   1. NEVER call rt.result after the race — that ends the run and orphans the
//      wait. fireRaceAndSuspend registers the wait and returns; the caller just
//      returns a plain value so the process exits 0 and the runner suspends.
//   2. PERSIST the race record (ref + both correlation ids) before suspending and
//      reload it on resume — so the winner can be mapped back.
//   3. READ the winner from rt.resumeEvent.event (the resume event is nested);
//      resolveRaceWinner unwraps it.
//
// Mirrors examples/race-asks (the reference) but as a reusable primitive. In test
// mode the asks are not fired externally; deterministic correlation ids let a
// scenario drive the resume against a known winner.

import { useState } from "./state.mjs";

const RACE_STATE_NS = "__race";
const PENDING_REF_KEY = "__race.pendingRef";

function isTestMode() {
  return process.env.FLOWDOWN_TEST_MODE === "1"
    || process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1"
    || process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
}

const testObservations = [];

function recordTestObservation(entry) {
  if (isTestMode()) testObservations.push(entry);
}

/**
 * Fire a human racer and an agent racer for the same question and suspend on a
 * single any_of wait over both correlations.
 *
 * After calling this, the artifact MUST return WITHOUT calling rt.result (return
 * a plain value) so the run suspends on the wait and resumes when a racer answers.
 *
 * @param rt                      the runtime
 * @param opts.ref                stable id used to derive correlation ids + persist the record
 * @param opts.step               owner step used by both asks and their smoke keys
 * @param opts.schema             shared JSON schema both racers answer
 * @param opts.skills             skills threaded to both asks (optional)
 * @param opts.human.target       AskHumanTarget for the human racer
 * @param opts.human.goal         prompt for the human ask
 * @param opts.human.subject      email subject for the human ask (optional)
 * @param opts.human.timeoutMs    hard timeout for the human ask
 * @param opts.agent.agentId      optional named agent; omit for passthrough
 * @param opts.agent.conversationId stable conversation id for the agent racer
 * @param opts.agent.prompt       prompt for the agent ask
 * @param opts.agent.timeoutMs    hard timeout for the agent ask
 * @returns { ref, humanCorrelationId, agentCorrelationId }
 */
export async function fireRaceAndSuspend(rt, opts = {}) {
  const ref = String(opts.ref);
  const humanCorrelationId = `${ref}:human`;
  const agentCorrelationId = `${ref}:agent`;
  const step = String(opts.step ?? "triage");
  const agentConversationId = String(opts.agent.conversationId ?? "race");
  const humanSmokeKey = `ask_human:step=${step}`;
  const agentSmokeKey = `call_agent:conversation=${agentConversationId}:step=${step}`;
  const schema = opts.schema;

  recordTestObservation({
    kind: "fire",
    racer: "human",
    correlationId: humanCorrelationId,
    goal: opts.human.goal,
    ownerStep: step,
    smokeKey: humanSmokeKey,
  });
  recordTestObservation({
    kind: "fire",
    racer: "agent",
    correlationId: agentCorrelationId,
    goal: opts.agent.prompt,
    conversationId: agentConversationId,
    ownerStep: step,
    smokeKey: agentSmokeKey,
  });

  // Scenario unit tests skip the real asks (deterministic correlation ids drive a
  // synthetic resume). The BUILD acceptance smoke (FLOWDOWN_ACCEPTANCE_SMOKE=1)
  // does NOT skip — it really fires both racers so the build exercises the real
  // race suspend→resume (sends suppressed by the runtime in smoke).
  const acceptanceSmoke = process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1";
  if (!isTestMode() || acceptanceSmoke) {
    // rt.askHuman / rt.askAgent both return { correlationId } WITHOUT awaiting —
    // that is what lets us fire both before registering the any_of wait.
    await rt.askHuman({
      target: opts.human.target,
      goal: opts.human.goal,
      schema,
      ownerStep: step,
      skills: opts.skills,
      hardTimeoutMs: opts.human.timeoutMs,
      idempotencyKey: humanCorrelationId,
      metadata: {
        __rt: { smokeKey: humanSmokeKey },
        role: "human",
        correlationId: humanCorrelationId,
        ...(opts.human.subject ? { subject: opts.human.subject } : {}),
      },
    });
    await rt.askAgent({
      agent: opts.agent.agentId,
      prompt: opts.agent.prompt,
      schema,
      skills: opts.skills,
      hardTimeoutMs: opts.agent.timeoutMs,
      idempotencyKey: agentCorrelationId,
      metadata: {
        __rt: { smokeKey: agentSmokeKey },
        conversationId: agentConversationId,
        step,
        role: "agent",
        correlationId: agentCorrelationId,
      },
    });
  }

  // Persist the race record so resolveRaceWinner can map the winning correlation
  // back to human/agent on resume.
  const store = useState(rt, RACE_STATE_NS);
  store.save(ref, { ref, humanCorrelationId, agentCorrelationId, firedAt: new Date().toISOString() });
  await rt.state.set({ key: PENDING_REF_KEY, value: ref });

  // Register the any_of wait and suspend. Do NOT call rt.result after this.
  recordTestObservation({
    kind: "await",
    ref,
    matchers: [humanCorrelationId, agentCorrelationId],
  });
  await rt.awaitMatch({
    match: {
      kind: "any_of",
      matchers: [
        { kind: "correlation", id: humanCorrelationId },
        { kind: "correlation", id: agentCorrelationId },
      ],
    },
  });

  return { ref, humanCorrelationId, agentCorrelationId };
}

/**
 * On resume, decode which racer answered first. Reads the persisted race record
 * and unwraps the resume event (rt.resumeEvent.event). Human wins a tie.
 *
 * @returns { ref, winner: "human"|"agent"|"timeout"|"unknown", correlationId, payload, record }
 */
export async function resolveRaceWinner(rt) {
  const ref = (await rt.state.get({ key: PENDING_REF_KEY }))?.value ?? null;
  const store = useState(rt, RACE_STATE_NS);
  const record = ref ? store.load(ref) : null;

  // The resume event is nested under rt.resumeEvent.event; fall back gracefully.
  const event = rt.resumeEvent?.event ?? rt.resumeEvent ?? rt.input?.event ?? {};
  const winningId = event.correlationId ?? event.payload?.correlationId ?? event.id ?? null;
  const kind = event.kind ?? event.type ?? event.payload?.kind ?? null;
  const payload = event.payload?.answer ?? event.payload?.result ?? event.answer ?? event.result ?? event.payload ?? {};

  if (kind === "ask.timeout" || kind === "timer.fired" || kind === "timeout") {
    return { ref, winner: "timeout", correlationId: null, payload, record };
  }
  if (!record) return { ref, winner: "unknown", correlationId: winningId, payload, record: null };
  if (winningId && winningId === record.humanCorrelationId) return { ref, winner: "human", correlationId: winningId, payload, record };
  if (winningId && winningId === record.agentCorrelationId) return { ref, winner: "agent", correlationId: winningId, payload, record };
  return { ref, winner: "unknown", correlationId: winningId, payload, record };
}

export const __test = {
  observe(filter = {}) {
    return testObservations.filter((entry) => {
      if (filter.kind && entry.kind !== filter.kind) return false;
      if (filter.racer && entry.racer !== filter.racer) return false;
      return true;
    });
  },
  reset() {
    testObservations.length = 0;
  },
};
