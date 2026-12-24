import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stampInputProvenanceOrigin } from "../sessions/input-provenance.js";
import { isInsideOrigin, MESSAGE_ORIGINS, type TurnOrigin, turnIsInside } from "../sessions/message-origin.js";

// A turn's origin is read once when its run starts and held for the run
// (`agents/turn-origin.ts`); the inside-turn rule and the device denial both
// read the one answer. Nothing later in the run, and no hop, changes it.

const rows = vi.hoisted(() => ({
  session: new Map<string, string>(),
  job: new Map<string, string>(),
  // The scheduled jobs a row records, and its last turn's origin and jobs (the review of lane G, G1 and G3).
  sessionJobs: new Map<string, string[]>(),
  lastTurn: new Map<string, { origin?: string; scheduledJobs?: string[] }>(),
  // The scheduled jobs of the turn that created a session's job.
  jobJobs: new Map<string, string[]>(),
  jobJobsThrow: false,
  throws: false,
}));

vi.mock("../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/session-origin.js")>();
  return {
    ...actual,
    readSessionOrigin: (sessionKey: string) => {
      if (rows.throws) {
        throw new Error("store unavailable");
      }
      return rows.session.get(sessionKey);
    },
    noticeOriginForSession: (sessionKey: string | undefined) => (sessionKey ? rows.session.get(sessionKey) : undefined),
    readSessionNoticeOrigin: (sessionKey: string | undefined) =>
      sessionKey ? rows.session.get(sessionKey) : undefined,
    readSessionLastTurnOrigin: (sessionKey: string) => rows.lastTurn.get(sessionKey)?.origin,
    readSessionScheduledJobs: (sessionKey: string) => ({ scheduledJobs: rows.sessionJobs.get(sessionKey) }),
    readSessionLastTurnScheduledJobs: (sessionKey: string) => ({
      scheduledJobs: rows.lastTurn.get(sessionKey)?.scheduledJobs,
    }),
  };
});

// These tests state the row's last turn through the readers above; that it is the transcript's latest turn is part of
// what they state (`sessions/turn-start-transcript.ts`, `turn-origin.turn-start-id.test.ts` covers the check itself).
vi.mock("../sessions/turn-start-transcript.js", () => ({ readSessionTurnStartIsLatest: () => true }));

vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: (sessionKey: string) => rows.job.get(sessionKey),
  readJobScheduledJobsForSession: (sessionKey: string) => {
    if (rows.jobJobsThrow) {
      throw new Error("job row will not parse");
    }
    return { scheduledJobs: rows.jobJobs.get(sessionKey) };
  },
}));

const {
  holdRunTurnOrigin,
  isHeldRunOwnerTurn,
  noticeTurnForSession,
  readRunTurnOrigin,
  readTurnOrigin,
  reportOriginFor,
  reportTurnFor,
  resetRunTurnOriginsForTest,
} = await import("./turn-origin.js");
const { deviceDenialForOrigin } = await import("./tools/policy/operator-devices.js");
const { turnOriginIsOperator } = await import("./pins/turn-origin-is-operator.js");

const ROOT = "agent:main:main";
const HELPER = "agent:main:subagent:helper";
const OPERATOR_TURN = { senderIsOwner: true, ownerAuthoritySource: "connection" };

beforeEach(() => {
  rows.session.clear();
  rows.job.clear();
  rows.sessionJobs.clear();
  rows.lastTurn.clear();
  rows.jobJobs.clear();
  rows.jobJobsThrow = false;
  rows.throws = false;
});

afterEach(() => {
  resetRunTurnOriginsForTest();
});

describe("a turn's origin, read when its run starts", () => {
  it("is the operator's for the operator typing in their chat, and the message is stamped with it", () => {
    const read = readTurnOrigin({
      sessionKey: ROOT,
      inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
      ...OPERATOR_TURN,
    });

    expect(read).toEqual({ origin: "operator", passedOn: false, messageOrigin: "operator" });
  });

  it("keeps a contact's turn outside in the helper it started, and in the helper's later turns", () => {
    rows.session.set(HELPER, "contact");

    // The helper's first task, which carries the spawning turn's origin.
    expect(
      readTurnOrigin({ sessionKey: HELPER, inputProvenance: { kind: "inter_session", origin: "contact" } }),
    ).toMatchObject({ origin: "contact", passedOn: true });
    // The operator steering it later does not bring it inside.
    expect(
      readTurnOrigin({ sessionKey: HELPER, inputProvenance: { kind: "inter_session", origin: "operator" } }),
    ).toMatchObject({ origin: "contact", passedOn: true });
    // Nor does a timer of its own.
    expect(readTurnOrigin({ sessionKey: HELPER, inputSystemEntry: { type: "timer" } })).toMatchObject({
      origin: "contact",
    });
  });

  it("keeps the announce back into the parent outside", () => {
    expect(
      readTurnOrigin({
        sessionKey: ROOT,
        inputProvenance: { kind: "inter_session", sourceTool: "subagent_announce", origin: "contact" },
        ...OPERATOR_TURN,
      }),
    ).toMatchObject({ origin: "contact", passedOn: true, messageOrigin: "contact" });
  });

  it("carries a steer's and a teammate send's origin to the turn it starts", () => {
    for (const sourceTool of ["subagents", "teammate"]) {
      for (const origin of MESSAGE_ORIGINS) {
        expect(
          readTurnOrigin({ sessionKey: ROOT, inputProvenance: { kind: "inter_session", sourceTool, origin } }).origin,
        ).toBe(origin);
      }
    }
  });

  // Security review of lane N, L2: a harness session's report to its starter is from another session, as the same
  // harness's `teammate` send is, so nothing reads it as the operator typing. Another instance's message, stamped
  // `remote` where it entered, is not.
  it("reads a harness session's report as passed on from another session, and another instance's message as not", () => {
    const report = {
      kind: "remote_peer" as const,
      sourceChannel: "mcp",
      remoteAuthor: { kind: "agent" as const, displayName: "Claude Code", peerId: "mcp:agent:claude:acp:0123" },
    };
    expect(readTurnOrigin({ sessionKey: ROOT, inputProvenance: { ...report, origin: "operator" } })).toMatchObject({
      origin: "operator",
      passedOn: true,
    });
    // A peer id naming no ACP session is no harness session's report, whatever it carries.
    expect(
      readTurnOrigin({
        sessionKey: ROOT,
        inputProvenance: { ...report, remoteAuthor: { ...report.remoteAuthor, peerId: "peer-1" }, origin: "remote" },
      }),
    ).toMatchObject({ origin: "remote", passedOn: false });
  });

  it("keeps an operator's chain inside", () => {
    rows.session.set(HELPER, "operator");

    expect(
      readTurnOrigin({ sessionKey: HELPER, inputProvenance: { kind: "inter_session", origin: "operator" } }).origin,
    ).toBe("operator");
  });

  it("leaves an unstamped message from another session outside", () => {
    expect(readTurnOrigin({ sessionKey: ROOT, inputProvenance: { kind: "inter_session" }, ...OPERATOR_TURN })).toEqual({
      passedOn: true,
    });
  });

  it("keeps a job an outside turn created outside for every session that works for it", () => {
    rows.session.set(HELPER, "operator");
    rows.job.set(HELPER, "hook");

    expect(
      readTurnOrigin({ sessionKey: HELPER, inputProvenance: { kind: "inter_session", origin: "operator" } }).origin,
    ).toBe("hook");
  });

  it("is outside when the session store cannot be read", () => {
    rows.throws = true;

    const read = readTurnOrigin({ sessionKey: HELPER, inputProvenance: { kind: "external_user" }, ...OPERATOR_TURN });
    expect(read.origin).toBeUndefined();
    expect(read.passedOn).toBe(true);
    // And says so, so the inside rule refuses it outright.
    expect(read.unreadable).toBe(true);
  });

  // No marker vouches for a message with no origin any more (T-inside-rule): an inter_session message with none is
  // outside, and a harness's report with none is too.
  it("gives a message from another session with no origin none", () => {
    expect(readTurnOrigin({ sessionKey: ROOT, inputProvenance: { kind: "inter_session" } })).toEqual({
      passedOn: true,
    });
    const report = {
      kind: "remote_peer" as const,
      sourceChannel: "mcp",
      remoteAuthor: { kind: "agent" as const, displayName: "Claude Code", peerId: "mcp:agent:claude:acp:0123" },
    };
    expect(readTurnOrigin({ sessionKey: ROOT, inputProvenance: report }).origin).not.toBe("operator");
  });
});

describe("the origin a run holds", () => {
  it("is set once: a second hold under the same run keeps the first", () => {
    const releaseFirst = holdRunTurnOrigin("run-1", { origin: "contact", passedOn: true });
    const releaseSecond = holdRunTurnOrigin("run-1", { origin: "operator", passedOn: false });

    expect(readRunTurnOrigin("run-1")).toEqual({ origin: "contact", passedOn: true });
    expect(turnOriginIsOperator("run-1")).toBe(false);

    releaseSecond();
    expect(readRunTurnOrigin("run-1")).toEqual({ origin: "contact", passedOn: true });
    releaseFirst();
    expect(readRunTurnOrigin("run-1")).toEqual({ passedOn: true });
  });

  it("cannot be changed through the copy a reader gets", () => {
    holdRunTurnOrigin("run-2", { origin: "contact", passedOn: true });
    const copy = readRunTurnOrigin("run-2");
    copy.origin = "operator";

    expect(readRunTurnOrigin("run-2").origin).toBe("contact");
  });

  it("is outside for a run this process does not hold", () => {
    expect(readRunTurnOrigin("run-unknown")).toEqual({ passedOn: true });
    expect(readRunTurnOrigin(undefined)).toEqual({ passedOn: true });
    expect(turnOriginIsOperator("run-unknown")).toBe(false);
  });

  it("is never rewritten on a message that already carries one", () => {
    expect(stampInputProvenanceOrigin({ kind: "inter_session", origin: "contact" }, "operator")).toEqual({
      kind: "inter_session",
      origin: "contact",
    });
    expect(stampInputProvenanceOrigin({ kind: "external_user" }, "operator")).toEqual({
      kind: "external_user",
      origin: "operator",
    });
  });
});

describe("the two rules, from one stamp", () => {
  const turns: TurnOrigin[] = [
    { passedOn: false },
    { passedOn: true },
    ...MESSAGE_ORIGINS.flatMap((origin) => [
      { origin, passedOn: false },
      { origin, passedOn: true },
    ]),
  ];

  // One predicate (Bram's ruling 2 on #208): a turn's origin reaches the devices exactly when the inside rule's turn
  // half says it is inside. A hook, a scheduled job with no inside maker and an API client do not.
  it("agree: inside reaches the devices; a contact's, another instance's and an unstamped turn do neither", () => {
    for (const each of turns) {
      const inside = isInsideOrigin(each.origin);
      const reaches = deviceDenialForOrigin(each) === undefined;
      expect(reaches).toBe(turnIsInside(each));
      if (inside) {
        expect(reaches).toBe(true);
      }
      if (each.origin === undefined || each.origin === "contact" || each.origin === "remote") {
        expect(inside).toBe(false);
        expect(reaches).toBe(false);
      }
    }
  });

  it("refuse hooks, scheduled jobs and API clients the devices, as the inside rule does (one predicate, #208)", () => {
    for (const origin of ["hook", "cron", "api"] as const) {
      expect(isInsideOrigin(origin)).toBe(false);
      expect(deviceDenialForOrigin({ origin, passedOn: false })).toBe("outside-entry");
      expect(deviceDenialForOrigin({ origin, passedOn: true })).toBe("passed-on");
    }
  });

  it("read the run's held origin", () => {
    holdRunTurnOrigin("run-3", { origin: "contact", passedOn: true });
    holdRunTurnOrigin("run-4", { origin: "operator", passedOn: true });

    expect(turnOriginIsOperator("run-3")).toBe(false);
    expect(deviceDenialForOrigin(readRunTurnOrigin("run-3"))).toBe("passed-on");
    expect(turnOriginIsOperator("run-4")).toBe(true);
    expect(deviceDenialForOrigin(readRunTurnOrigin("run-4"))).toBeUndefined();
  });

  it("name why a turn may not reach the devices", () => {
    expect(deviceDenialForOrigin({ origin: "contact", passedOn: false })).toBe("channel-stranger");
    expect(deviceDenialForOrigin({ origin: "contact", passedOn: false }, true)).toBe("phone-caller");
    expect(deviceDenialForOrigin({ origin: "remote", passedOn: false })).toBe("hosted-chat");
    expect(deviceDenialForOrigin({ origin: "contact", passedOn: true })).toBe("passed-on");
    expect(deviceDenialForOrigin({ passedOn: true })).toBe("passed-on");
    for (const origin of ["hook", "cron", "api"] as const) {
      expect(deviceDenialForOrigin({ origin, passedOn: false })).toBe("outside-entry");
    }
    expect(deviceDenialForOrigin({ origin: "operator", passedOn: false, doorDefault: true })).toBe("passed-on");
    expect(deviceDenialForOrigin({ origin: "operator", passedOn: false, unreadable: true })).toBe("passed-on");
  });
});

describe("the origin a report on a session's work carries", () => {
  it("is the more outside of the reporting run's and the session's own", () => {
    rows.session.set(HELPER, "operator");
    // An operator's helper whose last turn a contact's message started.
    holdRunTurnOrigin("run-steered", { origin: "contact", passedOn: true }, HELPER);
    expect(reportOriginFor({ runId: "run-steered", sessionKey: HELPER })).toBe("contact");

    // A contact's helper whose last turn the operator's steer started.
    rows.session.set("agent:main:subagent:contact-helper", "contact");
    holdRunTurnOrigin("run-operator-steer", { origin: "operator", passedOn: true });
    expect(reportOriginFor({ runId: "run-operator-steer", sessionKey: "agent:main:subagent:contact-helper" })).toBe(
      "contact",
    );
  });

  it("still reads a run that has ended, and the session's latest run when none is named", () => {
    rows.session.set(HELPER, "operator");
    const release = holdRunTurnOrigin("run-ended", { origin: "remote", passedOn: true }, HELPER);
    release();

    expect(readRunTurnOrigin("run-ended")).toEqual({ passedOn: true });
    expect(reportOriginFor({ runId: "run-ended", sessionKey: HELPER })).toBe("remote");
    expect(reportOriginFor({ sessionKey: HELPER })).toBe("remote");
  });

  it("is outside for a run that carried no origin, and the run's own in a session that records none", () => {
    rows.session.set(HELPER, "operator");
    holdRunTurnOrigin("run-unstamped", { passedOn: true });
    expect(reportOriginFor({ runId: "run-unstamped", sessionKey: HELPER })).toBeUndefined();

    holdRunTurnOrigin("run-root", { origin: "hook", passedOn: false });
    expect(reportOriginFor({ runId: "run-root", sessionKey: ROOT })).toBe("hook");
  });

  it("is the session's own for a run this process does not know", () => {
    rows.session.set(HELPER, "contact");
    expect(reportOriginFor({ runId: "run-before-restart", sessionKey: HELPER })).toBe("contact");
  });
});

// The review of lane G (d367ebbc29), N1: a scheduled job's run is known by the job it carries, never by its session
// key's shape, and the job rides every message the turn sends (`sessions/turn-scheduled-jobs.ts`).
describe("the scheduled jobs a turn carries", () => {
  it("is its run's job, for a run bound to a chat whose key names no job", () => {
    const turn = readTurnOrigin({ sessionKey: ROOT, messageOrigin: "operator", scheduledJobs: ["job-1"] });
    expect(turn).toMatchObject({ origin: "operator", scheduledJobs: ["job-1"] });
  });

  it("is the jobs a message it takes was sent on behalf of, beside its own", () => {
    const turn = readTurnOrigin({
      sessionKey: ROOT,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: HELPER,
        origin: "operator",
        scheduledJobs: ["job-1"],
      },
      scheduledJobs: ["job-2"],
    });
    expect(turn.scheduledJobs).toEqual(["job-2", "job-1"]);
  });

  it("is a timer's whose callback starts it, from the callback's entry", () => {
    const turn = readTurnOrigin({
      sessionKey: ROOT,
      inputProvenance: { kind: "internal_system", sourceTool: "timer-callback", origin: "operator" },
      inputSystemEntries: [{ type: "timer-callback", data: { source: "timer", timerId: "timer-9" } }],
    });
    expect(turn.scheduledJobs).toEqual(["timer-9"]);
  });

  // The review of lane G (eddd3a0a5b), G2: a timer a scheduled turn set carries that turn's jobs on its callback.
  it("is a timer's and the jobs the timer descends from, from the callback's entry", () => {
    const turn = readTurnOrigin({
      sessionKey: ROOT,
      inputProvenance: { kind: "internal_system", sourceTool: "timer-callback", origin: "operator" },
      inputSystemEntries: [
        { type: "timer-callback", data: { source: "timer", timerId: "timer-9", parentJobs: ["job-w", 7, ""] } },
      ],
    });
    expect(turn.scheduledJobs).toEqual(["timer-9", "job-w"]);
  });

  // A one-shot timer is gone from the store once it fires (Frank, 23 Nov 2026: "the timer ofc should carry the owner
  // mark right?"), so the turn its callback starts carries the maker stamped on it, and so does what it sends on.
  it("carries each job's maker stamp from the callback's entry, and holds it for what the turn sends on", () => {
    const stamps = {
      "timer-9": { makerSessionKey: ROOT, timer: true as const },
      "job-w": { writtenBy: "operator" as const },
    };
    const turn = readTurnOrigin({
      sessionKey: ROOT,
      inputProvenance: { kind: "internal_system", sourceTool: "timer-callback", origin: "operator" },
      inputSystemEntries: [
        {
          type: "timer-callback",
          data: { source: "timer", timerId: "timer-9", parentJobs: ["job-w"], scheduledJobMakers: stamps },
        },
      ],
    });
    expect(turn).toMatchObject({ scheduledJobs: ["timer-9", "job-w"], scheduledJobMakers: stamps });
    const release = holdRunTurnOrigin("run-timer", turn);
    expect(reportTurnFor({ runId: "run-timer" })).toMatchObject({ scheduledJobMakers: stamps });
    release();
  });

  it("is none for an ordinary turn, which carries no field for it", () => {
    expect(readTurnOrigin({ sessionKey: ROOT, ...OPERATOR_TURN })).not.toHaveProperty("scheduledJobs");
  });

  it("is held with the run, so a send the run makes reads it back", () => {
    const release = holdRunTurnOrigin("run-job", { origin: "operator", passedOn: false, scheduledJobs: ["job-1"] });
    expect(readRunTurnOrigin("run-job").scheduledJobs).toEqual(["job-1"]);
    release();
  });

  it("names the jobs whose events woke a heartbeat", async () => {
    const { scheduledEventProvenance } = await import("./turn-origin.js");
    expect(
      scheduledEventProvenance([
        { origin: "operator", contextKey: "cron:job-1" },
        { origin: "operator", contextKey: "cron:job-2:auto-disabled" },
      ]),
    ).toMatchObject({ kind: "internal_system", origin: "operator", scheduledJobs: ["job-1", "job-2"] });
  });
});

// The review of lane G (eddd3a0a5b), G1, G3 and the continuations found beside them: every hop that reads an origin
// reads the jobs with it, so none carries the one without the other.
describe("the scheduled jobs every reader pairs with the origin", () => {
  it("come with every later turn of a helper a scheduled turn started, from its row", () => {
    rows.sessionJobs.set(HELPER, ["job-worker"]);
    const turn = readTurnOrigin({ sessionKey: HELPER, ...OPERATOR_TURN });
    expect(turn.scheduledJobs).toEqual(["job-worker"]);
  });

  // The review of lane G (eddd3a0a5b), the orchestrator's follow-up: a job a scheduled turn created, whose coordinator
  // the runtime re-runs later, carried none of the turn's jobs once that turn was gone.
  it("come with every turn of a job's coordinator or worker, from the job a scheduled turn created", () => {
    const coordinator = "agent:coordinator:subagent:job-j1-init";
    rows.job.set(coordinator, "operator");
    rows.jobJobs.set(coordinator, ["job-worker"]);
    const turn = readTurnOrigin({ sessionKey: coordinator, ...OPERATOR_TURN });
    expect(turn.scheduledJobs).toEqual(["job-worker"]);
  });

  // Hostile: a job row whose list will not read must not pass as a job with none.
  it("leave a job's turn unreadable when the job's jobs will not read, so it is outside rather than judged on none", () => {
    const coordinator = "agent:coordinator:subagent:job-j1-init";
    rows.job.set(coordinator, "operator");
    rows.jobJobsThrow = true;
    const read = readTurnOrigin({
      sessionKey: coordinator,
      inputProvenance: { kind: "external_user" },
      ...OPERATOR_TURN,
    });
    expect(read.origin).toBeUndefined();
    expect(read).not.toHaveProperty("scheduledJobs");
  });

  // The build with eddd3a0a5b stored a last turn's job as the single `scheduledJob`, and may have reached an instance.
  it("are read from a row's stored last turn under the old single name too, for its current transcript only", async () => {
    const { lastTurnScheduledJobsOfSessionRow } = await import("../sessions/session-origin.js");
    const row = (sessionId: string) => ({
      sessionId: "s-1",
      lastTurn: { sessionId, turn: { scheduledJob: "job-old", inputProvenance: { scheduledJobs: ["job-new"] } } },
    });
    expect(lastTurnScheduledJobsOfSessionRow(row("s-1"))).toEqual({ scheduledJobs: ["job-new", "job-old"] });
    expect(lastTurnScheduledJobsOfSessionRow(row("s-0"))).toEqual({});
  });

  it.each([
    ["a lock's grant", { type: "lock", text: "You now hold the lock.", idempotencyKey: "lock:1:granted" }],
    ["a restart's resume", { type: "gateway-restart", text: "Carry on.", idempotencyKey: "restart:1" }],
  ])("come with %s, which continues the session's last turn", (_name, entry) => {
    rows.lastTurn.set(ROOT, { origin: "operator", scheduledJobs: ["job-worker"] });
    const turn = readTurnOrigin({ sessionKey: ROOT, inputSystemEntry: entry });
    expect(turn).toMatchObject({ origin: "operator", scheduledJobs: ["job-worker"] });
  });

  it("come with a report on a session's work: the reporting run's and the session's own", () => {
    rows.session.set(HELPER, "operator");
    rows.sessionJobs.set(HELPER, ["job-row"]);
    holdRunTurnOrigin("run-report", { origin: "operator", passedOn: false, scheduledJobs: ["job-run"] }, HELPER);
    expect(reportTurnFor({ runId: "run-report", sessionKey: HELPER })).toMatchObject({
      origin: "operator",
      scheduledJobs: ["job-run", "job-row"],
    });
    expect(reportOriginFor({ runId: "run-report", sessionKey: HELPER })).toBe("operator");
  });

  it("come with a runtime notice to a session, from its row", () => {
    rows.session.set(HELPER, "operator");
    rows.sessionJobs.set(HELPER, ["job-row"]);
    expect(noticeTurnForSession(HELPER)).toEqual({ origin: "operator", passedOn: true, scheduledJobs: ["job-row"] });
    expect(noticeTurnForSession(ROOT)).toEqual({ passedOn: true });
  });
});

describe("isHeldRunOwnerTurn and run.ts senderIsOwner propagation (T-1212 PR 2)", () => {
  beforeEach(() => {
    resetRunTurnOriginsForTest();
  });

  afterEach(() => {
    resetRunTurnOriginsForTest();
  });

  it("holds senderIsOwner per run+session and fails closed for false, omitted, mismatched session, or released runs", () => {
    const releaseOwner = holdRunTurnOrigin("run-owner", { origin: "operator", passedOn: false }, ROOT, undefined, {
      senderIsOwner: true,
    });
    const releaseNonOwner = holdRunTurnOrigin(
      "run-non-owner",
      { origin: "operator", passedOn: false },
      ROOT,
      undefined,
      { senderIsOwner: false },
    );
    const releaseDefault = holdRunTurnOrigin("run-default", { origin: "operator", passedOn: false }, ROOT);

    try {
      expect(isHeldRunOwnerTurn("run-owner", ROOT)).toBe(true);
      expect(isHeldRunOwnerTurn("run-owner", HELPER)).toBe(false);
      expect(isHeldRunOwnerTurn("run-non-owner", ROOT)).toBe(false);
      expect(isHeldRunOwnerTurn("run-default", ROOT)).toBe(false);
    } finally {
      releaseOwner();
      releaseNonOwner();
      releaseDefault();
    }

    expect(isHeldRunOwnerTurn("run-owner", ROOT)).toBe(false);
  });

  it("every holdRunTurnOrigin call in pi-embedded-runner/run.ts passes params.senderIsOwner === true (never hardcoded true)", () => {
    const runPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "pi-embedded-runner/run.ts");
    const source = fs.readFileSync(runPath, "utf8");
    const calls = [...source.matchAll(/\bholdRunTurnOrigin\s*\(([\s\S]*?)\)\s*;/g)];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const match of calls) {
      const args = match[1] ?? "";
      expect(args).toMatch(/\bsenderIsOwner\s*:\s*params\.senderIsOwner\s*===\s*true\b/);
      expect(args).not.toMatch(/\bsenderIsOwner\s*:\s*true\b/);
    }
  });

  it("run.ts marks the owner's turn in a hosted chat on the turn's own hold alone, never on its post-compaction check", () => {
    const runPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "pi-embedded-runner/run.ts");
    const source = fs.readFileSync(runPath, "utf8");
    const calls = [...source.matchAll(/\bholdRunTurnOrigin\s*\(([\s\S]*?)\)\s*;/g)].map((match) => match[1] ?? "");
    const marked = calls.filter((args) => args.includes("hostedOwnerTurn"));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toMatch(/^\s*params\.runId,/);
    expect(marked[0]).toContain("hostedOwnerTurn: isHostedOwnerTurnOfRun(input, turnOrigin)");
    expect(calls.some((args) => /^\s*checkRunId,/.test(args))).toBe(true);
  });
});
