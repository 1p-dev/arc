import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { __testing as turnChainTesting, recordTeamChatStart } from "../../sessions/team-chat-turn-chain.js";
import { buildTeamChatInboundSystemContext, TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import type { PlacementRequest } from "../../teams/placement/types.js";
import { __testing as teamChatTesting } from "../team-chat/runtime.js";
import { toolSummaryLine } from "./policy/tools-load.js";
import { getTool } from "./registry/catalog.js";
import { tableSummaryFor } from "./registry/tool-summaries.js";
import { createTeammateTool } from "./teammate-tool.js";

// Placement stood in for at the start's deps, where the runtime takes it:
// the tool and the runtime run for real up to it.
const placement = vi.hoisted(() => ({ requests: [] as unknown[] }));
vi.mock("../team-chat/start-team.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../team-chat/start-team.js")>();
  return {
    ...original,
    START_TEAM_DEPS: {
      ...original.START_TEAM_DEPS,
      list: () => [],
      place: async (request: unknown) => {
        placement.requests.push(request);
        return {
          ok: true,
          outcome: {
            scope: { among: "any", teams: [], candidates: [], notInProject: [], wider: [] },
            decidedBy: "fallback",
            next: [],
            fallback: { reason: "no-candidates" },
          },
        };
      },
    },
  };
});

afterEach(() => {
  placement.requests.length = 0;
  teamChatTesting.setAgentProjectScopeResolver();
  turnChainTesting.reset();
});

const config = {
  tools: {
    sessions: { visibility: "all" },
    agentToAgent: { enabled: true, allow: ["main"] },
  },
} as PlayerOneConfig;

describe("teammate tool", () => {
  // Arc's hand-down skill tells a manager to name `model` and `effort`, or `auto`, in the start
  // call (platform-tests/unit/arc-skill-routes.test.ts pins the wording): a rename fails here.
  it("takes the start call's model, effort and auto", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties;
    for (const parameter of ["model", "effort", "auto"]) {
      expect(properties).toHaveProperty(parameter);
    }
  });

  it("exposes start, send, pin and the wait that is only for an agent on a connected instance", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const schema = tool.parameters as {
      properties?: {
        action?: { anyOf?: Array<{ const?: string }> };
        message?: { description?: string };
        replyTo?: unknown;
      };
    };

    expect(tool.name).toBe("teammate");
    expect(schema.properties?.action?.anyOf?.map((entry) => entry.const)).toEqual([
      "start",
      "send",
      "wait",
      "move",
      "reparent",
      "place",
      "queue",
    ]);
    expect(schema.properties).toHaveProperty("hours");
    expect(tool.description).toContain("wait returns at once and never blocks");
    expect(schema.properties).toHaveProperty("replyTo");
    expect(tool.description).not.toContain("never copy a callback or return sessionKey");
    expect(tool.description).toContain("active target is interrupted or steered");
    expect(tool.description).toContain("idle target starts a turn");
    expect(tool.description).toContain("hopsRemaining");
    // How a send shows is the operator's setting, and the tool names it, so an
    // agent asked to show less changes the setting instead of how it answers.
    expect(tool.description).toContain("How sends show is the operator's team_chat_display setting");
    expect(tool.description).toContain("never narrate, repeat or announce one");
    expect(tool.description).not.toContain("visible in chat");
    expect(tool.description).not.toContain("NO_REPLY");
    expect(tool.description).not.toContain("acknowledge");
    expect(tool.description).not.toContain("Job-tagged");
    expect(schema.properties?.message?.description).toContain(
      "gateway attaches the authoritative sender route separately",
    );
    expect(schema.properties?.message?.description).toContain("do not put a callback or return sessionKey");
    expect(schema.properties?.message?.description).not.toContain("acknowledgement");
  });

  // Protocol test 5b: three agents in two runs never used `move`, because it was the last
  // clause of one long sentence, and the load message ("Now available: - teammate: ...")
  // shows only a description's first sentence. Each action gets a line saying what it does
  // and when to use it, and the first sentence, the catalogue's and the table's name both.
  it("names move and reparent where an agent reads first, each with a line of its own", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const lines = tool.description.split("\n");
    expect(lines.find((line) => line.startsWith("action=move:"))).toContain("without restarting it");
    expect(lines.find((line) => line.startsWith("action=reparent:"))).toContain("a new parent");

    // What a load shows: the first sentence, which a cut at 140 characters would end in a marker.
    for (const description of [tool.description, getTool("teammate")?.description]) {
      const shown = toolSummaryLine(description);
      expect(shown).toMatch(/move a running session to another manager/);
      expect(shown).toMatch(/reparent a division/);
      expect(shown).not.toContain("truncated");
    }
    expect(tableSummaryFor("teammate")).toMatch(/move hands a running session to another manager without a restart/);
    expect(tableSummaryFor("teammate")).toMatch(/reparent gives a division a new parent/);
    expect(tableSummaryFor("teammate")).toMatch(/place detaches finished ones/);
  });

  it("offers start the new session's compaction settings, and says what idle does", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const compaction = (
      tool.parameters as {
        properties?: { compaction?: { description?: string; properties?: Record<string, { description?: string }> } };
      }
    ).properties?.compaction;

    expect(compaction?.description).toMatch(/^start only\. /);
    // The flat fields the compaction tool takes too: one shape for the three tools.
    expect(Object.keys(compaction?.properties ?? {})).toEqual([
      "trigger",
      "triggerPercent",
      "summaryTokens",
      "summaryPercent",
      "idleEnabled",
      "idlePercent",
    ]);
    expect(compaction?.properties?.idleEnabled?.description).toContain("just before the provider's prompt cache");
    expect(compaction?.properties?.idleEnabled?.description).toContain("long-lived worker");
  });

  it("reads arcTeam, the old name of arcDivision, as it before the schema check, which knows only arcDivision", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const prepare = tool.prepareArguments as (args: unknown) => Record<string, unknown>;
    const props = (tool.parameters as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(props)).toContain("arcDivision");
    expect(Object.keys(props)).not.toContain("arcTeam");
    expect(prepare({ action: "start", arcTeam: "team-ui" })).toEqual({ action: "start", arcDivision: "team-ui" });
    expect(prepare({ action: "start", arcTeam: "team-ui", arcDivision: "team-ui" })).toEqual({
      action: "start",
      arcDivision: "team-ui",
    });
    // Two different ids are left as sent, for the check to refuse the old name.
    expect(prepare({ action: "start", arcTeam: "team-ui", arcDivision: "div-ui" })).toEqual({
      action: "start",
      arcTeam: "team-ui",
      arcDivision: "div-ui",
    });
  });

  it("reads a compaction argument in the nested shape onto the flat fields before the schema check", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const prepare = tool.prepareArguments as (args: unknown) => Record<string, unknown>;
    expect(prepare({ action: "start", compaction: { idle: { enabled: true, percent: 30 } } })).toEqual({
      action: "start",
      compaction: { idleEnabled: true, idlePercent: 30 },
    });
  });

  // A start with no agentId is placed (`team-chat/runtime.placement.test.ts`),
  // so the tool no longer refuses it; send still needs its target.
  it("leaves agentId optional on start, and describes the placement that takes its place", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const props = (tool.parameters as { properties: Record<string, { description?: string }> }).properties;

    expect(tool.description).toContain("places the work when it is left off");
    expect(props.agentId?.description).toContain("Left off, the work is placed");
    expect(props.among?.description).toMatch(/^start only, with no agentId: /);
    expect(props.among?.description).toContain("else General");
    expect(props.among?.description).toContain("it never widens itself");
    expect(props.team?.description).toMatch(/^start only\. /);
    expect(props.team?.description).toContain("Not arcDivision");
    // Left out under among my_teams the chat works in the chosen member's team, not this chat's.
    expect(props.team?.description).toContain("Left out: the team it is placed from, else this chat's.");
  });

  it("takes a start with no agentId to placement, and passes on what placement did", async () => {
    teamChatTesting.setAgentProjectScopeResolver(() => ({ projectId: "project-1", agentIds: new Set(["main"]) }));
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const result = await tool.execute("start-placed", {
      action: "start",
      title: "Contract review",
      message: "Review the attached NDA for risks.",
    });

    expect(placement.requests).toHaveLength(1);
    expect((placement.requests[0] as PlacementRequest).brief).toEqual({
      title: "Contract review",
      message: "Review the attached NDA for risks.",
    });
    expect(result.details).toMatchObject({
      status: "not_placed",
      placement: { decidedBy: "fallback", considered: "every agent you can start in this project" },
    });
    expect((result.details as { error?: unknown }).error).toBeUndefined();
  });

  it("requires a sessionKey or label for send", async () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });

    await expect(tool.execute("send-1", { action: "send", message: "Hello" })).resolves.toMatchObject({
      details: { status: "error", error: "sessionKey or label is required for send." },
    });
    await expect(
      tool.execute("send-2", {
        action: "send",
        agentId: "researcher",
        sessionKey: "agent:researcher:main",
        message: "Hello",
      }),
    ).resolves.toMatchObject({
      details: {
        status: "error",
        error: expect.stringContaining("send does not accept agentId."),
      },
    });
  });

  it("still requires a message for start and send, now that the schema lets wait omit it", async () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });

    await expect(
      tool.execute("start-no-message", { action: "start", agentId: "researcher", title: "Test job" }),
    ).resolves.toMatchObject({ details: { status: "error", error: "message is required for start." } });
    await expect(
      tool.execute("send-no-message", { action: "send", sessionKey: "agent:researcher:main", message: "   " }),
    ).resolves.toMatchObject({ details: { status: "error", error: "message is required for send." } });
  });

  // Where every session is the same agent, the title is what tells a person
  // one from another (the team tree, a team-chat card), so start says so.
  it("says a start's title is the short line people see for the session", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const schema = tool.parameters as { properties?: { title?: { description?: string } } };
    expect(schema.properties?.title?.description).toContain("the short line people see for this session");
  });

  // Every session that has the tool pays for this text on every call, so it
  // stays short: it was 5,368 characters before it was cut. A new parameter may
  // need the ceiling raised; a longer sentence for an old one should not.
  // Raised from 4,000 for team and among (core Teams' placement, 2026-11-11),
  // and from 4,550 for compaction (session compaction strategies, task 5.3,
  // 2026-11-13), whose three fields carry about 450 characters more of their own,
  // and from 4,650 for harness and cwd (a coding harness as a worker, 2026-11-14),
  // and from 4,900 for move and its under (moving a session in an arc, 2026-11-17),
  // and from 5,150 for reparent, and from 5,250 for the move and reparent lines
  // that name what each is for (agents never found `move`, 2026-11-17),
  // and from 5,350 for keys (the Vault items a coding harness reads as files, 2026-11-17);
  // harness and cwd went with the harness agents (2026-11-21), and folder took cwd's place;
  // and from 5,550 for place and its five fields (detaching finished sessions, 2026-11-24),
  // and from 5,900 for headline (the org view's line for a message, 2026-11-23; landed 2026-11-25): 6,026 measured, 6,050 allowed,
  // and from 6,050 for project (start files its chat under another project, 2026-11-25; 87 characters): 6,113 measured, 6,130 allowed;
  // tightened back down when flattening pinTriggers to preCompactionPins (A-1127-08 micro, 2026-11-27) to keep the harness short tool list under 24,000.
  it("sends the model at most 5,750 characters of description, the tool's and its parameters' together", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const props = (tool.parameters as { properties: Record<string, { description?: string }> }).properties;
    const total = Object.values(props).reduce(
      (sum, prop) => sum + (prop.description?.length ?? 0),
      tool.description.length,
    );
    expect(total).toBeLessThanOrEqual(5750);
  });

  it("notes in the label description that coding sessions keep their label", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const props = (tool.parameters as { properties: Record<string, { description?: string }> }).properties;
    expect(props.label?.description).toContain("coding sessions keep theirs");
  });

  it("takes the keys a harness agent reads as files on its start, and on nothing else", async () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties;
    expect(properties).toHaveProperty("keys");
    expect(properties).toHaveProperty("folder");

    const withoutHarnessAgent = await tool.execute("call-1", {
      action: "start",
      title: "Docs",
      message: "Write them.",
      keys: ["vault:{item-1}"],
    });
    expect((withoutHarnessAgent.details as { error?: string }).error).toContain(
      "folder and keys go with a harness agent's agentId",
    );
    const onSend = await tool.execute("call-2", {
      action: "send",
      agentId: "main",
      message: "Hello",
      keys: ["vault:{item-1}"],
    });
    expect((onSend.details as { error?: string }).error).toContain("does not accept folder or keys");
  });

  // The routes before harness agents (plan `harness-agents`, "Today's routes"): a harness named at the start, in a
  // folder anywhere. A harness is an agent of its own now, started by its id in its home.
  it("starts nothing for a start that names a harness or a cwd, and says to start the harness agent", async () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties;
    expect(properties).not.toHaveProperty("harness");
    expect(properties).not.toHaveProperty("cwd");
    for (const extra of [{ harness: "claude", cwd: "/work/repo" }, { harness: "codex" }, { cwd: "/work/repo" }]) {
      const answer = await tool.execute("call-3", { action: "start", title: "Fix", message: "Fix it.", ...extra });
      expect((answer.details as { error?: string }).error, JSON.stringify(extra)).toContain(
        "a coding harness is an agent of its own, started by its agentId",
      );
    }
  });

  it("advertises label targeting for send", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const schema = tool.parameters as {
      properties?: { label?: { description?: string } };
    };
    expect(schema.properties).toHaveProperty("label");
    expect(schema.properties?.label?.description).toContain("label");
    expect(tool.description).toContain("label");
  });

  // Parity guard: the schema is flat, so nothing structural stops an optional
  // field being offered to an action that rejects it. These pin the
  // field-to-action mapping in the descriptions AND in the refusals, so the two
  // cannot drift apart. `label` was send-only (482841d33); arc gives a session
  // its label, its position, in the call that creates it, so start takes it
  // too, and the description says what it means on each. A field names its
  // action by the bare word ("start only.", "send:"), which costs less on every
  // call, and the tool's description spells each one once as action=<name>.
  describe("optional fields stay pinned to the action that accepts them", () => {
    const schemaOf = (tool: ReturnType<typeof createTeammateTool>) =>
      tool.parameters as {
        properties?: Record<string, { description?: string } | undefined>;
      };

    it("names the owning action in each action-scoped field description", () => {
      const props = schemaOf(createTeammateTool({ agentSessionKey: "agent:main:main", config })).properties;
      expect(props?.agentId?.description).toMatch(/^start: /);
      expect(props?.label?.description).toMatch(/^send: /);
      // sessionKey is the one field both actions legitimately take.
      expect(props?.sessionKey?.description).toContain("send: ");
      expect(props?.sessionKey?.description).toContain("start: ");
    });

    it("spells each action as action=<name> in the tool's description, which the fields' bare words rest on", () => {
      const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
      for (const action of ["start", "send", "wait", "move", "reparent", "place", "queue"]) {
        expect(tool.description).toContain(`action=${action}`);
      }
    });

    it("under is move's and reparent's, and the fields move shares say what they mean on a move", () => {
      const props = schemaOf(createTeammateTool({ agentSessionKey: "agent:main:main", config })).properties;
      expect(props?.under?.description).toMatch(/^move and reparent: /);
      expect(props?.arcDivision?.description).toContain("reparent: ");
      for (const field of ["sessionKey", "label", "arcDivision", "role"]) {
        expect(props?.[field]?.description).toContain("move");
      }
    });

    it("pinnedFiles, pinnedText, skills and tools are start's, and a live session is pinned with the pins tool", () => {
      const props = schemaOf(createTeammateTool({ agentSessionKey: "agent:main:main", config })).properties;
      for (const field of ["pinnedFiles", "pinnedText", "skills", "tools"]) {
        expect(props?.[field]?.description).toMatch(/^start only\. /);
      }
      expect(props?.preCompactionPins?.description).toMatch(/^start only: /);
      expect(props?.pinnedFiles?.description).toContain("use the pins tool");
    });

    it("says what label means on each action: the new session's label on start, an existing target on send", () => {
      const props = schemaOf(createTeammateTool({ agentSessionKey: "agent:main:main", config })).properties;
      expect(props?.label?.description).toContain("start: optional, the unique label the new session takes");
      expect(props?.label?.description).toContain("send: targets an EXISTING session");
    });

    it("refuses a misplaced field with the action that would accept it", async () => {
      const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });

      const sendWithAgentId = await tool.execute("parity-send", {
        action: "send",
        agentId: "researcher",
        sessionKey: "agent:researcher:main",
        message: "Hello",
      });
      const sendError = textFromUnknown((sendWithAgentId.details as { error?: unknown } | undefined)?.error ?? "");
      expect(sendError).toContain("send does not accept agentId");
      expect(sendError).toContain("action=start");
    });
  });

  it("returns remaining causal hops to the caller", async () => {
    for (let i = 1; i <= TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      recordTeamChatStart("agent:main:main", `agent:main:subagent:prior-${i}`);
    }
    const tool = createTeammateTool({
      agentSessionKey: "agent:main:main",
      config,
    });

    const result = await tool.execute("start-at-limit", {
      action: "start",
      title: "Start at limit",
      message: "This would exceed the start limit",
    });

    expect(result.details).toMatchObject({
      status: "error",
      hopsRemaining: 0,
      error: expect.stringMatching(/loop limit.*30 minutes/i),
    });
    expect(result.content).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining('"hopsRemaining": 0') }),
    );
  });
});

// The route a helper is given for its answer is a call it makes. It named a
// `replyId` parameter `teammate` does not take, so every helper's first reply
// was refused ("did you mean replyTo?") and only the retry got through (arc
// live test on mai, 2026-11-10).
describe("the reply route a teammate message carries", () => {
  it("names only parameters the teammate tool takes", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const declared = Object.keys((tool.parameters as { properties: Record<string, unknown> }).properties);
    for (const replyGuidance of [true, false]) {
      const route = buildTeamChatInboundSystemContext({
        threadId: "thread-1",
        fromAgentId: "main",
        fromSessionKey: "agent:main:main",
        toAgentId: "researcher",
        deliveryMode: "wake",
        direction: "incoming",
        replyId: "reply-1",
        replyTo: ["reply-0"],
        replyGuidance,
      });
      const named = [...(route ?? "").matchAll(/\b([A-Za-z_]+)=/g)].map((match) => match[1]);
      expect(named).toEqual(expect.arrayContaining(["action", "sessionKey", "message", "replyTo"]));
      expect(named.filter((name) => !declared.includes(name))).toEqual([]);
    }
  });

  // A job's task reports through task_complete, task_fail or task_drop, which
  // take neither replyId nor replyTo; offering them got the same refusal (arc
  // lane E review). The job branch names no parameter at all, so none can be
  // one those tools lack.
  it("names no parameter on a job's task, whose tools take no correlation", () => {
    const route = buildTeamChatInboundSystemContext({
      threadId: "thread-1",
      fromAgentId: "main",
      fromSessionKey: "agent:main:main",
      toAgentId: "researcher",
      deliveryMode: "wake",
      direction: "incoming",
      replyId: "reply-1",
      replyTo: ["reply-0"],
      jobId: "job-1",
      taskId: "task-1",
    });
    expect(route).toContain("task_complete, task_fail, or task_drop");
    expect([...(route ?? "").matchAll(/\b([A-Za-z_]+)=/g)].map((match) => match[1])).toEqual([]);
  });

  // A chat started into a team is told its team and role once, on the
  // start's message; a message that carries no team says nothing of teams.
  it("tells a chat a start put in a team its team and role, and says nothing of teams otherwise", () => {
    const declared = Object.keys(
      (createTeammateTool({ agentSessionKey: "agent:main:main", config }).parameters as { properties: object })
        .properties,
    );
    const record = {
      threadId: "thread-1",
      fromAgentId: "main",
      fromSessionKey: "agent:main:main",
      toAgentId: "lex",
      deliveryMode: "wake" as const,
      direction: "incoming" as const,
      replyId: "reply-1",
    };
    const started = buildTeamChatInboundSystemContext({
      ...record,
      team: { id: "t-legal", name: "Legal", role: "reviewer" },
    });
    expect(started).toMatch(/^You work in team "Legal" as reviewer; team_list shows its members\. Use teammate/);
    const named = [...(started ?? "").matchAll(/\b([A-Za-z_]+)=/g)].map((match) => match[1]);
    expect(named.filter((name) => !declared.includes(name))).toEqual([]);
    expect(buildTeamChatInboundSystemContext(record)).not.toContain("You work in team");
  });
});

describe("teammate start's project argument (A-1125-54)", () => {
  it("is a parameter of the tool, described as start's", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const props = (tool.parameters as { properties: Record<string, { description?: string }> }).properties;
    expect(props).toHaveProperty("project");
    expect(props.project?.description).toMatch(/^start only/);
  });
});
