import { describe, expect, it } from "vitest";
import { harnessDefinition } from "../../canon/harnesses/index.js";
import { playerOneWorkspaceDir } from "../../canon/paths.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agent-harness/store.js";
import type { AgentRegistryRecord } from "../agent-registry.js";
import { isEffectiveSandboxActive } from "../sandbox/sandboxed-agents.js";
import { createAgentsListTool } from "./agents-list-tool.js";

function readJsonResult(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  const text = content.find((entry) => entry.type === "text")?.text;
  if (!text) {
    throw new Error("agents_list returned no JSON text");
  }
  return JSON.parse(text) as Record<string, unknown>;
}

/** Stand-in registry so tests never touch the developer's real state dir. */
function registryOf(
  cfg: PlayerOneConfig,
  profiles: Record<string, Partial<AgentRegistryRecord>> = {},
): () => Map<string, AgentRegistryRecord> {
  return () => {
    const map = new Map<string, AgentRegistryRecord>();
    for (const entry of cfg.agents?.list ?? []) {
      const id = entry.id;
      map.set(id, {
        agentId: id,
        entry,
        profile: null,
        name: entry.name ?? id,
        // The classifier the registry itself uses. This stub used to restate
        // it as `!!entry.sandbox`, so it agreed with issue #649's defect by
        // construction and the fixtures below could carry `sandbox: true`, a
        // shape the config schema does not admit.
        sandbox: isEffectiveSandboxActive(entry, cfg.agents?.defaults?.sandbox),
        brief: "",
        ...profiles[id],
      } as AgentRegistryRecord);
    }
    return map;
  };
}

function idsOf(payload: Record<string, unknown>): string[] {
  return (payload.agents as Array<{ id: string }>).map((agent) => agent.id);
}

describe("agents_list Project scope", () => {
  it("returns only allowed agents that belong to the caller's Project", async () => {
    const cfg = {
      agents: {
        defaults: { subagents: { allowAgents: ["*"] } },
        list: [
          { id: "coordinator", name: "Coordinator" },
          { id: "project-worker", name: "Project worker" },
          { id: "other-worker", name: "Other worker" },
        ],
      },
    } as PlayerOneConfig;
    const tool = createAgentsListTool(
      { agentSessionKey: "agent:coordinator:subagent:job-project-run" },
      {
        loadConfig: () => cfg,
        loadAgentRegistry: registryOf(cfg, {
          "project-worker": { role: "worker", domain: "travel", brief: "Plans trips." },
        }),
        getSessionProjectId: () => "project-a",
        projectMembershipSet: (projectId, entityType) => {
          expect(projectId).toBe("project-a");
          expect(entityType).toBe("agent");
          return new Set(["coordinator", "project-worker"]);
        },
      },
    );

    const payload = readJsonResult(await tool.execute("test", {}));

    expect(payload.projectId).toBe("project-a");
    expect(payload.requester).toBe("coordinator");
    expect(payload.scope).toBe("project");
    expect(payload.agents).toEqual([
      { id: "coordinator", name: "Coordinator", description: "", sandbox: false, dispatchable: true },
      {
        id: "project-worker",
        name: "Project worker",
        description: "Plans trips.",
        sandbox: false,
        dispatchable: true,
        role: "worker",
        domain: "travel",
      },
    ]);
  });

  it("intersects explicit allowlists with Project membership and registration", async () => {
    const cfg = {
      agents: {
        defaults: {
          subagents: { allowAgents: ["project-worker", "other-worker", "ghost"] },
        },
        list: [{ id: "coordinator" }, { id: "project-worker" }, { id: "other-worker" }],
      },
    } as PlayerOneConfig;
    const tool = createAgentsListTool(
      { agentSessionKey: "agent:coordinator:subagent:job-project-run" },
      {
        loadConfig: () => cfg,
        loadAgentRegistry: registryOf(cfg),
        getSessionProjectId: () => "project-a",
        projectMembershipSet: () => new Set(["coordinator", "project-worker", "ghost"]),
      },
    );

    const payload = readJsonResult(await tool.execute("test", {}));

    expect(idsOf(payload)).toEqual(["coordinator", "project-worker"]);
  });
});

describe("agents_list detail", () => {
  const cfg = {
    agents: {
      defaults: { subagents: { allowAgents: ["*"] } },
      list: [
        { id: "main", default: true },
        {
          id: "wanda",
          name: "Wanda",
          workspace: "/state/workspaces/wanda",
          model: "claude-sonnet-5",
          skills: ["travel-core"],
        },
      ],
    },
  } as PlayerOneConfig;

  const deps = {
    loadConfig: () => cfg,
    loadAgentRegistry: registryOf(cfg, {
      wanda: {
        role: "worker",
        domain: "travel",
        brief: "Plans trips end to end.",
        profile: {
          agentId: "wanda",
          capabilities: ["travel-specialist"],
          antiPatterns: [],
          searchKeywords: ["trip planning"],
          preloadSkills: ["job-worker-travel"],
          strengths: "Plans trips end to end. Books nothing without asking.",
        },
      },
    }),
    getSessionProjectId: () => "project-a",
    projectMembershipSet: () => new Set(["main", "wanda"]),
  };

  it("omits the detail block by default", async () => {
    const tool = createAgentsListTool({ agentSessionKey: "agent:main:aa:1" }, deps);

    const payload = readJsonResult(await tool.execute("test", {}));

    expect(payload.agents).toEqual([
      { id: "main", name: "main", description: "", sandbox: false, dispatchable: true },
      {
        id: "wanda",
        name: "Wanda",
        description: "Plans trips end to end.",
        sandbox: false,
        dispatchable: true,
        role: "worker",
        domain: "travel",
      },
    ]);
  });

  // Plan `harness-agents`: the harness list a harness agent's page shows, for an agent to read.
  it("reports a harness agent's harness and its settings, and nothing for any other agent", async () => {
    closePlayerOneDb();
    await setAgentHarness({ ...defaultAgentHarnessRow("wanda", "codex"), readOnly: true });
    try {
      const tool = createAgentsListTool({ agentSessionKey: "agent:main:aa:1" }, deps);
      const payload = readJsonResult(await tool.execute("test", {}));
      const [main, wanda] = payload.agents as Array<Record<string, unknown>>;
      expect(main?.harness).toBeUndefined();
      expect(wanda?.harness).toEqual({
        id: "codex",
        displayName: "Codex",
        logo: harnessDefinition("codex").logo,
        avatarTint: harnessDefinition("codex").avatarTint,
        seeded: false,
        machine: null,
        home: playerOneWorkspaceDir("wanda"),
        mayChange: "nothing",
        reach: "folder",
        readOnly: true,
        model: null,
        models: [],
        mcpServers: [],
        effort: null,
        routingProfile: null,
        builtInRoutingProfile: "codex",
        seat: null,
      });
    } finally {
      closePlayerOneDb();
    }
  });

  // Its sessions there start on that computer, so this installation's path would send a manager to the wrong place.
  it("gives no home of this installation's for a harness agent on a paired computer, and names the computer", async () => {
    closePlayerOneDb();
    await setAgentHarness({ ...defaultAgentHarnessRow("wanda", "codex"), machine: "runner-host" });
    try {
      const tool = createAgentsListTool({ agentSessionKey: "agent:main:aa:1" }, deps);
      const payload = readJsonResult(await tool.execute("test", { agentId: "wanda" }));
      const [wanda] = payload.agents as Array<{ harness?: Record<string, unknown> }>;
      expect(wanda?.harness).toMatchObject({ id: "codex", machine: "runner-host" });
      expect(wanda?.harness).not.toHaveProperty("home");
    } finally {
      closePlayerOneDb();
    }
  });

  it("returns the full record when detail is set", async () => {
    const tool = createAgentsListTool({ agentSessionKey: "agent:main:aa:1" }, deps);

    const payload = readJsonResult(await tool.execute("test", { detail: true, agentId: "wanda" }));

    expect(idsOf(payload)).toEqual(["wanda"]);
    expect((payload.agents as Array<{ detail: Record<string, unknown> }>)[0].detail).toMatchObject({
      capabilities: ["travel-specialist"],
      preloadSkills: ["job-worker-travel"],
      strengths: "Plans trips end to end. Books nothing without asking.",
      workspace: "/state/workspaces/wanda",
      model: "claude-sonnet-5",
      skills: ["travel-core"],
    });
    expect((payload.agents as Array<{ detail: Record<string, unknown> }>)[0].detail).not.toHaveProperty("tools");
  });

  it("reports a registered agent that the caller cannot reach", async () => {
    const tool = createAgentsListTool(
      { agentSessionKey: "agent:main:aa:1" },
      {
        ...deps,
        projectMembershipSet: () => new Set(["main"]),
      },
    );

    const payload = readJsonResult(await tool.execute("test", { agentId: "wanda" }));

    expect(payload.error).toBe("not_found");
    expect(payload.message).toContain('No agent "wanda" is available to you');
  });

  it("distinguishes an unregistered id", async () => {
    const tool = createAgentsListTool({ agentSessionKey: "agent:main:aa:1" }, deps);

    const payload = readJsonResult(await tool.execute("test", { agentId: "nobody" }));

    expect(payload.error).toBe("not_found");
    expect(payload.message).toContain('No agent "nobody" is available to you');
  });
});

describe("agents_list instance scope", () => {
  const cfg = {
    agents: {
      defaults: { subagents: { allowAgents: ["*"] } },
      list: [
        { id: "main", default: true },
        { id: "wanda", name: "Wanda" },
        { id: "concierge", name: "Concierge", sandbox: { mode: "all" } },
      ],
    },
  } as PlayerOneConfig;

  const deps = {
    loadConfig: () => cfg,
    loadAgentRegistry: registryOf(cfg),
    getSessionProjectId: () => "project-a",
    // Only main is linked to the Project, and the sandboxed agent never is.
    projectMembershipSet: () => new Set(["main"]),
  };

  it("lets main see every registered agent, sandboxed included", async () => {
    const tool = createAgentsListTool({ agentSessionKey: "agent:main:aa:1" }, deps);

    const payload = readJsonResult(await tool.execute("test", { all: true }));

    expect(payload.scope).toBe("instance");
    expect(idsOf(payload).toSorted()).toEqual(["concierge", "main", "wanda"]);
    expect(
      (payload.agents as Array<{ id: string; sandbox: boolean }>).find((agent) => agent.id === "concierge")?.sandbox,
    ).toBe(true);
  });

  it("refuses the instance view for any other agent", async () => {
    const tool = createAgentsListTool({ agentSessionKey: "agent:coordinator:subagent:job-1" }, deps);

    const payload = readJsonResult(await tool.execute("test", { all: true }));

    expect(payload.error).toBe("forbidden");
    // Empty array, not absent: a consumer doing result.agents.map(...) must
    // not throw on a refusal.
    expect(payload.agents).toEqual([]);
  });

  it("still applies Project scope when all is not set", async () => {
    const tool = createAgentsListTool({ agentSessionKey: "agent:main:aa:1" }, deps);

    const payload = readJsonResult(await tool.execute("test", {}));

    expect(idsOf(payload)).toEqual(["main"]);
  });

  it("reports allowAny only for the dispatch-scoped listing", async () => {
    const tool = createAgentsListTool({ agentSessionKey: "agent:main:aa:1" }, deps);

    expect(readJsonResult(await tool.execute("test", {})).allowAny).toBe(true);
    // Under `all` the listed agents are not derived from allowAny and may not
    // be dispatchable at all, so reporting it would be actively misleading.
    expect(readJsonResult(await tool.execute("test", { all: true }))).not.toHaveProperty("allowAny");
  });
});

describe("agents_list instance-view authorisation", () => {
  // `main` is deliberately NOT first, and another agent carries default:true.
  // The gate must follow the literal main agent, not array order and not the
  // default flag: in the default file-per-agent storage mode agents.list is
  // composed sorted by id, so array order is alphabetical.
  const cfg = {
    agents: {
      defaults: { subagents: { allowAgents: ["*"] } },
      list: [{ id: "aardvark", default: true }, { id: "main" }, { id: "wanda" }],
    },
  } as PlayerOneConfig;

  const deps = {
    loadConfig: () => cfg,
    loadAgentRegistry: registryOf(cfg),
    getSessionProjectId: () => "project-a",
    projectMembershipSet: () => new Set(["main", "aardvark", "wanda"]),
  };

  async function instanceScopeFor(opts: Parameters<typeof createAgentsListTool>[0]) {
    return readJsonResult(await createAgentsListTool(opts, deps).execute("test", { all: true }));
  }

  it("grants the main agent's own session", async () => {
    expect((await instanceScopeFor({ agentSessionKey: "agent:main:aa:1" })).scope).toBe("instance");
  });

  it("refuses the agent that merely sorts first or carries default:true", async () => {
    const payload = await instanceScopeFor({ agentSessionKey: "agent:aardvark:aa:1" });

    expect(payload.error).toBe("forbidden");
    expect(payload.agents).toEqual([]);
  });

  it("refuses a caller whose principal was never identified", async () => {
    // An absent or unparseable session key falls back to `main` for ordinary
    // scoping. tools-invoke-http takes sessionKey from the request body, so
    // that fallback must never satisfy the privileged check.
    for (const agentSessionKey of [undefined, "", "garbage", "cron:nightly:run:1", "agent:wanda"]) {
      const payload = await instanceScopeFor(agentSessionKey ? { agentSessionKey } : {});
      expect(payload.error, `key: ${String(agentSessionKey)}`).toBe("forbidden");
    }
    expect((await instanceScopeFor(undefined)).error).toBe("forbidden");
  });

  it("refuses a subagent of main", async () => {
    // Subagent keys carry the parent's id, so main's subagents resolve to
    // "main" -- including sandboxed orchestrator subagents.
    for (const agentSessionKey of ["agent:main:subagent:job-1", "agent:main:subagent:a:subagent:b"]) {
      expect((await instanceScopeFor({ agentSessionKey })).error).toBe("forbidden");
    }
  });

  it("honours a trusted requesterAgentIdOverride in both directions", async () => {
    // The override is a resolved runtime value, not model-reachable.
    expect((await instanceScopeFor({ agentSessionKey: "cron:x:run:1", requesterAgentIdOverride: "main" })).scope).toBe(
      "instance",
    );
    expect(
      (
        await instanceScopeFor({
          agentSessionKey: "agent:main:aa:1",
          requesterAgentIdOverride: "wanda",
        })
      ).error,
    ).toBe("forbidden");
  });

  it("gives the same not_found message whether or not the agent exists", async () => {
    // Otherwise agentId is an oracle that enumerates the instance namespace.
    const tool = createAgentsListTool(
      { agentSessionKey: "agent:wanda:aa:1" },
      {
        ...deps,
        projectMembershipSet: () => new Set(["wanda"]),
      },
    );

    const existing = readJsonResult(await tool.execute("test", { agentId: "aardvark" }));
    const missing = readJsonResult(await tool.execute("test", { agentId: "nope" }));

    expect(existing.error).toBe("not_found");
    expect(missing.error).toBe("not_found");
    expect(existing.message).toBe(String(missing.message).replace('"nope"', '"aardvark"'));
  });
});

describe("agents_list dispatchability", () => {
  const cfg = {
    agents: {
      defaults: { subagents: { allowAgents: ["*"] } },
      list: [
        { id: "main", default: true },
        { id: "wanda", name: "Wanda" },
        { id: "passthrough", name: "Passthrough" },
        { id: "engram", name: "Engram" },
        { id: "concierge", name: "Concierge", sandbox: { mode: "all" } },
      ],
    },
  } as PlayerOneConfig;

  const deps = {
    loadConfig: () => cfg,
    // The relay's card has been seen carrying role: worker, so the flag must
    // not be derived from the profile.
    loadAgentRegistry: registryOf(cfg, { passthrough: { role: "worker", domain: "general" } }),
    getSessionProjectId: () => "project-a",
    projectMembershipSet: () => new Set(["main", "wanda", "passthrough", "engram", "concierge"]),
  };

  async function entries() {
    const tool = createAgentsListTool({ agentSessionKey: "agent:main:aa:1" }, deps);
    const payload = readJsonResult(await tool.execute("test", {}));
    return payload.agents as Array<{
      id: string;
      dispatchable: boolean;
      notDispatchableReason?: string;
    }>;
  }

  it("marks the relay endpoint as not dispatchable, whatever its card says", async () => {
    const passthrough = (await entries()).find((a) => a.id === "passthrough");

    expect(passthrough?.dispatchable).toBe(false);
    expect(passthrough?.notDispatchableReason).toContain("no tools");
  });

  it("marks the reserved memory agent as not dispatchable", async () => {
    const engram = (await entries()).find((a) => a.id === "engram");

    expect(engram?.dispatchable).toBe(false);
    expect(engram?.notDispatchableReason).toContain("memory-maintenance");
  });

  it("marks sandboxed agents as not dispatchable", async () => {
    const concierge = (await entries()).find((a) => a.id === "concierge");

    expect(concierge?.dispatchable).toBe(false);
    expect(concierge?.notDispatchableReason).toContain("Sandboxed");
  });

  it("still lists them, so callers do not conclude they are missing", async () => {
    expect((await entries()).map((a) => a.id).toSorted()).toEqual([
      "concierge",
      "engram",
      "main",
      "passthrough",
      "wanda",
    ]);
  });

  it("leaves ordinary workers dispatchable", async () => {
    const listed = await entries();

    expect(listed.find((a) => a.id === "wanda")?.dispatchable).toBe(true);
    expect(listed.find((a) => a.id === "wanda")?.notDispatchableReason).toBeUndefined();
  });
});

describe("agents_list tool policy is opt-in", () => {
  const cfg = {
    agents: {
      defaults: { subagents: { allowAgents: ["*"] } },
      list: [
        { id: "main", default: true },
        { id: "wanda", name: "Wanda", tools: { profile: "coding", alsoAllow: ["exec", "browser"] } },
      ],
    },
  } as PlayerOneConfig;

  const deps = {
    loadConfig: () => cfg,
    loadAgentRegistry: registryOf(cfg),
    getSessionProjectId: () => "project-a",
    projectMembershipSet: () => new Set(["main", "wanda"]),
  };

  async function wanda(args: Record<string, unknown>) {
    const tool = createAgentsListTool({ agentSessionKey: "agent:main:aa:1" }, deps);
    const payload = readJsonResult(await tool.execute("test", { agentId: "wanda", ...args }));
    return (payload.agents as Array<Record<string, unknown>>)[0];
  }

  it("omits the tool policy from the brief roster", async () => {
    expect(await wanda({})).not.toHaveProperty("tools");
  });

  it("omits it from detail too, since allow lists swamp the response", async () => {
    const entry = await wanda({ detail: true });

    expect(entry).not.toHaveProperty("tools");
    expect(entry.detail).not.toHaveProperty("tools");
  });

  it("returns it when asked for explicitly", async () => {
    expect((await wanda({ tools: true })).tools).toEqual({
      profile: "coding",
      alsoAllow: ["exec", "browser"],
    });
  });

  it("can be combined with detail", async () => {
    const entry = await wanda({ detail: true, tools: true });

    expect(entry.tools).toMatchObject({ profile: "coding" });
    expect(entry.detail).toMatchObject({ model: null });
  });
});
