import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { LEGAL } from "../../teams/placement/placement.test-helpers.js";
import type { Team } from "../../teams/types.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { holdRunTurnOrigin } from "../turn-origin.js";
import { createAgentChatRuntime } from "./runtime.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "./thread-store.js";

/**
 * `teammate` action=start with a `project` (A-1125-54): the new chat is filed
 * under the project it names, not the starter's, once the start's other checks
 * have passed; a project its own agent is not linked to, or one the new
 * session's agent is not in, is refused before anything exists.
 */

const STARTER = "agent:main:main";
const HOME = "proj-home";
const TESTING = "proj-testing";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-start-project-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const config = (): PlayerOneConfig =>
  ({
    agents: { list: [{ id: "main" }, { id: "researcher" }, { id: "claude" }] },
    tools: { sessions: { visibility: "all" } },
    session: { agentToAgent: { maxPingPongTurns: 7 } },
  }) as PlayerOneConfig;

/** The projects as the stores hold them: Harness Testing links main and researcher, not claude. */
const MEMBERS: Record<string, string[]> = {
  [HOME]: ["main", "researcher", "claude"],
  [TESTING]: ["main", "researcher"],
};

function setup(starterAgent = "main") {
  const gateway = vi.fn(async (request: { method: string }) => {
    if (request.method === "sessions.create" || request.method === "sessions.patch") {
      return { ok: true };
    }
    throw new Error(`unexpected method ${request.method}`);
  });
  const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const inherit = vi.fn(() => HOME);
  const setProject = vi.fn();
  const run = createAgentChatRuntime(
    {
      agentSessionKey: starterAgent === "main" ? STARTER : `agent:${starterAgent}:main`,
      config: config(),
      callGateway: gateway as never,
    },
    {
      deliverSessionInput: deliver,
      inheritSessionProjectId: inherit,
      setSessionProjectId: setProject,
      resolveAgentProjectScope: () => ({ projectId: HOME, agentIds: new Set(MEMBERS[HOME]) }),
      startProject: {
        resolveProject: (value: string) => {
          if (value === TESTING || value.toLowerCase() === "harness testing") {
            return TESTING;
          }
          throw new Error("project_not_found");
        },
        projectName: (id: string) => (id === TESTING ? "Harness Testing" : "Player One"),
        memberAgents: (id: string) => new Set(MEMBERS[id] ?? []),
        sessionProject: () => HOME,
        sessionHasProject: () => true,
      },
    },
  );
  return { run, gateway, deliver, inherit, setProject };
}

describe("a start that names a project files the new chat there", () => {
  it("sets the named project on the new session, and never the starter's", async () => {
    const { run, inherit, setProject, deliver } = setup();

    const result = await run({
      action: "start",
      agentId: "researcher",
      message: "Probe it",
      project: "Harness Testing",
    });

    const key = (result.details as { sessionKey: string }).sessionKey;
    expect(result.details).toMatchObject({ status: "accepted" });
    expect(setProject).toHaveBeenCalledWith(key, TESTING);
    expect(inherit).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("keeps the new chat's lead chain the starter's", async () => {
    const { run, gateway } = setup();

    await run({ action: "start", agentId: "researcher", message: "Probe it", project: TESTING });

    expect(gateway).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "sessions.create",
        params: expect.objectContaining({ parentSessionKey: STARTER }),
      }),
    );
    expect(gateway).toHaveBeenCalledWith(
      expect.objectContaining({ method: "sessions.patch", params: expect.objectContaining({ spawnedBy: STARTER }) }),
    );
  });

  it("without a project, inherits the starter's as before", async () => {
    const { run, inherit, setProject } = setup();

    const result = await run({ action: "start", agentId: "researcher", message: "Probe it" });

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(inherit).toHaveBeenCalledWith(STARTER, (result.details as { sessionKey: string }).sessionKey);
    expect(setProject).not.toHaveBeenCalled();
  });
});

describe("what is refused starts nothing", () => {
  it("a project the new session's agent is not in", async () => {
    const { run, gateway, deliver, setProject } = setup();

    const result = await run({ action: "start", agentId: "claude", message: "Probe it", project: TESTING });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(String((result.details as { error?: string }).error)).toMatch(
      /claude.*Harness Testing|Harness Testing.*claude/s,
    );
    expect(gateway).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(setProject).not.toHaveBeenCalled();
  });

  it("a project the starter's own agent is not linked to", async () => {
    const { run, gateway, deliver } = setup("researcher");
    // researcher is in Harness Testing here, but the starter's agent must be linked too: take it out.
    MEMBERS[TESTING] = ["main"];
    try {
      const result = await run({ action: "start", agentId: "main", message: "Probe it", project: TESTING });

      expect(result.details).toMatchObject({ status: "forbidden" });
      expect(String((result.details as { error?: string }).error)).toMatch(/not linked/);
      expect(gateway).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      MEMBERS[TESTING] = ["main", "researcher"];
    }
  });

  it("an unknown project", async () => {
    const { run, gateway } = setup();

    const result = await run({ action: "start", agentId: "researcher", message: "Probe it", project: "Nowhere" });

    expect(result.details).toMatchObject({ status: "error" });
    expect(String((result.details as { error?: string }).error)).toMatch(/Nowhere/);
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    ["team", { team: "docs" }],
    ["among", { among: "team" }],
  ])("%s together with project: they resolve inside a project", async (_name, extra) => {
    const { run, gateway } = setup();

    const result = await run({
      action: "start",
      agentId: "researcher",
      message: "Probe it",
      project: TESTING,
      ...extra,
    });

    expect(result.details).toMatchObject({ status: "error" });
    expect(String((result.details as { error?: string }).error)).toMatch(/project/);
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each(["send"])("project on %s: it is only for a start", async (action) => {
    const { run, gateway } = setup();

    const result = await run({ action, sessionKey: "agent:researcher:main", message: "hi", project: TESTING });

    expect(result.details).toMatchObject({ status: "error" });
    expect(String((result.details as { error?: string }).error)).toMatch(/project/);
    expect(gateway).not.toHaveBeenCalled();
  });
});

/** A start with everything the new cases need under the test's hand: the starter's row, teams, takeover, placement. */
function fullSetup(
  params: { starterTeam?: string; runId?: string; plan?: unknown; place?: ReturnType<typeof vi.fn> } = {},
) {
  const gateway = vi.fn(async (_request: { method: string; params?: Record<string, unknown> }) => ({ ok: true }));
  const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const written: Array<{ sessionKey: string; team: string }> = [];
  const place = params.place ?? vi.fn(async () => ({ ok: false as const, message: "no placement here" }));
  const listTeams = vi.fn((projectId: string): readonly Team[] => (projectId === HOME ? [LEGAL] : []));
  const claim = vi.fn();
  const run = createAgentChatRuntime(
    {
      agentSessionKey: STARTER,
      config: config(),
      callGateway: gateway as never,
      ...(params.runId ? { runId: params.runId } : {}),
      loadSessionEntry: ((key: string) => ({
        cfg: {},
        storePath: "",
        store: {},
        entry:
          key === STARTER
            ? { sessionId: "s-main", updatedAt: 1, ...(params.starterTeam ? { team: params.starterTeam } : {}) }
            : undefined,
        canonicalKey: key,
      })) as never,
    },
    {
      deliverSessionInput: deliver,
      inheritSessionProjectId: vi.fn(() => HOME),
      setSessionProjectId: vi.fn(),
      resolveAgentProjectScope: () => ({ projectId: HOME, agentIds: new Set(MEMBERS[HOME]) }),
      teams: {
        list: listTeams,
        writeSessionTeam: async (write: { sessionKey: string; team: string }) => {
          written.push(write);
          return true;
        },
        place,
      } as never,
      ...(params.plan ? { labelTakeover: { plan: vi.fn(async () => params.plan), claim } as never } : {}),
      startProject: {
        resolveProject: (value: string) => {
          if (value === TESTING || value.toLowerCase() === "harness testing") {
            return TESTING;
          }
          if (value === HOME) {
            return HOME;
          }
          throw new Error("project_not_found");
        },
        projectName: (id: string) => (id === TESTING ? "Harness Testing" : "Player One"),
        memberAgents: (id: string) => new Set(MEMBERS[id] ?? []),
        sessionProject: () => HOME,
        sessionHasProject: () => true,
      },
    },
  );
  return { run, gateway, deliver, written, place, listTeams, claim };
}

describe("a start in another project does not carry the starter's core team there", () => {
  it("writes no team on a session filed in another project, though the starter is in one", async () => {
    const { run, written } = fullSetup({ starterTeam: LEGAL.id });

    const result = await run({ action: "start", agentId: "researcher", message: "Probe it", project: TESTING });

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(written).toEqual([]);
  });

  it("asks the named project's teams, not the starter's", async () => {
    const { run, listTeams } = fullSetup({ starterTeam: LEGAL.id });

    await run({ action: "start", agentId: "researcher", message: "Probe it", project: TESTING });

    expect(listTeams).not.toHaveBeenCalledWith(HOME);
  });

  it("is unchanged without a project: the session joins the starter's team as before", async () => {
    const { run, written } = fullSetup({ starterTeam: LEGAL.id });

    await run({ action: "start", agentId: "researcher", message: "Probe it" });

    expect(written).toEqual([expect.objectContaining({ team: LEGAL.id })]);
  });
});

describe("the project is read before anything costs", () => {
  it("a project with no agent named is refused before the placement model is asked", async () => {
    const { run, place, gateway } = fullSetup();

    const result = await run({ action: "start", message: "Probe it", project: TESTING });

    expect(result.details).toMatchObject({ status: "error" });
    expect(String((result.details as { error?: string }).error)).toMatch(/agentId/);
    expect(place).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
  });

  it("a project refusal comes before the placement model even when a team is named", async () => {
    const { run, place } = fullSetup();

    const result = await run({ action: "start", message: "Probe it", project: "Nowhere", team: "Legal" });

    expect(result.details).toMatchObject({ status: "error" });
    expect(place).not.toHaveBeenCalled();
  });
});

describe("a label's position is not taken over across projects", () => {
  const planned = {
    kind: "planned",
    mode: "take-over",
    label: "release-notes-writer",
    holderKey: "agent:researcher:subagent:a2a-old",
    agentId: "researcher",
    movedTo: "release-notes-writer~s-old",
    claimLabel: "release-notes-writer~new-1234abcd",
    parentKey: STARTER,
    position: {},
    endedAs: "stopped",
  } as const;

  it("refuses a start in another project that would take a position over, before anything exists", async () => {
    const { run, gateway, claim, deliver } = fullSetup({ plan: planned });

    const result = await run({
      action: "start",
      agentId: "researcher",
      message: "Probe it",
      label: "release-notes-writer",
      project: TESTING,
    });

    expect(result.details).toMatchObject({ status: "error" });
    expect(String((result.details as { error?: string }).error)).toMatch(/project/);
    expect(gateway).not.toHaveBeenCalledWith(expect.objectContaining({ method: "sessions.create" }));
    expect(claim).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe("a chat an Arc app drives starts chats in its own project only", () => {
  const held: Array<() => void> = [];

  afterEach(() => {
    while (held.length > 0) {
      held.pop()?.();
    }
  });

  const appRun = (runId: string, viaApp: boolean) => {
    held.push(
      holdRunTurnOrigin(runId, { origin: "operator", passedOn: false, ...(viaApp ? { viaApp: true } : {}) }, STARTER),
    );
    return fullSetup({ runId });
  };

  it("refuses an app-driven start that names another project, its agent being linked to it", async () => {
    const { run, gateway, deliver } = appRun("run-app-1", true);

    const result = await run({ action: "start", agentId: "researcher", message: "Probe it", project: TESTING });

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(gateway).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("allows an app-driven start that names the app's own project, and files it there", async () => {
    const { run } = appRun("run-app-2", true);

    const result = await run({ action: "start", agentId: "researcher", message: "Probe it", project: HOME });

    expect(result.details).toMatchObject({ status: "accepted" });
  });

  it("leaves the operator's own turn alone: the same start from a turn no app drove files in the named project", async () => {
    const { run } = appRun("run-operator-1", false);

    const result = await run({ action: "start", agentId: "researcher", message: "Probe it", project: TESTING });

    expect(result.details).toMatchObject({ status: "accepted" });
  });
});
