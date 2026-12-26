import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CronJob } from "../cron/types.js";
import type { Job } from "../orchestration/types.js";
import type { MessageOrigin } from "../sessions/message-origin.js";

const mockState = vi.hoisted(() => ({
  dmScope: undefined as "main" | "per-peer" | undefined,
  sessionOrigins: new Map<string, MessageOrigin>(),
  jobOrigins: new Map<string, MessageOrigin>(),
  lastTurns: new Map<string, MessageOrigin>(),
  lastTurnRecorded: new Set<string>(),
  predatesTurnStarts: new Set<string>(),
  startedBy: new Map<string, string>(),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => (mockState.dmScope ? { session: { dmScope: mockState.dmScope } } : {}),
  };
});

vi.mock("../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/session-origin.js")>();
  return {
    ...actual,
    readSessionOrigin: (sessionKey: string) => mockState.sessionOrigins.get(sessionKey),
    readSessionCreatorOrigin: (sessionKey: string) => mockState.sessionOrigins.get(sessionKey),
    readSessionNoticeOrigin: (sessionKey: string) => mockState.sessionOrigins.get(sessionKey),
    readSessionLastTurnOrigin: (sessionKey: string) => mockState.lastTurns.get(sessionKey),
    readSessionLastTurnRecorded: (sessionKey: string) =>
      mockState.lastTurns.has(sessionKey) || mockState.lastTurnRecorded.has(sessionKey),
    readSessionPreTurnStartLastTurn: () => ({}),
    readSessionScheduledJobs: () => ({}),
    readSessionLastTurnScheduledJobs: () => ({}),
    readSessionStartedBy: (sessionKey: string) => mockState.startedBy.get(sessionKey),
    readSessionAgentCreated: (sessionKey: string) => sessionKey.includes(":subagent:") || sessionKey.includes(":acp:"),
  };
});

vi.mock("../sessions/turn-start-transcript.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/turn-start-transcript.js")>();
  return {
    ...actual,
    readSessionTurnStartCheck: (sessionKey: string) =>
      mockState.predatesTurnStarts.has(sessionKey) ? { status: "missing" as const } : { status: "matched" as const },
    readSessionPredatesTurnStarts: (sessionKey: string) => mockState.predatesTurnStarts.has(sessionKey),
  };
});

vi.mock("../jobs/store/job-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../jobs/store/job-origin.js")>();
  return {
    ...actual,
    readJobOrigin: (jobId: string) => mockState.jobOrigins.get(jobId),
    readJobOriginForSession: (sessionKey: string) => mockState.jobOrigins.get(sessionKey),
    readJobScheduledJobs: () => ({}),
    readJobScheduledJobsForSession: () => ({}),
  };
});

vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));

vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

const { noticeOriginFor, readTurnOrigin, reportOriginFor, resetRunTurnOriginsForTest } =
  await import("./turn-origin.js");
const { turnOriginHasOwnerFlag } = await import("./tools/policy/outside-turn-gate.js");
const { buildJobCompletionTurn, buildJobCancellationTurn } = await import("../jobs/orchestrator/completion-turn.js");
const { cronJobOrigin } = await import("../cron/origin-migration.js");
const { effectiveCronJobOrigin } = await import("../cron/creator-owner.js");
const { flowRunStarterOrigin, gatewayRuntimeParams } =
  await import("../gateway/player-one-registrations/flowRuntimeGateway.js");
const { isSelfOriginatingSystemEntry } = await import("../sessions/message-origin.js");

function makeCronJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "cron-test-1",
    name: "Test job",
    enabled: true,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "run" },
    state: {},
    ...overrides,
  };
}

function makeJob(id: string, operatorSession = "agent:main:main"): Job {
  return {
    id,
    title: "Delegated task",
    description: "work",
    status: "completed",
    createdAt: "2026-12-07T00:00:00Z",
    updatedAt: "2026-12-07T00:00:00Z",
    workspaces: [],
    team: {},
    runs: [],
    operatorSession,
  } as unknown as Job;
}

beforeEach(() => {
  mockState.dmScope = undefined;
  mockState.sessionOrigins.clear();
  mockState.jobOrigins.clear();
  mockState.lastTurns.clear();
  mockState.lastTurnRecorded.clear();
  mockState.predatesTurnStarts.clear();
  mockState.startedBy.clear();
  resetRunTurnOriginsForTest();
});

afterEach(() => {
  resetRunTurnOriginsForTest();
});

describe("turnless steps (heartbeat, exec-event, internal_system) take their session's own origin", () => {
  it("gives unrecorded agent:main:main heartbeat and exec-event the operator flag when dmScope is not main", () => {
    mockState.dmScope = "per-peer";
    // Even if a prior turn was contact, a turnless heartbeat / exec-event takes the session's own origin.
    mockState.lastTurns.set("agent:main:main", "contact");

    const heartbeat = readTurnOrigin({
      sessionKey: "agent:main:main",
      trigger: "heartbeat",
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "heartbeat",
        sourceTool: "sentry.heartbeat",
      },
    });
    expect(heartbeat.origin).toBe("operator");
    expect(heartbeat.doorDefault).toBeUndefined();
    expect(turnOriginHasOwnerFlag(heartbeat)).toBe(true);

    const execEvent = readTurnOrigin({
      sessionKey: "agent:main:main",
      messageProvider: "exec-event",
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "exec-event",
        sourceTool: "sentry.exec_event",
      },
    });
    expect(execEvent.origin).toBe("operator");
    expect(execEvent.doorDefault).toBeUndefined();
    expect(turnOriginHasOwnerFlag(execEvent)).toBe(true);
  });

  it("keeps heartbeat and exec-event OUTSIDE on agent:main:main when dmScope is main (contacts share main)", () => {
    mockState.dmScope = "main";

    const heartbeat = readTurnOrigin({
      sessionKey: "agent:main:main",
      trigger: "heartbeat",
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "heartbeat",
        sourceTool: "sentry.heartbeat",
      },
    });
    expect(turnOriginHasOwnerFlag(heartbeat)).toBe(false);

    const execEvent = readTurnOrigin({
      sessionKey: "agent:main:main",
      messageProvider: "exec-event",
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "exec-event",
        sourceTool: "sentry.exec_event",
      },
    });
    expect(turnOriginHasOwnerFlag(execEvent)).toBe(false);
  });

  it("keeps heartbeat and exec-event OUTSIDE on a contact's session", () => {
    const contactSession = "agent:main:telegram:default:direct:4455";
    const heartbeat = readTurnOrigin({
      sessionKey: contactSession,
      trigger: "heartbeat",
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "heartbeat",
        sourceTool: "sentry.heartbeat",
      },
    });
    expect(turnOriginHasOwnerFlag(heartbeat)).toBe(false);
  });

  it("gives an isolated :sentry heartbeat and exec-event the operator flag when its parent is an operator dashboard session", () => {
    mockState.dmScope = "per-peer";
    const isolatedKey = "agent:ops-manager:main:sentry";

    const heartbeat = readTurnOrigin({
      sessionKey: isolatedKey,
      trigger: "heartbeat",
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "heartbeat",
        sourceTool: "sentry.heartbeat",
      },
    });
    expect(heartbeat.origin).toBe("operator");
    expect(heartbeat.doorDefault).toBeUndefined();
    expect(turnOriginHasOwnerFlag(heartbeat)).toBe(true);

    const execEvent = readTurnOrigin({
      sessionKey: isolatedKey,
      messageProvider: "exec-event",
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "exec-event",
        sourceTool: "sentry.exec_event",
      },
    });
    expect(execEvent.origin).toBe("operator");
    expect(execEvent.doorDefault).toBeUndefined();
    expect(turnOriginHasOwnerFlag(execEvent)).toBe(true);
  });

  it("keeps an isolated :sentry heartbeat OUTSIDE when dmScope is main, parent is outside, startedBy is set, or outside events woke it", () => {
    const isolatedKey = "agent:ops-manager:main:sentry";

    mockState.dmScope = "main";
    expect(
      turnOriginHasOwnerFlag(
        readTurnOrigin({
          sessionKey: isolatedKey,
          trigger: "heartbeat",
          inputProvenance: { kind: "internal_system", sourceChannel: "heartbeat", sourceTool: "sentry.heartbeat" },
        }),
      ),
    ).toBe(false);

    mockState.dmScope = "per-peer";
    mockState.sessionOrigins.set("agent:ops-manager:main", "contact");
    expect(
      turnOriginHasOwnerFlag(
        readTurnOrigin({
          sessionKey: isolatedKey,
          trigger: "heartbeat",
          inputProvenance: { kind: "internal_system", sourceChannel: "heartbeat", sourceTool: "sentry.heartbeat" },
        }),
      ),
    ).toBe(false);
    mockState.sessionOrigins.clear();

    mockState.startedBy.set(isolatedKey, "mcp:key-1");
    expect(
      turnOriginHasOwnerFlag(
        readTurnOrigin({
          sessionKey: isolatedKey,
          trigger: "heartbeat",
          inputProvenance: { kind: "internal_system", sourceChannel: "heartbeat", sourceTool: "sentry.heartbeat" },
        }),
      ),
    ).toBe(false);
    mockState.startedBy.clear();

    expect(
      turnOriginHasOwnerFlag(
        readTurnOrigin({
          sessionKey: isolatedKey,
          trigger: "heartbeat",
          inputProvenance: {
            kind: "internal_system",
            sourceChannel: "outside-events",
            sourceTool: "sentry.outside_events",
            origin: "hook",
          },
        }),
      ),
    ).toBe(false);

    expect(
      turnOriginHasOwnerFlag(
        readTurnOrigin({
          sessionKey: "agent:main:telegram:default:direct:4455:sentry",
          trigger: "heartbeat",
          inputProvenance: { kind: "internal_system", sourceChannel: "heartbeat", sourceTool: "sentry.heartbeat" },
        }),
      ),
    ).toBe(false);

    // Non-heartbeat internal_system steps on a :sentry key do not inherit the parent dashboard origin.
    expect(
      turnOriginHasOwnerFlag(
        readTurnOrigin({
          sessionKey: isolatedKey,
          inputProvenance: { kind: "internal_system", sourceChannel: "internal", sourceTool: "maintenance" },
        }),
      ),
    ).toBe(false);
  });
});

describe("sticky outside on job completions and helper results (Design Gate item 3)", () => {
  it("stamps operator job completion as operator and contact job completion as contact into agent:main:main", () => {
    expect(isSelfOriginatingSystemEntry({ type: "job-completion" })).toBe(true);
    expect(isSelfOriginatingSystemEntry({ type: "job-cancelled" })).toBe(true);
    expect(isSelfOriginatingSystemEntry({ type: "job-cancelled-stop" })).toBe(true);

    mockState.jobOrigins.set("job-op", "operator");
    const opCompletion = buildJobCompletionTurn(makeJob("job-op"), "done");
    expect(opCompletion?.input.origin).toBe("operator");
    const opTurn = readTurnOrigin({
      sessionKey: "agent:main:main",
      inputSystemEntry: opCompletion?.input,
      messageOrigin: opCompletion?.input.origin,
    });
    expect(turnOriginHasOwnerFlag(opTurn)).toBe(true);

    mockState.jobOrigins.set("job-contact", "contact");
    const contactCompletion = buildJobCompletionTurn(makeJob("job-contact"), "done");
    expect(contactCompletion?.input.origin).toBe("contact");
    const contactTurn = readTurnOrigin({
      sessionKey: "agent:main:main",
      inputSystemEntry: contactCompletion?.input,
      messageOrigin: contactCompletion?.input.origin,
    });
    expect(turnOriginHasOwnerFlag(contactTurn)).toBe(false);

    // Unstamped job completion (unknown job origin) stays outside even in agent:main:main.
    const unknownCancel = buildJobCancellationTurn(makeJob("job-unknown"), "stopped");
    expect(unknownCancel?.input.origin).toBeUndefined();
    const unknownTurn = readTurnOrigin({
      sessionKey: "agent:main:main",
      inputSystemEntry: unknownCancel?.input,
    });
    expect(turnOriginHasOwnerFlag(unknownTurn)).toBe(false);
  });

  it("keeps a contact-started helper result (subagent-announce) outside when returning to agent:main:main or contact session", () => {
    const contactHelperAnnounce = {
      kind: "inter_session" as const,
      sourceSessionKey: "agent:main:subagent:contact-helper-1",
      sourceTool: "subagent_announce",
      origin: "contact" as const,
    };

    const intoMain = readTurnOrigin({
      sessionKey: "agent:main:main",
      inputProvenance: contactHelperAnnounce,
    });
    expect(turnOriginHasOwnerFlag(intoMain)).toBe(false);

    const intoContact = readTurnOrigin({
      sessionKey: "agent:main:telegram:default:direct:4455",
      inputProvenance: contactHelperAnnounce,
    });
    expect(turnOriginHasOwnerFlag(intoContact)).toBe(false);
  });
});

describe("cron maker rule and flow starter capping (Design Gate items 4 & 5)", () => {
  it("honours writtenBy=operator, inside makerSessionKey, rejects no-maker and outside parents", () => {
    const byWrittenBy = makeCronJob({ writtenBy: "operator" });
    expect(effectiveCronJobOrigin(byWrittenBy)).toBe("operator");

    const byMakerSession = makeCronJob({
      makerSessionKey: "agent:main:aa:operator-chat",
      payload: { kind: "sessionInput", systemMessage: "wake", uiMessage: "wake", maxRuns: 1 },
    });
    mockState.sessionOrigins.set("agent:main:aa:operator-chat", "operator");
    expect(effectiveCronJobOrigin(byMakerSession)).toBe("operator");

    const noMaker = makeCronJob({
      payload: { kind: "systemEvent", text: "ping" },
    });
    expect(effectiveCronJobOrigin(noMaker)).toBeUndefined();

    const outsideMaker = makeCronJob({
      makerSessionKey: "agent:main:telegram:default:group:-10055",
      payload: { kind: "agentTurn", message: "run", origin: "operator" },
    });
    expect(effectiveCronJobOrigin(outsideMaker)).not.toBe("operator");

    const outsideParent = makeCronJob({
      writtenBy: "operator",
      parentJobMakers: {
        "parent-1": { makerSessionKey: "agent:main:telegram:default:group:-10055" },
      },
    });
    const answer = cronJobOrigin(outsideParent, {
      sourceOrigin: (k) => mockState.sessionOrigins.get(k),
    });
    expect(answer.decided && answer.origin).not.toBe("operator");

    // S3: at runtime, an unstamped timer whose makerSessionKey has NO recorded row origin stays outside (no structural widening).
    const unrecordedMakerTimer = makeCronJob({
      makerSessionKey: "agent:main:main",
      payload: { kind: "sessionInput", systemMessage: "wake", uiMessage: "wake", maxRuns: 1 },
    });
    expect(effectiveCronJobOrigin(unrecordedMakerTimer, {})).toBeUndefined();
  });

  it("resolves a Telegram timer at runtime via channel owner list: owner keeps operator, contact stays outside (B2/S3)", () => {
    const ownerTelegramTimer = makeCronJob({
      createdBy: { provider: "telegram", senderId: "1001" },
      payload: { kind: "sessionInput", systemMessage: "check", uiMessage: "check", maxRuns: 1 },
    });
    const contactTelegramTimer = makeCronJob({
      createdBy: { provider: "telegram", senderId: "9999" },
      payload: { kind: "sessionInput", systemMessage: "check", uiMessage: "check", maxRuns: 1 },
    });
    const ownerAnswer = cronJobOrigin(ownerTelegramTimer, {
      sourceOrigin: () => undefined,
      isChannelOwner: (c) => c.provider === "telegram" && c.senderId === "1001",
    });
    expect(ownerAnswer).toEqual({ decided: true, origin: "operator" });

    const contactAnswer = cronJobOrigin(contactTelegramTimer, {
      sourceOrigin: () => undefined,
      isChannelOwner: (c) => c.provider === "telegram" && c.senderId === "1001",
    });
    expect(contactAnswer).toEqual({ decided: true, origin: "contact" });

    // Unknown plugin channel with isChannelOwner also decides cleanly (never { decided: true, origin: undefined }).
    const pluginContactTimer = makeCronJob({
      createdBy: { provider: "telegram-plugin", senderId: "stranger" },
      payload: { kind: "sessionInput", systemMessage: "check", uiMessage: "check", maxRuns: 1 },
    });
    expect(
      cronJobOrigin(pluginContactTimer, {
        sourceOrigin: () => undefined,
        isChannelOwner: () => false,
      }),
    ).toEqual({ decided: true, origin: "contact" });
  });

  it("caps a non-owner API key caller starting a flow run so it cannot borrow an operator build's flag", () => {
    const nonOwnerKeyParams = gatewayRuntimeParams(
      { flowName: "triage", __starterOrigin: "operator" },
      { internal: { apiKeyCaller: { scopes: ["mcp.read"] } } },
    );
    expect(flowRunStarterOrigin(nonOwnerKeyParams)).toBe("api");

    const ownerKeyParams = gatewayRuntimeParams(
      { flowName: "triage" },
      { internal: { apiKeyCaller: { scopes: ["mcp.owner"] } } },
    );
    expect(flowRunStarterOrigin(ownerKeyParams)).toBeNull();
  });

  it("falls back to job.origin for resume turns and notices when coordinator/worker session row has no origin, without widening a recorded outside session", () => {
    const coordNullRow = "agent:coordinator:subagent:job-legacy-r1";
    mockState.jobOrigins.set(coordNullRow, "operator");
    expect(reportOriginFor({ sessionKey: coordNullRow })).toBe("operator");
    expect(noticeOriginFor(coordNullRow)).toBe("operator");

    // Recorded outside session origin still wins over operator job origin.
    const coordContactRow = "agent:coordinator:subagent:job-contact-session-r1";
    mockState.sessionOrigins.set(coordContactRow, "contact");
    mockState.jobOrigins.set(coordContactRow, "operator");
    expect(reportOriginFor({ sessionKey: coordContactRow })).toBe("contact");
    expect(noticeOriginFor(coordContactRow)).toBe("contact");

    // Contact job origin stays outside when session row has no origin.
    const coordContactJob = "agent:coordinator:subagent:job-contact-origin-r1";
    mockState.jobOrigins.set(coordContactJob, "contact");
    expect(reportOriginFor({ sessionKey: coordContactJob })).toBe("contact");
    expect(noticeOriginFor(coordContactJob)).toBe("contact");

    // Pre-origin coordinator session with a legacy pre-turn-start `lastTurn` (no `origin` recorded anywhere on the row)
    // falls back to migrated `job.origin = "operator"`.
    const coordLegacyTurn = "agent:coordinator:subagent:job-legacy-pre-turn-start-r1";
    mockState.jobOrigins.set(coordLegacyTurn, "operator");
    mockState.lastTurnRecorded.add(coordLegacyTurn);
    mockState.predatesTurnStarts.add(coordLegacyTurn);
    expect(reportOriginFor({ sessionKey: coordLegacyTurn })).toBe("operator");
    expect(noticeOriginFor(coordLegacyTurn)).toBe("operator");

    // Post-origin coordinator session whose latest recorded turn had NO origin still fails closed as outside.
    const coordPostOriginNoOrigin = "agent:coordinator:subagent:job-post-origin-empty-turn-r1";
    mockState.jobOrigins.set(coordPostOriginNoOrigin, "operator");
    mockState.lastTurnRecorded.add(coordPostOriginNoOrigin);
    expect(reportOriginFor({ sessionKey: coordPostOriginNoOrigin })).toBeUndefined();
    expect(noticeOriginFor(coordPostOriginNoOrigin)).toBeUndefined();
  });
});
