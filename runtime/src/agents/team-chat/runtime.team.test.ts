import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ArcTeamFields } from "../../sessions/arc-team.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";

/**
 * Arc's teams on `teammate` start: the new session's team and role are kept
 * on its row, and a manager that starts a session into a team not its own
 * leads that team (Frank, 2026-11-10). The rules themselves are pinned in
 * `sessions/arc-team.test.ts`; these pin how start applies them.
 */

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-team-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const config = {
  agents: { list: [{ id: "main" }, { id: "worker" }] },
  tools: { sessions: { visibility: "all" } },
  session: { agentToAgent: { maxPingPongTurns: 7 } },
} as PlayerOneConfig;

const STARTER = "agent:main:subagent:ui-lead";
const HOLDER_MANAGER = "agent:main:subagent:ui-lead-2";

/** A manager in the main chat's team-arc that leads team-ui, the shape every manager has once it has a team. */
const LEADS_ONE: ArcTeamFields = { arcTeam: "team-arc", role: "manager", arcTeamsLed: ["team-ui"] };

type Plan = Awaited<ReturnType<typeof import("./label-takeover.js").planLabelTakeover>>;

function harness(
  params: {
    rows?: Record<string, ArcTeamFields>;
    plan?: Plan;
    /** The session in the tree that already leads the team a start founds. */
    leadInTree?: string;
    /** Whether the first session is above the second, for a start that names a division another session leads. */
    above?: (ancestorKey: string, sessionKey: string) => boolean;
    /** The team write finds no row. */
    noRow?: boolean;
  } = {},
) {
  const rows = params.rows ?? { [STARTER]: LEADS_ONE };
  const written: Array<{ sessionKey: string; team?: string; role?: string; teamsLed?: string[] }> = [];
  const operations: string[] = [];
  const gateway = vi.fn(async (request: { method: string }) => {
    operations.push(request.method);
    return { ok: true };
  });
  const execute = createAgentChatRuntime(
    { agentSessionKey: STARTER, config, callGateway: gateway as never },
    {
      deliverSessionInput: vi.fn(async (_params: DeliverSessionInputParams) => ({
        deliveryId: "delivery-1",
        status: "queued" as const,
      })),
      inheritSessionProjectId: vi.fn(() => "default"),
      ...(params.plan
        ? {
            labelTakeover: {
              plan: vi.fn(async () => params.plan) as never,
              claim: vi.fn(async () => ({ ok: true as const, todos: 0, wakes: [], inputs: [] })) as never,
              positionAgent: vi.fn(() => undefined),
              inheritPins: vi.fn(async () => ({ carried: 0, notCarried: [] })) as never,
              takeInputs: vi.fn(() => ({ carry: [], notDelivered: [] })) as never,
              settle: vi.fn(async () => ({ tookOver: { todos: 0, pins: 0 } })) as never,
              carryInputs: vi.fn(async () => ({ delivered: 0, notDelivered: [] })) as never,
            },
          }
        : {}),
      arcTeams: {
        read: (key) => rows[key],
        write: vi.fn(async (write) => {
          operations.push("arc-team");
          written.push(write);
          return !params.noRow;
        }),
        findLead: vi.fn(() => params.leadInTree ?? null),
        ...(params.above ? { isAbove: params.above } : {}),
      },
      // No core team in this project: those rules are `runtime.placement.test.ts`.
      teams: {
        list: () => [],
        writeSessionTeam: vi.fn(async () => true),
        place: vi.fn(async () => ({ ok: false as const, message: "placement is not under test here" })),
      },
    },
  );
  // Who leads each division a start founded: the new sessions that were written leading one.
  const led = () =>
    written.flatMap((write) => (write.teamsLed ?? []).map((team) => ({ sessionKey: write.sessionKey, team })));
  return { execute, written, led, operations };
}

const start = (extra: Record<string, unknown>) => ({
  action: "start",
  agentId: "worker",
  title: "API work",
  message: "Build the API.",
  ...extra,
});

const planned = (position: Pick<ArcTeamFields, "arcTeam" | "role" | "arcTeamsLed">): Plan => ({
  kind: "planned",
  mode: "take-over",
  label: "ui-w1",
  holderKey: "agent:worker:subagent:a2a-old",
  agentId: "worker",
  movedTo: "ui-w1~s-old",
  claimLabel: "ui-w1~new-1234abcd",
  parentKey: HOLDER_MANAGER,
  position,
  endedAs: "stopped",
});

describe("teammate action=start puts the new session in a team", () => {
  it("a session started with a division and role carries them, and the start says so", async () => {
    const { execute, written } = harness();
    const result = await execute(start({ arcDivision: "team-ui", role: "manager" }));

    expect(result.details).toMatchObject({ status: "accepted", arcDivision: "team-ui", role: "manager" });
    expect(written).toEqual([
      { sessionKey: expect.stringMatching(/^agent:worker:subagent:a2a-/), team: "team-ui", role: "manager" },
    ]);
  });

  it("a session a manager starts without a team joins the team that manager leads", async () => {
    const { execute, written, led } = harness();
    const result = await execute(start({}));

    expect(result.details).toMatchObject({ status: "accepted", arcDivision: "team-ui", role: "worker" });
    expect(written[0]).toMatchObject({ team: "team-ui", role: "worker" });
    expect(led()).toEqual([]);
  });

  it("a helper a worker starts joins the worker's own team", async () => {
    const { execute, written, led } = harness({ rows: { [STARTER]: { arcTeam: "team-ui", role: "worker" } } });
    const result = await execute(start({}));

    expect(result.details).toMatchObject({ status: "accepted", arcDivision: "team-ui", role: "worker" });
    expect(written[0]).toMatchObject({ team: "team-ui", role: "worker" });
    expect(led()).toEqual([]);
  });

  // The protocol: the manager of a division is the session started to lead it.
  it("a start naming a new id founds a division that the new session leads, and its starter leads nothing for it", async () => {
    const { execute, written, led } = harness({
      rows: { [STARTER]: { arcTeam: "team-arc", role: "manager" } },
    });
    await execute(start({}));
    expect(written[0]).toMatchObject({ team: "team-arc" });
    expect(led()).toEqual([]);

    const result = await execute(start({ arcTeam: "team-ui" }));
    expect(result.details).toMatchObject({ status: "accepted", arcDivision: "team-ui", role: "manager" });
    expect(written[1]).toMatchObject({ team: "team-ui", role: "manager", teamsLed: ["team-ui"] });
    expect(led()).toEqual([{ sessionKey: written[1]?.sessionKey, team: "team-ui" }]);
  });

  it("a session founds any number of divisions, each led by the session started for it", async () => {
    const { execute, written, led } = harness();
    await execute(start({ arcTeam: "team-uj" }));
    await execute(start({ arcTeam: "team-docs" }));

    expect(written.map((write) => write.teamsLed)).toEqual([["team-uj"], ["team-docs"]]);
    expect(led().map((entry) => entry.sessionKey)).not.toContain(STARTER);
  });

  it("an id another team in the tree already has is refused when a team is founded", async () => {
    const { execute, operations } = harness({
      rows: { [STARTER]: { arcTeam: "team-arc", role: "manager" } },
      leadInTree: "agent:main:subagent:docs-lead",
    });
    const result = await execute(start({ arcTeam: "team-docs" }));

    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringContaining(
        "team-docs is already a division in this tree, led by agent:main:subagent:docs-lead",
      ),
    });
    const error = (result.details as { error: string }).error;
    // Not an id to mint again for someone who meant to add a manager: the two ways forward.
    expect(error).not.toMatch(/Mint another id/i);
    expect(error).toContain(
      "To add a manager to team-docs, start or move a session into it with role manager, from a manager above agent:main:subagent:docs-lead",
    );
    expect(error).toContain("To found a new division instead, use an id that no division here has.");
    expect(operations).not.toContain("sessions.create");
  });

  // A division may have several managers: the manager above it gives it another.
  it("a manager started into a division another session leads, from above its lead, is added to it and founds nothing", async () => {
    const lead = "agent:main:subagent:docs-lead";
    const { execute, written, led, operations } = harness({
      rows: { [STARTER]: { arcTeam: "team-arc", role: "manager" } },
      leadInTree: lead,
      above: (ancestorKey, sessionKey) => ancestorKey === STARTER && sessionKey === lead,
    });
    const result = await execute(start({ arcTeam: "team-docs", role: "manager" }));

    expect(result.details).toMatchObject({ status: "accepted", arcDivision: "team-docs", role: "manager" });
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ team: "team-docs", role: "manager" });
    expect(written[0]).not.toHaveProperty("teamsLed");
    expect(led()).toEqual([]);
    expect(operations).toContain("sessions.create");
  });

  it("is refused as a taken id from a manager that is not above the lead, even with the reach check wired", async () => {
    const { execute, operations } = harness({
      rows: { [STARTER]: { arcTeam: "team-arc", role: "manager" } },
      leadInTree: "agent:main:subagent:docs-lead",
      above: () => false,
    });
    const result = await execute(start({ arcTeam: "team-docs", role: "manager" }));

    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("team-docs is already a division in this tree"),
    });
    expect(operations).not.toContain("sessions.create");
  });

  it("a helper outside any arc gets no team and no role", async () => {
    const { execute, written } = harness({ rows: {} });
    const result = await execute(start({}));

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(result.details).not.toHaveProperty("arcDivision");
    expect(result.details).not.toHaveProperty("role");
    expect(written).toEqual([]);
  });

  it("a team write that finds no row fails the start and removes the half-made session", async () => {
    const { execute, operations } = harness({ noRow: true });
    const result = await execute(start({}));

    expect(result.details).toMatchObject({ status: "error", error: expect.stringContaining("could not be recorded") });
    expect(operations).toContain("sessions.delete");
  });

  it("a replacement keeps its position's team, role and the teams it led, under its position's manager", async () => {
    const { execute, written } = harness({
      rows: {
        [STARTER]: LEADS_ONE,
        [HOLDER_MANAGER]: { arcTeam: "team-arc", role: "manager", arcTeamsLed: ["team-ui"] },
      },
      plan: planned({ arcTeam: "team-ui", role: "manager", arcTeamsLed: ["team-forms"] }),
    });
    const result = await execute(start({ label: "ui-w1" }));

    expect(result.details).toMatchObject({ status: "accepted", arcDivision: "team-ui", role: "manager" });
    expect(written[0]).toMatchObject({ team: "team-ui", role: "manager", teamsLed: ["team-forms"] });
  });

  it("a replacement whose position had no team joins the team its position's manager leads", async () => {
    const { execute, written } = harness({
      rows: { [STARTER]: LEADS_ONE, [HOLDER_MANAGER]: { arcTeam: "team-arc", arcTeamsLed: ["team-forms"] } },
      plan: planned({}),
    });
    await execute(start({ label: "ui-w1" }));

    expect(written[0]).toMatchObject({ team: "team-forms", role: "worker" });
  });

  it("a replacement whose position led a team but had no team or role of its own still leads that team", async () => {
    // Re-check of arc teams, N1: a placement carrying only the led team was
    // never written, so the replacement led nothing.
    const { execute, written } = harness({
      rows: { [STARTER]: LEADS_ONE, [HOLDER_MANAGER]: {} },
      plan: planned({ arcTeamsLed: ["team-arc"] }),
    });
    const result = await execute(start({ label: "ui-w1" }));

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(written).toEqual([{ sessionKey: expect.any(String), teamsLed: ["team-arc"] }]);
  });

  it("a role is kept as the start wrote it, and a manager's start names arcDivision back", async () => {
    const { execute, written } = harness();
    const result = await execute(start({ role: "specialist" }));

    expect(result.details).toMatchObject({ status: "accepted", arcDivision: "team-ui", role: "specialist" });
    expect(result.details).not.toHaveProperty("team");
    expect(written[0]).toMatchObject({ team: "team-ui", role: "specialist" });
  });

  it("only a manager or the main chat founds a team: a worker naming a new id is refused before anything is created", async () => {
    const { execute, operations } = harness({ rows: { [STARTER]: { arcTeam: "team-ui", role: "worker" } } });
    const result = await execute(start({ arcTeam: "team-side" }));

    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^Only a manager or the main chat founds a division, .* No session was created\.$/),
    });
    expect(operations).not.toContain("sessions.create");
  });

  it("a helper with no team of its own, below a team's lead, cannot found one either", async () => {
    // The rows above are asked: the helper's own row has no team and no role.
    const LEAD = "agent:main:subagent:lead";
    const { execute, operations } = harness({
      rows: {
        [STARTER]: { spawnedBy: LEAD },
        [LEAD]: { arcTeam: "team-arc", role: "manager", arcTeamsLed: ["team-ui"] },
      },
    });
    const result = await execute(start({ arcTeam: "team-side" }));

    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^Only a manager or the main chat/),
    });
    expect(operations).not.toContain("sessions.create");
  });

  it("the main chat, in no team and with no role, founds a division its new manager leads", async () => {
    const { execute, written, led } = harness({ rows: { [STARTER]: {} } });
    const result = await execute(start({ arcTeam: "team-arc", role: "manager" }));

    expect(result.details).toMatchObject({ status: "accepted", arcDivision: "team-arc", role: "manager" });
    expect(led()).toEqual([{ sessionKey: written[0]?.sessionKey, team: "team-arc" }]);
  });

  it.each([
    ["arcDivision", "send does not accept arcDivision. An arc's division is named by action=start"],
    [
      "arcTeam",
      "send does not accept arcTeam, the old name of arcDivision. An arc's division is named by action=start",
    ],
    ["role", "send does not accept role. A role is named by action=start"],
  ])("send refuses %s with a sentence: only start names it", async (key, sentence) => {
    const { execute, operations } = harness();
    const result = await execute({
      action: "send",
      sessionKey: "agent:worker:subagent:w1",
      message: "Go.",
      [key]: "x",
    });

    expect(result.details).toMatchObject({
      status: "error",
      error: `${sentence}, for the session it creates.`,
    });
    expect(operations).not.toContain("sessions.create");
  });

  it("team names a core team, never an arc's: one that names no team is refused, pointing to arcDivision", async () => {
    const { execute, written, operations } = harness({ rows: {} });
    const result = await execute(start({ team: "team-ui" }));

    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("An arc's own division is arcDivision, not team."),
    });
    expect(result.details).not.toHaveProperty("arcDivision");
    expect(written).toEqual([]);
    expect(operations).not.toContain("sessions.create");
  });

  it.each([
    ["an arcDivision that is not a short id", { arcDivision: "div ui" }],
    ["an arcTeam that is not a short id", { arcTeam: "team ui" }],
    ["an arcDivision and an arcTeam that differ", { arcDivision: "div-ui", arcTeam: "team-ui" }],
    ["an empty role", { role: " " }],
  ])("refuses %s before anything is created", async (_case, extra) => {
    const { execute, operations } = harness();
    const result = await execute(start(extra));

    expect(result.details).toMatchObject({ status: "error" });
    expect(operations).toEqual([]);
  });
});
