/**
 * A-1125-28 (25 Nov 2026, from about 12:49): the Ops lead's own timer job rode from its callback's messages into every
 * turn they woke, out again in each of those turns' sends, and on through later system entries, until leads could not
 * message their own workers. The ruling (the Arc lead on Frank's rule of 24 Nov): a job's mark goes one hop. The turn
 * a job's message wakes is judged by it, but it is never passed on in that turn's sends, nor continued by a system
 * entry after it.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/session-origin.js")>();
  return {
    ...actual,
    readSessionOrigin: () => undefined,
    noticeOriginForSession: () => undefined,
    readSessionNoticeOrigin: () => undefined,
    readSessionLastTurnOrigin: () => undefined,
    readSessionScheduledJobs: () => ({}),
    readSessionLastTurnScheduledJobs: () => ({}),
  };
});
vi.mock("../sessions/turn-start-transcript.js", () => ({ readSessionTurnStartIsLatest: () => true }));
vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));
vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));
vi.mock("../sessions/root-session-key.js", () => ({ resolveRootSessionKey: (sessionKey: string) => sessionKey }));
vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

const { readTurnOrigin } = await import("./turn-origin.js");
const { recordSessionLastTurn, resetSessionLastTurnsForTests } =
  await import("./pi-embedded-runner/run/session-last-turn.js");
const { turnProvenanceStamp } = await import("../sessions/message-origin.js");
const { ownScheduledJobsOfRun } = await import("../sessions/input-provenance.js");
const { parentLineageOf } = await import("../cron/scheduled-lineage.js");
const { holdRunTurnOrigin, reportTurnFor, resetRunTurnOriginsForTest } = await import("./turn-origin.js");
const { narrowStatedOrigin } = await import("../sessions/message-origin.js");

const OPS_LEAD = "agent:ops-manager:subagent:a2a-lead";
const ARC_LEAD = "agent:arc-manager:subagent:a2a-lead";
const MAI = "agent:main:aa:operator-chat";
const OPS_TIMER = "c05df4da-3a95-486f-85f9-9f42527ac0f9";
const OPS_TIMER_MAKERS = { [OPS_TIMER]: { makerSessionKey: OPS_LEAD, timer: true as const } };

/** A teammate message from `from`, stamped with what its sending turn passes on. */
function message(from: string, stamp: ReturnType<typeof turnProvenanceStamp>) {
  return {
    inputProvenance: {
      kind: "inter_session" as const,
      sourceSessionKey: from,
      sourceTool: "teammate",
      ...stamp,
    },
  };
}

afterEach(() => {
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
});

describe("a scheduled job's mark goes one hop", () => {
  it("rides from the Ops lead's timer callback into the turn its message wakes, and no further (today's chain)", () => {
    // The Ops lead's timer callback: the job is its own.
    const callback = readTurnOrigin({
      sessionKey: OPS_LEAD,
      inputProvenance: {
        kind: "internal_system",
        sourceTool: "timer-callback",
        origin: "operator",
        scheduledJobs: [OPS_TIMER],
        scheduledJobMakers: OPS_TIMER_MAKERS,
      },
    });
    expect(callback.scheduledJobs).toEqual([OPS_TIMER]);
    expect(callback.receivedScheduledJobs).toBeUndefined();
    const toArcLead = turnProvenanceStamp(callback);
    expect(toArcLead.scheduledJobs).toEqual([OPS_TIMER]);

    // The Arc lead's turn that message wakes is judged by the job...
    const arcLead = readTurnOrigin({ sessionKey: ARC_LEAD, ...message(OPS_LEAD, toArcLead) });
    expect(arcLead.scheduledJobs).toEqual([OPS_TIMER]);
    expect(arcLead.scheduledJobMakers).toEqual(OPS_TIMER_MAKERS);
    expect(arcLead.receivedScheduledJobs).toEqual([OPS_TIMER]);

    // ...but nothing it sends carries it on, so Mai's turn the Arc lead's message wakes carries none.
    const toMai = turnProvenanceStamp(arcLead);
    expect(toMai.scheduledJobs).toBeUndefined();
    expect(toMai.scheduledJobMakers).toBeUndefined();
    const mai = readTurnOrigin({ sessionKey: MAI, ...message(ARC_LEAD, toMai) });
    expect(mai.scheduledJobs).toBeUndefined();
  });

  it("is never continued by a system entry after the turn that received it", () => {
    const woken = { sessionKey: ARC_LEAD, ...message(OPS_LEAD, turnProvenanceStamp(readOpsCallback())) };
    expect(readTurnOrigin(woken).scheduledJobs).toEqual([OPS_TIMER]);
    // The turn ran: what this process records of it is its own jobs only.
    recordSessionLastTurn(woken as never);
    const lockGrant = readTurnOrigin({
      sessionKey: ARC_LEAD,
      inputSystemEntry: { type: "lock-granted", text: "The lock is yours." },
    });
    expect(lockGrant.scheduledJobs).toBeUndefined();
  });

  it("keeps a turn's own jobs: a job's run and a timer's callback still carry theirs on", () => {
    const run = {
      inputProvenance: { kind: "internal_system" as const, sourceTool: "timer-callback", scheduledJobs: [OPS_TIMER] },
    };
    expect(ownScheduledJobsOfRun(run).scheduledJobs).toEqual([OPS_TIMER]);
    expect(ownScheduledJobsOfRun({ scheduledJobs: ["job-1"] }).scheduledJobs).toEqual(["job-1"]);
    // A message another session sent: its jobs are the sender's, never the run's own.
    expect(ownScheduledJobsOfRun(message(OPS_LEAD, { scheduledJobs: [OPS_TIMER] })).scheduledJobs).toBeUndefined();
  });
});

function readOpsCallback() {
  return readTurnOrigin({
    sessionKey: OPS_LEAD,
    inputProvenance: {
      kind: "internal_system",
      sourceTool: "timer-callback",
      origin: "operator",
      scheduledJobs: [OPS_TIMER],
      scheduledJobMakers: OPS_TIMER_MAKERS,
    },
  });
}

// The review of #282 (5d06abdb): three more places a turn's jobs travel on.
describe("what a woken turn makes or reports carries none of the jobs it only received", () => {
  const woken = () =>
    readTurnOrigin({ sessionKey: ARC_LEAD, ...message(OPS_LEAD, turnProvenanceStamp(readOpsCallback())) });

  // P2: a timer the woken turn sets would carry the received job at every callback, one hop later.
  it("gives a timer or job it sets no received job as a parent, and keeps its own", () => {
    expect(woken().scheduledJobs).toEqual([OPS_TIMER]);
    expect(parentLineageOf(woken())).toEqual({});
    expect(
      parentLineageOf({ scheduledJobs: ["own-job"], scheduledJobMakers: { "own-job": { writtenBy: "operator" } } }),
    ).toEqual({ parentJobs: ["own-job"], parentJobMakers: { "own-job": { writtenBy: "operator" } } });
  });

  // P3: a report on the woken turn's work goes to its parent.
  it("reports none of them to the session's parent", () => {
    const release = holdRunTurnOrigin("run-woken", woken(), ARC_LEAD);
    try {
      expect(reportTurnFor({ runId: "run-woken", sessionKey: ARC_LEAD }).scheduledJobs).toBeUndefined();
    } finally {
      release();
    }
  });

  // P3: a caller's stated origin narrowed by the held one keeps the received mark, so its stamp still drops them.
  it("keeps them received when a stated origin is narrowed by the held one", () => {
    const narrowed = narrowStatedOrigin({ origin: "operator", passedOn: false }, woken());
    expect(narrowed.scheduledJobs).toEqual([OPS_TIMER]);
    expect(turnProvenanceStamp(narrowed).scheduledJobs).toBeUndefined();
  });

  // The delta look of #282, P3: a stated origin cannot mark a held job received, which would drop it from the stamp.
  it("takes the received marks from the held origin only, never from the stated one", () => {
    const held = readOpsCallback();
    expect(held.receivedScheduledJobs).toBeUndefined();
    const stated = { origin: "operator" as const, passedOn: false, receivedScheduledJobs: [OPS_TIMER] };
    const narrowed = narrowStatedOrigin(stated, held);
    expect(narrowed.receivedScheduledJobs).toBeUndefined();
    expect(turnProvenanceStamp(narrowed).scheduledJobs).toEqual([OPS_TIMER]);
  });

  it("keeps receivedScheduledJobs populated when an incoming teammate message shares a maker stamp with the session's own lineage", () => {
    const OWN_TIMER = "own-timer-1";
    const INCOMING_TIMER = "incoming-timer-2";
    const SHARED_STAMP = { makerSessionKey: OPS_LEAD, timer: true as const };

    const origin = readTurnOrigin({
      sessionKey: ARC_LEAD,
      scheduledJobs: [OWN_TIMER],
      scheduledJobMakers: { [OWN_TIMER]: SHARED_STAMP },
      ...message(OPS_LEAD, {
        origin: "operator",
        scheduledJobs: [INCOMING_TIMER],
        scheduledJobMakers: { [INCOMING_TIMER]: SHARED_STAMP },
      }),
    });

    expect(origin.scheduledJobs).toEqual([OWN_TIMER, INCOMING_TIMER]);
    expect(origin.receivedScheduledJobs).toEqual([INCOMING_TIMER]);
    expect(turnProvenanceStamp(origin)).toMatchObject({
      scheduledJobs: [OWN_TIMER],
      scheduledJobMakers: { [OWN_TIMER]: SHARED_STAMP },
    });
  });
});
