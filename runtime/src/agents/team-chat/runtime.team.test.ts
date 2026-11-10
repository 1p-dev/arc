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
const HOLDER_MANAGER = "agent:main:subagent:api-lead";

type Plan = Awaited<ReturnType<typeof import("./label-takeover.js").planLabelTakeover>>;

function harness(params: { rows?: Record<string, ArcTeamFields>; plan?: Plan; recordLedFails?: boolean } = {}) {
  const rows = params.rows ?? { [STARTER]: { arcTeam: "team-ui", arcRole: "manager" } };
  const written: Array<{ sessionKey: string; team?: string; role: string }> = [];
  const led: Array<{ sessionKey: string; team: string }> = [];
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
              claim: vi.fn(async () => ({ ok: true as const })) as never,
            },
          }
        : {}),
      arcTeams: {
        read: (key) => rows[key],
        write: vi.fn(async (write) => {
          operations.push("arc-team");
          written.push(write);
          return true;
        }),
        recordLed: vi.fn(async (record) => {
          operations.push("led");
          if (params.recordLedFails) {
            throw new Error("store busy");
          }
          led.push(record);
        }),
      },
    },
  );
  return { execute, written, led, operations };
}

const start = (extra: Record<string, unknown>) => ({
  action: "start",
  agentId: "worker",
  title: "API work",
  message: "Build the API.",
  ...extra,
});

describe("teammate action=start puts the new session in a team", () => {
  it("a session started with a team and role carries them, and the start says so", async () => {
    const { execute, written } = harness();
    const result = await execute(start({ team: "team-ui-api", role: "manager" }));

    expect(result.details).toMatchObject({ status: "accepted", team: "team-ui-api", role: "manager" });
    expect(written).toEqual([
      { sessionKey: expect.stringMatching(/^agent:worker:subagent:a2a-/), team: "team-ui-api", role: "manager" },
    ]);
  });

  it("a session started without a team inherits its starter's, as a worker", async () => {
    const { execute, written, led } = harness();
    const result = await execute(start({}));

    expect(result.details).toMatchObject({ status: "accepted", team: "team-ui", role: "worker" });
    expect(written[0]).toMatchObject({ team: "team-ui", role: "worker" });
    expect(led).toEqual([]);
  });

  it("a session whose starter has no team has none, and is still a worker", async () => {
    const { execute, written } = harness({ rows: {} });
    const result = await execute(start({}));

    expect(result.details).toMatchObject({ status: "accepted", role: "worker" });
    expect(result.details).not.toHaveProperty("team");
    expect(written[0]).toEqual({ sessionKey: expect.any(String), role: "worker" });
  });

  it("a manager's led teams are recorded when it starts a session into a team not its own", async () => {
    const { execute, led, operations } = harness();
    await execute(start({ team: "team-ui-api", role: "manager" }));

    expect(led).toEqual([{ sessionKey: STARTER, team: "team-ui-api" }]);
    // Only once the session exists and holds its team.
    expect(operations.indexOf("led")).toBeGreaterThan(operations.indexOf("arc-team"));
  });

  it("a led team that cannot be recorded does not undo the start", async () => {
    const { execute } = harness({ recordLedFails: true });
    const result = await execute(start({ team: "team-ui-api", role: "manager" }));

    expect(result.details).toMatchObject({ status: "accepted", team: "team-ui-api" });
  });

  it("a replacement keeps its position's team and role, under its position's manager", async () => {
    const { execute, written, led } = harness({
      rows: {
        [STARTER]: { arcTeam: "team-ui", arcRole: "manager" },
        [HOLDER_MANAGER]: { arcTeam: "team-ui-api", arcRole: "manager" },
      },
      plan: {
        kind: "planned",
        label: "api-w1",
        holderKey: "agent:worker:subagent:a2a-old",
        agentId: "worker",
        movedTo: "api-w1~s-old",
        claimLabel: "api-w1~new-1234abcd",
        parentKey: HOLDER_MANAGER,
        position: { arcTeam: "team-ui-api", arcRole: "worker" },
      },
    });
    const result = await execute(start({ label: "api-w1" }));

    expect(result.details).toMatchObject({ status: "accepted", team: "team-ui-api", role: "worker" });
    expect(written[0]).toMatchObject({ team: "team-ui-api", role: "worker" });
    // Its manager's own team: nobody founded a team here.
    expect(led).toEqual([]);
  });

  it.each([
    ["a team that is not a short id", { team: "team ui" }],
    ["a role that is neither manager nor worker", { role: "specialist" }],
  ])("refuses %s before anything is created", async (_case, extra) => {
    const { execute, operations } = harness();
    const result = await execute(start(extra));

    expect(result.details).toMatchObject({ status: "error" });
    expect(operations).toEqual([]);
  });
});
