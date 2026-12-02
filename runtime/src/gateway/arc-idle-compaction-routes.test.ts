import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARC_OPERATOR_CHAT_SKILL, resolveCompactionSettings } from "../agents/compaction-settings.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { resetSubagentRegistryForTests } from "../agents/subagent-registry.js";
import { spawnSubagentDirect } from "../agents/subagent-spawn.js";
import { createAgentChatRuntime, __testing as teamChatTesting } from "../agents/team-chat/runtime.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "../agents/team-chat/thread-store.js";
import { createTaskSpawnWorkerTool } from "../agents/tools/jobs/task-spawn-worker.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../agents/turn-origin.js";
import { handleSubagentsSpawnAction } from "../auto-reply/reply/commands-subagents/action-spawn.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStorePath, SessionStore, type SessionEntry } from "../config/sessions.js";
import type { ArcTeamFields } from "../sessions/arc-team.js";
import { placeWork } from "../teams/placement/placement.runtime.js";
import { chooserOf, judgeOf, LEGAL, OPS, testAgents } from "../teams/placement/placement.test-helpers.js";
import { openFlowRuntimeAgentSession } from "./player-one-registrations/flowRuntimeAgentSession.js";
import { validateSessionsPatchParams } from "./protocol/index.js";
import { applySessionsPatchToStore } from "./sessions-patch.js";

// Every route that starts an agent session inside an arc lands on the one shared
// patch applier (`applySessionsPatchToStore`), so every lead, worker and helper
// started under an arc gets idle compaction on at 35% by default (Frank, 26 Nov
// 2026) unless the caller or the operator's configuration sets idle otherwise.
// Coding harnesses (`acp:*`), flow runs and helpers outside an arc stay off.

const callGatewayMock = vi.fn();
let activeConfig: PlayerOneConfig = {} as PlayerOneConfig;

vi.mock("./call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => activeConfig,
  };
});

vi.mock("../agents/subagent-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/subagent-registry.js")>();
  return { ...actual, countActiveRunsForSession: () => 0, registerSubagentRun: () => {} };
});

vi.mock("../agents/subagent-announce.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/subagent-announce.js")>();
  return { ...actual, buildSubagentSystemPrompt: () => "system-prompt" };
});

vi.mock("../agents/subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 1,
}));

vi.mock("../agents/agent-project-scope.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/agent-project-scope.js")>();
  return {
    ...actual,
    resolveAgentProjectScope: () => ({
      projectId: "player-one",
      agentIds: new Set(["main", "ops-manager", "daedalus", "general", "coordinator", "lex", "opal", "dot"]),
    }),
  };
});

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({ hasHooks: () => false }),
}));

vi.mock("../jobs/orchestrator/provider-capacity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../jobs/orchestrator/provider-capacity.js")>()),
  providerCapacityHold: vi.fn(async () => null),
}));

vi.mock("../jobs/store/jobs.js", () => ({ getJob: async () => null }));
vi.mock("../jobs/store/tasks.js", () => ({ listTasks: async () => [] }));
vi.mock("../jobs/orchestrator/resource-governor.js", () => ({ governorCheck: async () => null }));
vi.mock("../agents/tools/jobs/task-claim.js", () => ({
  claimTaskInternal: vi.fn(async () => ({
    ok: true as const,
    task: {
      id: "task-1",
      runId: "run-1",
      title: "Check idle compaction",
      description: "Verify every start route.",
    },
    plan: null,
  })),
  rollbackClaim: vi.fn(async () => {}),
}));
vi.mock("../jobs/store/worker-ledger.js", () => ({
  recordWorkerSpawn: vi.fn(),
  recordWorkerSpawnResult: vi.fn(),
  markWorkerTerminal: vi.fn(),
}));
vi.mock("../jobs/store/task-sessions.js", () => ({ recordTaskSession: vi.fn() }));
vi.mock("../agents/announce-suppression/worker-inflight.js", () => ({ markWorkerInFlight: vi.fn() }));

const ARC_ROOT = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
const OPS_LEAD = "agent:ops-manager:subagent:a2a-f4b40d95-8b98-4e10-b26d-cc39f65dc59f";
const LAUNCHER = "agent:main:aa:a8a053d2-cba4-4174-81a0-95dd9c203ea4";
const AGENTS = ["main", "ops-manager", "daedalus", "general", "coordinator", "lex", "opal", "dot"];

const ARC_SKILL_PIN = {
  id: "skill:arc-operator-chat",
  kind: "skill" as const,
  value: ARC_OPERATOR_CHAT_SKILL,
  by: { sessionKey: ARC_ROOT },
  at: 1_795_546_844_137,
};

function arcRootEntry(): SessionEntry {
  return {
    sessionId: "s-arc-root",
    updatedAt: 1,
    pins: [ARC_SKILL_PIN],
    loadedSkills: [ARC_OPERATOR_CHAT_SKILL],
  };
}

function opsLeadEntry(): SessionEntry {
  return {
    sessionId: "s-ops-lead",
    updatedAt: 2,
    reportsTo: ARC_ROOT,
    spawnedBy: ARC_ROOT,
    parentSessionKey: ARC_ROOT,
    rootSessionKey: ARC_ROOT,
    spawnDepth: 1,
    arcTeam: "arc-000000000000",
    role: "manager",
    arcTeamsLed: ["arc-000000000000"],
  };
}

function baseConfig(compaction?: Record<string, unknown>): PlayerOneConfig {
  return {
    session: { mainKey: "main", scope: "per-sender" },
    agents: {
      defaults: {
        workspace: os.tmpdir(),
        subagents: { allowAgents: ["*"], maxSpawnDepth: 5 },
        ...(compaction ? { compaction } : {}),
      },
      list: AGENTS.map((id) => ({ id })),
    },
    tools: { sessions: { visibility: "all" } },
  } as PlayerOneConfig;
}

type GatewayRequest = { method: string; params: Record<string, unknown> };

function createInMemoryGateway(seed: Record<string, SessionEntry>, cfg: PlayerOneConfig = baseConfig()) {
  const store: Record<string, SessionEntry> = structuredClone(seed);
  const patchResults: Array<{ key: string; changes?: unknown }> = [];
  let rowAtFirstTurn: SessionEntry | undefined;

  const callGateway = vi.fn(async (request: GatewayRequest) => {
    const named = request.params.key ?? request.params.sessionKey;
    const key = typeof named === "string" ? named : "";
    if (request.method === "sessions.create") {
      const parentSessionKey =
        typeof request.params.parentSessionKey === "string" ? request.params.parentSessionKey : undefined;
      const applied = await applySessionsPatchToStore({
        cfg,
        store,
        storeKey: key,
        patch: {
          key,
          ...(typeof request.params.label === "string" ? { label: request.params.label } : {}),
        },
        ...(parentSessionKey ? { parentSessionKey } : {}),
      });
      if (!applied.ok) {
        throw new Error(applied.error.message);
      }
      return { ok: true, entry: applied.entry };
    }
    if (request.method === "sessions.patch") {
      if (!validateSessionsPatchParams(request.params)) {
        throw new Error(`invalid sessions.patch params: ${JSON.stringify(request.params)}`);
      }
      const applied = await applySessionsPatchToStore({
        cfg,
        store,
        storeKey: key,
        patch: request.params,
      });
      if (!applied.ok) {
        throw new Error(applied.error.message);
      }
      patchResults.push({ key, changes: applied.changes });
      return { ok: true, entry: applied.entry };
    }
    if (request.method === "sessions.delete") {
      delete store[key];
      return { ok: true };
    }
    if (request.method === "agent") {
      rowAtFirstTurn = structuredClone(store[key]);
      return { runId: "run-agent-1" };
    }
    return { ok: true };
  });

  callGatewayMock.mockImplementation(callGateway);
  return { store, callGateway, patchResults, rowAtFirstTurn: () => rowAtFirstTurn };
}

let tempDir = "";

beforeEach(() => {
  resetSubagentRegistryForTests();
  resetRunTurnOriginsForTest();
  callGatewayMock.mockReset();
  activeConfig = baseConfig();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-idle-routes-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  teamChatTesting.setAgentProjectScopeResolver(() => ({
    projectId: "player-one",
    agentIds: new Set(AGENTS),
  }));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  teamChatTesting.setAgentProjectScopeResolver();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function createTeamChatHarness(params: {
  starterKey: string;
  seed: Record<string, SessionEntry>;
  cfg?: PlayerOneConfig;
  runId?: string;
}) {
  const cfg = params.cfg ?? baseConfig();
  activeConfig = cfg;
  const gw = createInMemoryGateway(params.seed, cfg);
  const rowsAtDelivery: Array<{ key: string; entry: SessionEntry | undefined }> = [];
  const runId = params.runId ?? "run-team-start";
  holdRunTurnOrigin(runId, { origin: "operator", passedOn: false }, params.starterKey);

  const execute = createAgentChatRuntime(
    {
      agentSessionKey: params.starterKey,
      config: cfg,
      callGateway: gw.callGateway as never,
      sandboxed: false,
      runId,
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      loadSessionEntry: ((sessionKey: string) => ({
        cfg,
        canonicalKey: sessionKey,
        entry: gw.store[sessionKey],
      })) as never,
    },
    {
      deliverSessionInput: vi.fn(async (input: DeliverSessionInputParams) => {
        rowsAtDelivery.push({ key: input.sessionKey, entry: structuredClone(gw.store[input.sessionKey]) });
        return { deliveryId: "delivery-1", status: "queued" as const };
      }),
      inheritSessionProjectId: vi.fn(() => "player-one"),
      arcTeams: {
        read: (key) => gw.store[key] as ArcTeamFields | undefined,
        write: vi.fn(async (write) => {
          const current = gw.store[write.sessionKey];
          if (!current) {
            return false;
          }
          gw.store[write.sessionKey] = {
            ...current,
            ...(write.team ? { arcTeam: write.team } : {}),
            ...(write.role ? { role: write.role } : {}),
            ...(write.teamsLed ? { arcTeamsLed: write.teamsLed } : {}),
          };
          return true;
        }),
        findLead: vi.fn(() => null),
      },
      teams: {
        list: () => [LEGAL, OPS],
        writeSessionTeam: vi.fn(async () => true),
        place: vi.fn(async (request) =>
          placeWork(request, {
            chooser: () => chooserOf("judgement"),
            judge: judgeOf({ lex: 0.92, opal: 0.2 }),
            runChat: vi.fn() as never,
            agents: testAgents,
          }),
        ),
      },
    },
  );
  return { ...gw, execute, rowsAtDelivery };
}

describe("arc idle compaction default across all session start routes", () => {
  it("route 1a: teammate start with agentId under an arc division lead stamps 35% idle default", async () => {
    const h = createTeamChatHarness({
      starterKey: OPS_LEAD,
      seed: { [ARC_ROOT]: arcRootEntry(), [OPS_LEAD]: opsLeadEntry() },
    });

    const result = await h.execute({
      action: "start",
      agentId: "daedalus",
      title: "Check mai roll",
      message: "Inspect the roll logs.",
    });

    expect(result.details).toMatchObject({ status: "accepted" });
    const started = h.rowsAtDelivery[0];
    expect(started?.entry?.compaction).toEqual({ idle: { enabled: true, percent: 35 } });
    expect(
      resolveCompactionSettings({ config: baseConfig(), sessionKey: started.key, entry: started.entry }).idle,
    ).toEqual({ enabled: true, percent: 35 });
    // Stamping the default emits no spurious settings-change delta.
    expect(h.patchResults.find((entry) => entry.key === started.key)?.changes).toBeUndefined();
  });

  it("route 1b: teammate start with agentId directly under the arc operator chat (no arcTeam) stamps 35% idle default", async () => {
    const h = createTeamChatHarness({
      starterKey: ARC_ROOT,
      seed: { [ARC_ROOT]: arcRootEntry() },
    });

    const result = await h.execute({
      action: "start",
      agentId: "general",
      title: "Fix the arc coding system",
      message: "Trace the issue.",
    });

    expect(result.details).toMatchObject({ status: "accepted" });
    const started = h.rowsAtDelivery[0];
    expect(started?.entry?.arcTeam).toBeUndefined();
    expect(started?.entry?.compaction).toEqual({ idle: { enabled: true, percent: 35 } });
  });

  it("route 1c: teammate start founding a new division from a plain root chat stamps 35% idle default", async () => {
    const plainRoot = "agent:main:aa:11111111-2222-3333-4444-555555555555";
    const h = createTeamChatHarness({
      starterKey: plainRoot,
      seed: { [plainRoot]: { sessionId: "s-plain", updatedAt: 1 } },
    });

    const result = await h.execute({
      action: "start",
      agentId: "ops-manager",
      title: "Ops lead",
      arcDivision: "ops-new",
      role: "manager",
      message: "Lead the new Ops division.",
    });

    expect(result.details).toMatchObject({ status: "accepted" });
    const started = h.rowsAtDelivery[0];
    expect(started?.entry?.arcTeam).toBe("ops-new");
    expect(started?.entry?.compaction).toEqual({ idle: { enabled: true, percent: 35 } });
  });

  it("route 1d: teammate start preserves explicit lead-trial 35%/25%, explicit opt-out, and merges trigger-only compaction", async () => {
    const h = createTeamChatHarness({
      starterKey: ARC_ROOT,
      seed: { [ARC_ROOT]: arcRootEntry() },
    });

    const trial = await h.execute({
      action: "start",
      agentId: "ops-manager",
      title: "Ops lead trial",
      message: "Lead trial.",
      compaction: { trigger: { percent: 35 }, idle: { enabled: true, percent: 25 } },
    });
    expect(trial.details).toMatchObject({ status: "accepted" });
    expect(h.rowsAtDelivery[0]?.entry?.compaction).toEqual({
      trigger: { percent: 35 },
      idle: { enabled: true, percent: 25 },
    });

    const optOut = await h.execute({
      action: "start",
      agentId: "general",
      title: "No idle helper",
      message: "Stay off.",
      compaction: { idle: { enabled: false } },
    });
    expect(optOut.details).toMatchObject({ status: "accepted" });
    expect(h.rowsAtDelivery[1]?.entry?.compaction).toEqual({ idle: { enabled: false } });

    const triggerOnly = await h.execute({
      action: "start",
      agentId: "general",
      title: "Trigger only helper",
      message: "Keep trigger 50.",
      compaction: { trigger: { percent: 50 } },
    });
    expect(triggerOnly.details).toMatchObject({ status: "accepted" });
    expect(h.rowsAtDelivery[2]?.entry?.compaction).toEqual({
      trigger: { percent: 50 },
      idle: { enabled: true, percent: 35 },
    });

    const percentOnly = await h.execute({
      action: "start",
      agentId: "general",
      title: "Idle percent only helper",
      message: "Idle at 25.",
      compaction: { idle: { percent: 25 } },
    });
    expect(percentOnly.details).toMatchObject({ status: "accepted" });
    expect(h.rowsAtDelivery[3]?.entry?.compaction).toEqual({
      idle: { enabled: true, percent: 25 },
    });

    const enabledOnly = await h.execute({
      action: "start",
      agentId: "general",
      title: "Idle enabled only helper",
      message: "Idle on with arc default percent.",
      compaction: { idle: { enabled: true } },
    });
    expect(enabledOnly.details).toMatchObject({ status: "accepted" });
    expect(h.rowsAtDelivery[4]?.entry?.compaction).toEqual({
      idle: { enabled: true, percent: 35 },
    });
  });

  it("route 2: teammate start without agentId (placement) in an arc stamps 35% idle default", async () => {
    const h = createTeamChatHarness({
      starterKey: OPS_LEAD,
      seed: { [ARC_ROOT]: arcRootEntry(), [OPS_LEAD]: { ...opsLeadEntry(), team: LEGAL.id } },
    });

    const result = await h.execute({
      action: "start",
      title: "Review contract",
      message: "Check the NDA for risks.",
    });

    expect(result.details).toMatchObject({ status: "accepted" });
    const started = h.rowsAtDelivery[0];
    expect(started?.key).toMatch(/^agent:lex:subagent:a2a-/);
    expect(started?.entry?.compaction).toEqual({ idle: { enabled: true, percent: 35 } });
  });

  it("route 3a: spawnSubagentDirect (sessions_spawn / a2a subagent) in an arc stamps 35% idle default and respects opt-out", async () => {
    const gw = createInMemoryGateway({ [ARC_ROOT]: arcRootEntry(), [OPS_LEAD]: opsLeadEntry() });

    const spawned = await spawnSubagentDirect(
      { task: "Audit the queue", agentId: "daedalus" },
      { agentSessionKey: OPS_LEAD },
    );
    expect(spawned.status).toBe("accepted");
    expect(gw.rowAtFirstTurn()?.compaction).toEqual({ idle: { enabled: true, percent: 35 } });

    holdRunTurnOrigin("run-opt-out", { origin: "operator", passedOn: false }, OPS_LEAD);
    const optedOut = await spawnSubagentDirect(
      { task: "One-off", agentId: "daedalus", compaction: { idle: { enabled: false } } },
      {
        agentSessionKey: OPS_LEAD,
        compactionTurn: {
          sessionKey: OPS_LEAD,
          sandboxed: false,
          runId: "run-opt-out",
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
        },
      },
    );
    expect(optedOut.status).toBe("accepted");
    expect(gw.rowAtFirstTurn()?.compaction).toEqual({ idle: { enabled: false } });
  });

  it("route 3b: /subagents spawn inside an arc stamps 35% idle default", async () => {
    const gw = createInMemoryGateway({ [ARC_ROOT]: arcRootEntry(), [OPS_LEAD]: opsLeadEntry() });

    const result = await handleSubagentsSpawnAction({
      requesterKey: OPS_LEAD,
      restTokens: ["daedalus", "check", "metrics"],
      params: {
        command: { senderIsOwner: true, ownerAuthoritySource: "connection", channel: "webchat", to: "" },
        ctx: { OriginatingChannel: "webchat" },
        sessionEntry: opsLeadEntry(),
      },
    } as never);

    expect(result.reply?.text).toContain("Spawned subagent daedalus");
    expect(gw.rowAtFirstTurn()?.compaction).toEqual({ idle: { enabled: true, percent: 35 } });
  });

  it("route 4: job worker spawned via task_spawn_worker under an arc coordinator stamps 35% idle default (depth 3)", async () => {
    const coordinatorKey = "agent:coordinator:subagent:job-job1-run1";
    const gw = createInMemoryGateway({
      [ARC_ROOT]: arcRootEntry(),
      [OPS_LEAD]: opsLeadEntry(),
      [coordinatorKey]: {
        sessionId: "s-coord",
        updatedAt: 3,
        reportsTo: OPS_LEAD,
        spawnedBy: OPS_LEAD,
        parentSessionKey: OPS_LEAD,
        rootSessionKey: ARC_ROOT,
        spawnDepth: 2,
      },
    });
    holdRunTurnOrigin("coord-run", { origin: "operator", passedOn: false }, coordinatorKey);

    const tool = createTaskSpawnWorkerTool(
      "coordinator",
      coordinatorKey,
      (async (spawnParams: {
        requesterSessionKey: string;
        task: string;
        title?: string;
        description?: string;
        agentId: string;
        sessionKey?: string;
        label?: string;
        cleanup?: "delete" | "keep";
        expectsCompletionMessage?: boolean;
        suppressCompletionAnnounce?: boolean;
        inputProvenance?: unknown;
        teamChat?: unknown;
      }) => {
        const res = await spawnSubagentDirect(
          {
            task: spawnParams.task,
            title: spawnParams.title,
            description: spawnParams.description,
            agentId: spawnParams.agentId,
            sessionKey: spawnParams.sessionKey,
            label: spawnParams.label,
            mode: "run",
            cleanup: spawnParams.cleanup ?? "keep",
            expectsCompletionMessage: spawnParams.expectsCompletionMessage,
            suppressCompletionAnnounce: spawnParams.suppressCompletionAnnounce,
            inputProvenance: spawnParams.inputProvenance as never,
            teamChat: spawnParams.teamChat as never,
          },
          { agentSessionKey: spawnParams.requesterSessionKey },
        );
        return { runId: res.runId ?? "", childSessionKey: res.childSessionKey ?? "" };
      }) as never,
      { sessionKey: coordinatorKey, runId: "coord-run" },
    );

    const raw = await tool.execute("call-1", {
      jobId: "job1",
      taskId: "task-1",
      agentId: "general",
      brief: "Verify the fix",
      taskType: "general",
    });
    const parsed = JSON.parse((raw.content[0] as { text: string }).text) as {
      status: string;
      workerSessionKey: string;
    };
    expect(parsed.status).toBe("ok");
    expect(gw.store[parsed.workerSessionKey]?.compaction).toEqual({ idle: { enabled: true, percent: 35 } });
  });

  it("route 5: Harness Testing launcher (plain non-arc chat) stays idle-off unless explicit or in a pretend arc", async () => {
    const plainLauncher = createTeamChatHarness({
      starterKey: LAUNCHER,
      seed: { [LAUNCHER]: { sessionId: "s-launcher", updatedAt: 1 } },
    });

    const plain = await plainLauncher.execute({
      action: "start",
      agentId: "general",
      title: "4.0.38 helper check",
      message: "Run a quick probe.",
    });
    expect(plain.details).toMatchObject({ status: "accepted" });
    const plainStarted = plainLauncher.rowsAtDelivery[0];
    expect(plainStarted?.entry?.compaction).toBeUndefined();
    expect(
      resolveCompactionSettings({
        config: baseConfig(),
        sessionKey: plainStarted.key,
        entry: plainStarted.entry,
      }).idle.enabled,
    ).toBe(false);

    const explicit = await plainLauncher.execute({
      action: "start",
      agentId: "general",
      title: "Idle live proof",
      message: "Test idle compaction.",
      compaction: { idle: { enabled: true, percent: 1 } },
    });
    expect(explicit.details).toMatchObject({ status: "accepted" });
    expect(plainLauncher.rowsAtDelivery[1]?.entry?.compaction).toEqual({ idle: { enabled: true, percent: 1 } });

    const pretendArc = createTeamChatHarness({
      starterKey: LAUNCHER,
      seed: {
        [LAUNCHER]: {
          sessionId: "s-pretend-arc",
          updatedAt: 1,
          arcApprovedAt: 1_795_850_000_000,
        },
      },
    });
    const pretendHelper = await pretendArc.execute({
      action: "start",
      agentId: "general",
      title: "Pretend arc helper",
      message: "Act as an arc helper.",
    });
    expect(pretendHelper.details).toMatchObject({ status: "accepted" });
    expect(pretendArc.rowsAtDelivery[0]?.entry?.compaction).toEqual({ idle: { enabled: true, percent: 35 } });
  });

  it("route 6: coding harness (acp:*) started inside an arc stays excluded", async () => {
    const store: Record<string, SessionEntry> = {
      [ARC_ROOT]: arcRootEntry(),
      [OPS_LEAD]: opsLeadEntry(),
    };
    const harnessKey = "agent:agy-pc:acp:0a3f7c92-c4d7-4775-9d19-bd8e503e1166";

    const applied = await applySessionsPatchToStore({
      cfg: baseConfig(),
      store,
      storeKey: harnessKey,
      patch: { key: harnessKey, spawnedBy: OPS_LEAD },
    });

    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.entry.compaction).toBeUndefined();
    }
  });

  it("route 7: Flowdown flow agent sessions stay excluded from arc idle compaction", () => {
    const flowSessionKey = openFlowRuntimeAgentSession({
      run: { id: "run-42", projectId: "player-one" },
      agentId: "general",
      callId: "call_1",
      deps: { setSessionProjectId: () => {} },
    });

    expect(
      resolveCompactionSettings({ config: baseConfig(), sessionKey: flowSessionKey, entry: undefined }).idle.enabled,
    ).toBe(false);
    expect(
      resolveCompactionSettings({ config: baseConfig(), sessionKey: "agent:general:flowdown:run-42", entry: undefined })
        .idle.enabled,
    ).toBe(false);
  });

  it("respects operator config overrides and never re-stamps after compaction is cleared", async () => {
    const childKey = "agent:daedalus:subagent:a2a-cleared-check";
    const offStore: Record<string, SessionEntry> = { [ARC_ROOT]: arcRootEntry(), [OPS_LEAD]: opsLeadEntry() };
    const offCfg = baseConfig({ idle: { enabled: false } });
    const offApplied = await applySessionsPatchToStore({
      cfg: offCfg,
      store: offStore,
      storeKey: childKey,
      patch: { key: childKey, spawnedBy: OPS_LEAD },
    });
    expect(offApplied.ok).toBe(true);
    if (offApplied.ok) {
      expect(offApplied.entry.compaction).toBeUndefined();
    }

    const customPercentStore: Record<string, SessionEntry> = { [ARC_ROOT]: arcRootEntry(), [OPS_LEAD]: opsLeadEntry() };
    const customPercentCfg = baseConfig({ idle: { percent: 45 } });
    const pctApplied = await applySessionsPatchToStore({
      cfg: customPercentCfg,
      store: customPercentStore,
      storeKey: childKey,
      patch: { key: childKey, spawnedBy: OPS_LEAD },
    });
    expect(pctApplied.ok).toBe(true);
    if (pctApplied.ok) {
      expect(pctApplied.entry.compaction).toEqual({ idle: { enabled: true } });
      expect(
        resolveCompactionSettings({ config: customPercentCfg, sessionKey: childKey, entry: pctApplied.entry }),
      ).toMatchObject({
        idle: { enabled: true, percent: 45 },
        source: { idleEnabled: "session", idlePercent: "config" },
      });
    }

    // Subsequent clear or unrelated patch never re-stamps the 35% default.
    const clearStore: Record<string, SessionEntry> = { [ARC_ROOT]: arcRootEntry(), [OPS_LEAD]: opsLeadEntry() };
    await applySessionsPatchToStore({
      cfg: baseConfig(),
      store: clearStore,
      storeKey: childKey,
      patch: { key: childKey, spawnedBy: OPS_LEAD },
    });
    expect(clearStore[childKey]?.compaction).toEqual({ idle: { enabled: true, percent: 35 } });

    await applySessionsPatchToStore({
      cfg: baseConfig(),
      store: clearStore,
      storeKey: childKey,
      patch: { key: childKey, compaction: null },
    });
    expect(clearStore[childKey]?.compaction).toBeUndefined();

    await applySessionsPatchToStore({
      cfg: baseConfig(),
      store: clearStore,
      storeKey: childKey,
      patch: { key: childKey, label: "renamed-worker" },
    });
    expect(clearStore[childKey]?.compaction).toBeUndefined();
  });

  it("finds an arc root across per-agent SQLite session stores (cross-agent point read)", async () => {
    const storeTemplate = path.join(tempDir, "agents", "{agentId}", "sessions", "sessions.json");
    const cfg = {
      ...baseConfig(),
      session: { mainKey: "main", scope: "per-sender", store: storeTemplate },
    } as PlayerOneConfig;
    activeConfig = cfg;

    // Persist the arc operator chat in `main`'s SQLite store only; `store` passed to
    // applySessionsPatchToStore contains only the new `daedalus` child (production shape).
    const mainStorePath = resolveStorePath(storeTemplate, { agentId: "main" });
    await SessionStore.upsert(mainStorePath, ARC_ROOT, arcRootEntry());

    const childKey = "agent:daedalus:subagent:a2a-cross-store";
    const childStore: Record<string, SessionEntry> = {};
    const applied = await applySessionsPatchToStore({
      cfg,
      store: childStore,
      storeKey: childKey,
      patch: { key: childKey, spawnedBy: ARC_ROOT },
    });

    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.entry.compaction).toEqual({ idle: { enabled: true, percent: 35 } });
    }
  });

  it("stamps 35% on a dashboard-created child under an arc and excludes Engram memory sessions", async () => {
    const store: Record<string, SessionEntry> = { [ARC_ROOT]: arcRootEntry() };
    const dashboardChildKey = "agent:general:aa:child-under-arc";
    const created = await applySessionsPatchToStore({
      cfg: baseConfig(),
      store,
      storeKey: dashboardChildKey,
      patch: { key: dashboardChildKey },
      parentSessionKey: ARC_ROOT,
    });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.entry.compaction).toEqual({ idle: { enabled: true, percent: 35 } });
    }

    const engramKey = "agent:engram:subagent:sleep-1";
    const engram = await applySessionsPatchToStore({
      cfg: baseConfig(),
      store,
      storeKey: engramKey,
      patch: { key: engramKey, spawnedBy: ARC_ROOT },
    });
    expect(engram.ok).toBe(true);
    if (engram.ok) {
      expect(engram.entry.compaction).toBeUndefined();
    }
  });
});
