import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HelperModelChooser } from "../../agents/routing/helper-model.runtime.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { validateAgentParams } from "../../gateway/protocol/index.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import type { ArcTeamFields } from "../../sessions/arc-team.js";
import {
  buildTeamChatInboundSystemContext,
  type TeamChatCausalChain,
  type TeamChatRecord,
} from "../../sessions/team-chat.js";
import { placeWork, type PlacementDeps } from "../../teams/placement/placement.runtime.js";
import { chooserOf, judgeOf, LEGAL, OPS, testAgents } from "../../teams/placement/placement.test-helpers.js";
import type { PlacementRequest } from "../../teams/placement/types.js";
import type { Team } from "../../teams/types.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";

/**
 * Core teams on `teammate` start (private-repo/1p/plans/teams/PLAN.md, "Team
 * and role on a chat" and "Placing work"): a start that names no agent is
 * placed and started as if named, the new chat's team and role are written and
 * told once, a chat's helpers stay in its team, and a start that names its
 * agent is unchanged. The placement service runs for real with its model
 * stood in for (`teams/placement/placement.runtime.test.ts` pins its rules).
 */

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");
const { placementView } = await import("./start-team.js");

const AGENTS = ["main", "lex", "opal", "dot", "general"];
let projectAgents = new Set(AGENTS);
let tempDir = "";

// Every log record, as the file logger is handed it. Registered before any
// line is written: a subsystem logger takes its transports when it first logs.
const records: string[] = [];
const logged = (evt: string) => records.filter((record) => record.includes(`"evt":"${evt}"`));
let unregisterLog: () => void = () => undefined;
let logDir = "";

beforeAll(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-placement-log-"));
  setLoggerOverride({ level: "info", file: path.join(logDir, "gateway.log") });
  unregisterLog = registerLogTransport((record) => {
    records.push(JSON.stringify(record));
  });
});

afterAll(() => {
  unregisterLog();
  resetLogger();
  fs.rmSync(logDir, { recursive: true, force: true });
});

beforeEach(() => {
  records.length = 0;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-placement-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  projectAgents = new Set(AGENTS);
  __testing.setAgentProjectScopeResolver(() => ({ projectId: "project-1", agentIds: projectAgents }));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const config = {
  agents: { list: AGENTS.map((id) => ({ id })) },
  tools: { sessions: { visibility: "all" } },
  session: { agentToAgent: { maxPingPongTurns: 7 } },
} as PlayerOneConfig;

const STARTER = "agent:main:subagent:contracts";

function harness(
  params: {
    starter?: Partial<SessionEntry>;
    fits?: Record<string, number>;
    chain?: TeamChatCausalChain;
    /** The project's teams as the store answers them, or a store that fails. */
    teams?: () => readonly Team[];
    /** The placement service's own deps, over the decision model the fits stand in for. */
    placement?: Partial<PlacementDeps>;
  } = {},
) {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const delivered: DeliverSessionInputParams[] = [];
  const arcWrites: Array<Record<string, unknown>> = [];
  const teamWrites: Array<{ sessionKey: string; team: string }> = [];
  const placed: PlacementRequest[] = [];
  const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
    calls.push(request);
    return { ok: true };
  });
  const rows: Record<string, Partial<SessionEntry>> = { [STARTER]: params.starter ?? {} };
  const listTeams = vi.fn(params.teams ?? (() => [LEGAL, OPS]));
  const execute = createAgentChatRuntime(
    {
      agentSessionKey: STARTER,
      config,
      ...(params.chain ? { teamChatChain: params.chain } : {}),
      callGateway: gateway as never,
      // The starter's row, read as the requester check reads it.
      loadSessionEntry: ((sessionKey: string) => ({
        cfg: config,
        canonicalKey: sessionKey,
        entry: rows[sessionKey],
      })) as never,
    },
    {
      deliverSessionInput: vi.fn(async (input: DeliverSessionInputParams) => {
        delivered.push(input);
        return { deliveryId: `delivery-${delivered.length}`, status: "queued" as const };
      }),
      inheritSessionProjectId: vi.fn(() => "project-1"),
      arcTeams: {
        read: (key) => rows[key] as ArcTeamFields | undefined,
        write: vi.fn(async (write) => {
          arcWrites.push(write);
          return true;
        }),
        findLead: vi.fn(() => null),
      },
      teams: {
        list: listTeams,
        writeSessionTeam: vi.fn(async (write) => {
          teamWrites.push(write);
          return true;
        }),
        place: vi.fn(async (request: PlacementRequest) => {
          placed.push(request);
          return placeWork(request, {
            chooser: () => chooserOf("judgement"),
            judge: judgeOf(params.fits ?? { lex: 0.9, opal: 0.3 }),
            runChat: vi.fn() as never,
            agents: testAgents,
            ...params.placement,
          });
        }),
      },
    },
  );
  const created = () => calls.filter((call) => call.method === "sessions.create").map((call) => call.params?.agentId);
  /** The team-chat record a delivery carried to the new chat. */
  const record = (index = 0): TeamChatRecord | undefined => {
    const input = delivered[index]?.input;
    return input?.kind === "user" ? input.teamChat?.record : undefined;
  };
  return { execute, calls, created, record, arcWrites, teamWrites, placed, delivered, listTeams };
}

const start = (extra: Record<string, unknown> = {}) => ({
  action: "start",
  title: "Contract review",
  description: "Check an NDA.",
  message: "Review the attached NDA for risks.",
  ...extra,
});

describe("a start placed on an agent whose own first model is set to a coding harness", () => {
  const routeLexTo = (model: string) =>
    writeRoutingTable({
      rules: [{ id: "agent-lex", when: [{ provider: "agent", value: "lex" }], use: { models: [model] } }],
    });

  beforeEach(() => setRoutingDbPathForTests(path.join(tempDir, "routing.db")));
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("tells the starter that the chat runs on Arc, and how to get the harness", async () => {
    routeLexTo("anthropic/claude-opus-4-6[harness=claude]");
    const result = await harness({ starter: { team: LEGAL.id } }).execute(start());
    expect(result.details).toMatchObject({
      status: "accepted",
      warning: expect.stringMatching(
        /^The new chat runs on Arc, though lex's first model is set to Claude Code: .*agentId\.$/,
      ),
    });
  });

  it("says nothing when that model names Arc or no harness", async () => {
    for (const model of ["anthropic/claude-opus-4-6[harness=arc]", "anthropic/claude-opus-4-6"]) {
      routeLexTo(model);
      const result = await harness({ starter: { team: LEGAL.id } }).execute(start());
      expect(result.details, model).not.toHaveProperty("warning");
    }
  });
});

describe("a start that names no agent", () => {
  it("starts the agent placement chose, in its team and as its member's role there, and says so", async () => {
    const { execute, created, record, arcWrites, teamWrites, placed } = harness({ starter: { team: LEGAL.id } });
    const result = await execute(start());

    expect(result.details).toMatchObject({
      status: "accepted",
      sessionKey: expect.stringMatching(/^agent:lex:subagent:a2a-/),
      team: { id: LEGAL.id, name: "Legal" },
      role: "reviewer",
      placement: {
        chosen: { agentId: "lex", team: "Legal", role: "reviewer", fit: 0.9 },
        decidedBy: "decision model",
        model: "typesafe/jev-1.13.0",
        considered: "team Legal",
        next: [{ agentId: "opal", team: "Legal", role: "worker", fit: 0.3 }],
        notInProject: expect.stringContaining("ana (Legal)"),
      },
    });
    expect(created()).toEqual(["lex"]);
    // The brief is what the call carries.
    expect(placed[0]?.brief).toEqual({
      title: "Contract review",
      description: "Check an NDA.",
      message: "Review the attached NDA for risks.",
    });
    // The new session's team and its role are on its row: the member's role, never its title.
    expect(teamWrites).toEqual([{ sessionKey: expect.stringMatching(/^agent:lex:/), team: LEGAL.id }]);
    expect(arcWrites).toEqual([{ sessionKey: expect.stringMatching(/^agent:lex:/), role: "reviewer" }]);
    expect(record()?.team).toEqual({ id: LEGAL.id, name: "Legal", role: "reviewer" });
  });

  // The durable queue hands each delivery to the `agent` method, which refuses
  // a property its schema does not declare: a record the start writes must be
  // one it accepts, or the start is accepted and its message never runs.
  it("delivers a first message the agent method accepts, with its team, its chain and its origin", async () => {
    const { execute, record, delivered } = harness({
      starter: { team: LEGAL.id },
      chain: { id: "chain-1", hop: 1 },
    });
    await execute(start());

    expect(record()?.chain).toEqual({ id: "chain-1", hop: 2 });
    expect(record()?.team).toEqual({ id: LEGAL.id, name: "Legal", role: "reviewer" });
    const input = delivered[0]?.input;
    const provenance = input?.kind === "user" ? input.inputProvenance : undefined;
    expect(provenance).toMatchObject({ kind: "inter_session", sourceTool: "teammate" });
    expect(
      validateAgentParams({
        message: "Review the attached NDA for risks.",
        sessionKey: record()?.toSessionKey,
        idempotencyKey: "delivery-1",
        teamChat: { record: record() },
        inputProvenance: { ...provenance, origin: "contact" },
      }),
    ).toBe(true);
  });

  it("tells the new chat its team and role once, on the start's message, and never again", async () => {
    const { execute, record } = harness({ starter: { team: LEGAL.id } });
    const started = await execute(start());
    const sessionKey = (started.details as { sessionKey: string }).sessionKey;
    await execute({ action: "send", sessionKey, message: "One more clause." });

    expect(buildTeamChatInboundSystemContext(record(0))).toMatch(
      /^You work in team "Legal" as reviewer; team_list shows its members\./,
    );
    expect(record(1)).toBeDefined();
    expect(record(1)?.team).toBeUndefined();
    expect(buildTeamChatInboundSystemContext(record(1))).not.toContain("You work in team");
  });

  it("with no clear fit starts General as the fallback, and lists the closest", async () => {
    const { execute, created } = harness({ starter: { team: LEGAL.id }, fits: { lex: 0.3, opal: 0.2 } });
    const result = await execute(start());

    expect(created()).toEqual(["general"]);
    expect(result.details).toMatchObject({
      status: "accepted",
      sessionKey: expect.stringMatching(/^agent:general:/),
      // General is no member of Legal: it stays in the starter's team, with no role there.
      team: { id: LEGAL.id, name: "Legal" },
      placement: {
        chosen: { agentId: "general" },
        decidedBy: "fallback",
        closest: [
          { agentId: "lex", fit: 0.3 },
          { agentId: "opal", fit: 0.2 },
        ],
        note: expect.stringContaining(
          "No one in team Legal clearly fits this work, so General was started as the fallback.",
        ),
      },
    });
    expect(result.details).not.toHaveProperty("role");
  });

  it("with no General in the project starts nothing, returns the closest, and names the wider choice", async () => {
    const { execute, created } = harness({ starter: { team: LEGAL.id }, fits: { lex: 0.3 } });
    projectAgents = new Set(AGENTS.filter((agentId) => agentId !== "general"));
    const result = await execute(start());

    expect(created()).toEqual([]);
    expect(result.details).toMatchObject({
      status: "not_placed",
      placement: {
        decidedBy: "fallback",
        closest: [
          { agentId: "lex", fit: 0.3 },
          { agentId: "opal", fit: 0.1 },
        ],
        note: expect.stringMatching(
          /cannot be started from here, so nothing was started\. Name the agent with agentId to start one\. For a wider choice, start again with a team named in team \(team_list\), or with among "my_teams" or "any"\.$/,
        ),
      },
    });
    expect(result.details).not.toHaveProperty("sessionKey");
  });

  it.each([
    ["with no agent", { team: "team-ui" }],
    ["beside a named agent", { team: "team-ui", agentId: "lex" }],
  ])("is refused when team names no team (%s), pointing to arcDivision, nothing created", async (_case, extra) => {
    const { execute, created } = harness();
    const result = await execute(start(extra));
    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("An arc's own division is arcDivision, not team."),
    });
    expect(created()).toEqual([]);
  });

  it("is placed within a team it names, by name, from a chat in no team", async () => {
    const { execute, created } = harness({ fits: { dot: 0.8 } });
    const result = await execute(start({ team: "ops" }));

    expect(created()).toEqual(["dot"]);
    expect(result.details).toMatchObject({ team: { id: OPS.id, name: "Ops" }, role: "specialist" });
  });

  it("within a team it names, with no clear fit, says to leave team out for a wider choice", async () => {
    const { execute, created } = harness({ fits: { dot: 0.1 } });
    const result = await execute(start({ team: "ops" }));

    expect(created()).toEqual(["general"]);
    expect((result.details as { placement: { note: string } }).placement.note).toBe(
      'No one in team Ops clearly fits this work, so General was started as the fallback. For a wider choice, start again with another team in team (team_list), or without team, with among "my_teams" or "any".',
    );
  });

  it("among any, with no clear fit, says no agent the caller can start fits", async () => {
    const { execute, created } = harness({ starter: { team: LEGAL.id }, fits: {} });
    const result = await execute(start({ among: "any" }));

    expect(created()).toEqual(["general"]);
    expect((result.details as { placement: { note: string } }).placement.note).toBe(
      "No agent you can start in this project clearly fits this work, so General was started as the fallback.",
    );
  });

  it("among any considers every agent the caller can start, and the chat stays in its starter's team", async () => {
    const { execute, created, placed } = harness({ starter: { team: LEGAL.id }, fits: { dot: 0.8 } });
    const result = await execute(start({ among: "any" }));

    expect(placed[0]?.among).toBe("any");
    expect(created()).toEqual(["dot"]);
    // dot is no member of Legal: the chat stays in Legal, with no role from it.
    expect(result.details).toMatchObject({
      team: { id: LEGAL.id },
      placement: { considered: expect.stringMatching(/^every agent/) },
    });
    expect(result.details).not.toHaveProperty("role");
  });

  it("still lets auto choose the new chat's model", async () => {
    const { execute, calls, created } = harness({ starter: { team: LEGAL.id } });
    await execute(start({ auto: true }));

    expect(created()).toEqual(["lex"]);
    expect(calls).toContainEqual(
      expect.objectContaining({ method: "sessions.patch", params: expect.objectContaining({ autoModel: true }) }),
    );
  });

  // The placement model only picks who, so a key stays hidden there. The recipient gets the message as it was written.
  it("hides a key from the placement model and hands it to the recipient as written", async () => {
    const { execute, placed, delivered } = harness({ starter: { team: LEGAL.id } });
    const secret = "sk-shakedown0006abcdef"; // secret-scan-ok: a redaction fixture, not a credential
    const message = `Review the NDA. The vendor key is ${secret}.`;
    await execute(start({ message }));

    expect(placed[0]?.brief.message).not.toContain(secret);
    expect(placed[0]?.brief.message).toContain("Review the NDA.");
    const input = delivered[0]?.input;
    expect(input?.kind === "user" ? input.text : undefined).toContain(message);
  });

  // A malformed call waits for, and pays for, no model.
  it.each([
    ["auto beside a model", { auto: true, model: "anthropic/claude-haiku" }, /^auto chooses the model and the effort/],
    ["an effort that is not a level", { effort: "enormous" }, /^Effort level "enormous" is not a level/],
    ["pinnedFiles that is not a list", { pinnedFiles: "notes.md" }, /^pinnedFiles must be an array/],
    ["an empty role", { role: " " }, /^role must be a word or two/],
  ])("with %s is refused before placement asks a model", async (_case, extra, error) => {
    const { execute, created, placed } = harness({ starter: { team: LEGAL.id } });
    const result = await execute(start(extra));

    expect(result.details).toMatchObject({ status: "error", error: expect.stringMatching(error) });
    expect(placed).toEqual([]);
    expect(created()).toEqual([]);
  });

  // One rule at every size (private-repo 1p/plans/arc/sections/02-the-tree.md,
  // "Positions"): inside an arc a start names the agent, a team or nothing, and
  // the last two are placed as they are outside one. The session placement
  // chose joins the division as a named one would.
  const MANAGER = { arcTeam: "team-arc", role: "manager", arcTeamsLed: ["team-ui"], team: LEGAL.id };
  it.each([
    {
      what: "names nothing, from a manager leading a division",
      starter: MANAGER,
      extra: {},
      agentId: "lex",
      division: { team: "team-ui", role: "worker" },
    },
    {
      what: "names a team, from a manager leading a division",
      starter: MANAGER,
      extra: { team: "Ops" },
      agentId: "dot",
      division: { team: "team-ui", role: "worker" },
    },
    {
      what: "names the division it founds, from the main chat",
      starter: {},
      extra: { arcDivision: "team-arc", role: "manager" },
      agentId: "lex",
      // A new id founds a division the new session leads (the protocol, after test 5).
      division: { team: "team-arc", role: "manager", teamsLed: ["team-arc"] },
    },
  ])("inside an arc, a start that $what is placed and joins the division", async (row) => {
    const { execute, created, placed, arcWrites } = harness({ starter: row.starter, fits: { lex: 0.9, dot: 0.8 } });
    const result = await execute(start(row.extra));

    expect(placed).toHaveLength(1);
    expect(created()).toEqual([row.agentId]);
    expect(result.details).toMatchObject({
      status: "accepted",
      arcDivision: row.division.team,
      role: row.division.role,
      placement: { chosen: { agentId: row.agentId } },
    });
    expect(arcWrites).toEqual([
      { sessionKey: expect.stringMatching(new RegExp(`^agent:${row.agentId}:`)), ...row.division },
    ]);
  });
});

describe("a start that names its agent", () => {
  it("is unchanged: nothing is placed, and a chat in no team starts one in no team", async () => {
    const { execute, created, placed, teamWrites } = harness();
    const result = await execute(start({ agentId: "opal" }));

    expect(created()).toEqual(["opal"]);
    expect(placed).toEqual([]);
    expect(teamWrites).toEqual([]);
    expect(result.details).toMatchObject({ status: "accepted" });
    expect(result.details).not.toHaveProperty("team");
    expect(result.details).not.toHaveProperty("placement");
  });

  it("from a chat in a team stays in that team, as its member's role there", async () => {
    const { execute, teamWrites, arcWrites, record } = harness({ starter: { team: LEGAL.id } });
    const result = await execute(start({ agentId: "opal" }));

    expect(result.details).toMatchObject({ status: "accepted", team: { id: LEGAL.id, name: "Legal" }, role: "worker" });
    expect(result.details).not.toHaveProperty("placement");
    expect(teamWrites).toEqual([{ sessionKey: expect.stringMatching(/^agent:opal:/), team: LEGAL.id }]);
    expect(arcWrites).toEqual([{ sessionKey: expect.stringMatching(/^agent:opal:/), role: "worker" }]);
    expect(record()?.team).toEqual({ id: LEGAL.id, name: "Legal", role: "worker" });
  });

  it("keeps the role the start names over its member's role, and is told only the team", async () => {
    const { execute, record } = harness({ starter: { team: LEGAL.id } });
    const result = await execute(start({ agentId: "lex", role: "lead" }));

    expect(result.details).toMatchObject({ team: { id: LEGAL.id }, role: "lead" });
    // lead is not lex's role in Legal (reviewer), so the chat is not told it is one.
    expect(record()?.team).toEqual({ id: LEGAL.id, name: "Legal" });
  });

  it("inside an arc takes Arc's role, never its member's role in a team, and is told only the team", async () => {
    const { execute, record } = harness({
      starter: { arcTeam: "team-arc", role: "manager", arcTeamsLed: ["team-ui"], team: LEGAL.id },
    });
    const result = await execute(start({ agentId: "lex" }));

    expect(result.details).toMatchObject({
      status: "accepted",
      arcDivision: "team-ui",
      role: "worker",
      team: { id: LEGAL.id, name: "Legal" },
    });
    // worker is the arc's role; lex's role in Legal is reviewer.
    expect(record()?.team).toEqual({ id: LEGAL.id, name: "Legal" });
    expect(buildTeamChatInboundSystemContext(record())).toMatch(
      /^You work in team "Legal"; team_list shows its members\./,
    );
  });
});

describe("what the result says of placement", () => {
  it("how many could have been considered when the cap cut, and no closest when the model scored no one", () => {
    const view = placementView(
      {
        scope: {
          among: "any",
          teams: [],
          candidates: Array.from({ length: 50 }, (_, index) => ({ agentId: `agent-${index}` })),
          uncapped: 73,
          notInProject: [],
          wider: [],
        },
        chosen: { agentId: "general" },
        decidedBy: "fallback",
        model: "anthropic/claude-haiku",
        next: [],
        fallback: { reason: "not-scored" },
      },
      "main",
      false,
    );

    expect(view).toEqual({
      chosen: { agentId: "general" },
      decidedBy: "fallback",
      model: "anthropic/claude-haiku",
      considered: "every agent you can start in this project: the first 50 of 73",
      note: "No agent you can start in this project was scored: the model's answer named no one, so General was started as the fallback.",
    });
  });
});

describe("the start's team arguments are refused, with the alternative", () => {
  it.each([
    ["among beside an agent", { agentId: "lex", among: "team" }, /^among says whom placement considers/],
    ["team and among together", { team: "Legal", among: "any" }, /^Give team or among, not both/],
    ["an among that is not one of the three", { among: "everyone" }, /^among must be "team", "my_teams" or "any"\.$/],
  ])("%s", async (_case, extra, error) => {
    const { execute, created, placed } = harness({ starter: { team: LEGAL.id } });
    const result = await execute(start(extra));

    expect(result.details).toMatchObject({ status: "error", error: expect.stringMatching(error) });
    expect(placed).toEqual([]);
    expect(created()).toEqual([]);
  });

  it.each([["team"], ["among"]])("send refuses %s: only start names it", async (key) => {
    const { execute } = harness();
    const result = await execute({ action: "send", sessionKey: "agent:opal:subagent:w1", message: "Go.", [key]: "x" });

    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringMatching(new RegExp(`^send does not accept ${key}\\. `)),
    });
  });
});

// A team is advice. A start that names its agent worked before teams and
// never depends on the teams store; a start to be placed refuses with a
// sentence before it knows whom to consider, and falls back to General after.
describe("when what placement reads fails", () => {
  const unreadable = () => {
    throw new Error("database is locked");
  };

  it("a start that names its agent from a chat in a team starts it in no team, with one warning", async () => {
    const { execute, created, teamWrites } = harness({ starter: { team: LEGAL.id }, teams: unreadable });
    const result = await execute(start({ agentId: "opal" }));

    expect(result.details).toMatchObject({ status: "accepted", sessionKey: expect.stringMatching(/^agent:opal:/) });
    expect(result.details).not.toHaveProperty("team");
    expect(created()).toEqual(["opal"]);
    expect(teamWrites).toEqual([]);
    expect(logged("start-team-unread")).toHaveLength(1);
  });

  it.each([
    ["the teams", { teams: unreadable }, "database is locked"],
    ["the agents", { placement: { agents: unreadable } }, "database is locked"],
  ])("a start to be placed is refused with a sentence when %s cannot be read", async (_case, extra, reason) => {
    const { execute, created } = harness({ starter: { team: LEGAL.id }, ...extra });
    const result = await execute(start());

    expect(result.details).toEqual({
      status: "error",
      error: `Placement could not read who to consider (${reason}). Name the agent with agentId to start one. No session was created.`,
    });
    expect(created()).toEqual([]);
  });

  it("a start to be placed is refused with a sentence when the project cannot be read", async () => {
    __testing.setAgentProjectScopeResolver(() => {
      throw new Error("projects store unreadable");
    });
    const { execute, created } = harness({ starter: { team: LEGAL.id } });
    const result = await execute(start());

    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^Placement could not read who to consider \(projects store unreadable\)\./),
    });
    expect(created()).toEqual([]);
  });

  it.each([
    [
      "the model choice throws",
      {
        chooser: (): HelperModelChooser => ({
          choose: () => {
            throw new Error("routing table unreadable");
          },
          noModelReason: () => undefined,
        }),
      },
      "routing table unreadable",
    ],
    [
      "the chat route throws",
      {
        chooser: () => chooserOf("chat"),
        runChat: vi.fn(async () => {
          throw new Error("chat route crashed");
        }) as never,
      },
      "chat route crashed",
    ],
  ])(
    "once whom to consider is known, General takes the work when %s, with the reason",
    async (_case, extra, reason) => {
      const { execute, created } = harness({ starter: { team: LEGAL.id }, placement: extra });
      const result = await execute(start());

      expect(created()).toEqual(["general"]);
      expect(result.details).toMatchObject({
        status: "accepted",
        placement: {
          chosen: { agentId: "general" },
          decidedBy: "fallback",
          note: `Placement could not ask a model (${reason}), so General was started as the fallback.`,
        },
      });
    },
  );
});

describe("the teams a start reads", () => {
  it("a named agent with a team that is not the starter's starts in the team named, as its member's role there", async () => {
    const { execute, created, placed, teamWrites, record } = harness({ starter: { team: LEGAL.id } });
    const result = await execute(start({ agentId: "dot", team: "Ops" }));

    expect(created()).toEqual(["dot"]);
    expect(placed).toEqual([]);
    expect(result.details).toMatchObject({ status: "accepted", team: { id: OPS.id, name: "Ops" }, role: "specialist" });
    expect(teamWrites).toEqual([{ sessionKey: expect.stringMatching(/^agent:dot:/), team: OPS.id }]);
    expect(record()?.team).toEqual({ id: OPS.id, name: "Ops", role: "specialist" });
  });

  it("a named start from a chat in no team reads neither the teams nor, for its team, the project", async () => {
    const scope = vi.fn(() => ({ projectId: "project-1", agentIds: projectAgents }));
    __testing.setAgentProjectScopeResolver(scope);
    const { execute, created, listTeams } = harness();
    await execute(start({ agentId: "opal" }));

    expect(created()).toEqual(["opal"]);
    expect(listTeams).not.toHaveBeenCalled();
    // The one read is the target's project check, which every named start has made since before teams.
    expect(scope).toHaveBeenCalledTimes(1);

    // The control: from a chat in a team, the same start reads both for its team.
    const fromTeam = harness({ starter: { team: LEGAL.id } });
    await fromTeam.execute(start({ agentId: "opal" }));
    expect(fromTeam.listTeams).toHaveBeenCalledTimes(1);
    expect(scope).toHaveBeenCalledTimes(3);
  });

  // Legal is gone from the project's teams: deleted, or unlinked from the project.
  it("with the starter's team gone, a named start still starts, in no team", async () => {
    const { execute, created, teamWrites } = harness({ starter: { team: LEGAL.id }, teams: () => [OPS] });
    const result = await execute(start({ agentId: "lex" }));

    expect(created()).toEqual(["lex"]);
    expect(result.details).toMatchObject({ status: "accepted" });
    expect(result.details).not.toHaveProperty("team");
    expect(teamWrites).toEqual([]);
  });

  it("with the starter's team gone, a placed start is placed as from a chat in no team", async () => {
    const gone = harness({ starter: { team: LEGAL.id }, teams: () => [OPS], fits: { dot: 0.8 } });
    const none = harness({ teams: () => [OPS], fits: { dot: 0.8 } });
    const fromGone = await gone.execute(start());
    const fromNone = await none.execute(start());

    expect(gone.placed[0]).not.toHaveProperty("chatTeamId");
    expect(gone.created()).toEqual(["dot"]);
    expect((fromGone.details as { placement: unknown }).placement).toEqual(
      (fromNone.details as { placement: unknown }).placement,
    );
    expect(fromGone.details).toMatchObject({
      team: { id: OPS.id, name: "Ops" },
      placement: { considered: "your teams (Ops)", chosen: { agentId: "dot", team: "Ops" } },
    });
  });
});

describe("the placement's log line", () => {
  const MARKER = "zq-placement-brief-marker";

  it("is written once for each placement, and carries no word of the title, description or message", async () => {
    const { execute } = harness({ starter: { team: LEGAL.id } });
    await execute(start({ title: `Title ${MARKER}`, description: `About ${MARKER}`, message: `Review ${MARKER}.` }));

    // The control: the capture hears the placement's own line.
    expect(logged("team-placement")).toHaveLength(1);
    expect(logged("team-placement")[0]).toContain('"briefLen"');
    expect(records.join("\n")).not.toContain(MARKER);

    // A fallback is a placement too, and is logged once as well.
    records.length = 0;
    const fallback = harness({ starter: { team: LEGAL.id }, fits: { lex: 0.1, opal: 0.1 } });
    await fallback.execute(start({ message: `Review ${MARKER}.` }));
    expect(logged("team-placement")).toHaveLength(1);
    expect(logged("team-placement")[0]).toContain('"fallback":"no-fit"');
    expect(records.join("\n")).not.toContain(MARKER);
  });
});
