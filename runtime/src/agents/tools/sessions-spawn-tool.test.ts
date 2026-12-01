import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const spawnSubagentDirectMock = vi.fn();
  return {
    spawnSubagentDirectMock,
  };
});

vi.mock("../subagent-spawn.js", () => ({
  SUBAGENT_SPAWN_MODES: ["run", "session"],
  spawnSubagentDirect: (...args: unknown[]) => hoisted.spawnSubagentDirectMock(...args),
}));

const { createSessionsSpawnTool, routeRoleForTaskType } = await import("./sessions-spawn-tool.js");

describe("sessions_spawn tool", () => {
  beforeEach(() => {
    hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({
      status: "accepted",
      childSessionKey: "agent:main:subagent:1",
      runId: "run-subagent",
    });
  });

  it("uses subagent runtime by default", async () => {
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      agentChannel: "discord",
      agentAccountId: "default",
      agentTo: "channel:123",
      agentThreadId: "456",
    });

    const result = await tool.execute("call-1", {
      task: "build feature",
      agentId: "main",
      model: "anthropic/claude-sonnet-4-6",
      thinking: "medium",
      runTimeoutSeconds: 5,
      thread: true,
      mode: "session",
      cleanup: "keep",
    });

    expect(result.details).toMatchObject({
      status: "accepted",
      childSessionKey: "agent:main:subagent:1",
      runId: "run-subagent",
    });
    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "build feature",
        agentId: "main",
        model: "anthropic/claude-sonnet-4-6",
        thinking: "medium",
        runTimeoutSeconds: 5,
        thread: true,
        mode: "session",
        cleanup: "keep",
      }),
      expect.objectContaining({
        agentSessionKey: "agent:main:main",
      }),
    );
  });

  it("maps the required taskType to a capability routeRole (coding->coding, research->reasoning, general/unknown->none)", async () => {
    expect(routeRoleForTaskType("coding")).toBe("coding");
    expect(routeRoleForTaskType("research")).toBe("reasoning");
    expect(routeRoleForTaskType("general")).toBeUndefined();
    // Fail-open: absent / unrecognised -> no capability route, never blocks a spawn.
    expect(routeRoleForTaskType(undefined)).toBeUndefined();
    expect(routeRoleForTaskType("nonsense")).toBeUndefined();
  });

  it("passes inherited workspaceDir from tool context, not from tool args", async () => {
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      workspaceDir: "/parent/workspace",
    });

    await tool.execute("call-ws", {
      task: "inspect AGENTS",
      workspaceDir: "/tmp/attempted-override",
    });

    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        workspaceDir: "/parent/workspace",
      }),
    );
  });

  // Plan `harness-agents`, "Today's routes": a coding harness is an agent of its own, started with teammate.
  it("starts no harness: runtime acp and resumeSessionId say to start the harness agent", async () => {
    const tool = createSessionsSpawnTool({ agentSessionKey: "agent:main:main" });
    const props = (tool.parameters as { properties: Record<string, unknown> }).properties;
    expect(props).not.toHaveProperty("runtime");
    expect(props).not.toHaveProperty("resumeSessionId");
    expect(props).not.toHaveProperty("streamTo");
    for (const extra of [{ runtime: "acp", agentId: "codex" }, { resumeSessionId: "019d-codex" }]) {
      const result = await tool.execute("call-acp", { task: "Fix it", taskType: "coding", ...extra });
      expect((result.details as { error?: string }).error, JSON.stringify(extra)).toContain(
        'started with teammate(action="start", agentId)',
      );
    }
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it("keeps attachment content schema unconstrained for llama.cpp grammar safety", () => {
    const tool = createSessionsSpawnTool();
    const schema = tool.parameters as {
      properties?: {
        attachments?: {
          items?: {
            properties?: {
              content?: {
                type?: string;
                maxLength?: number;
              };
            };
          };
        };
      };
    };

    const contentSchema = schema.properties?.attachments?.items?.properties?.content;
    expect(contentSchema?.type).toBe("string");
    expect(contentSchema?.maxLength).toBeUndefined();
  });
});

describe("sessions_spawn passes the spawner's title and description to the spawn", () => {
  beforeEach(() => {
    hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({ status: "accepted" });
  });

  it("hands them to the subagent spawn, which resolves and writes them", async () => {
    const tool = createSessionsSpawnTool({ agentSessionKey: "agent:main:main" });
    await tool.execute("call-title", {
      task: "Rewrite the settings page",
      taskType: "coding",
      title: "Working on UI",
      description: "Rebuilding the settings page so it loads without a flash.",
    });
    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Working on UI",
        description: "Rebuilding the settings page so it loads without a flash.",
      }),
      expect.anything(),
    );
  });
});

describe("sessions_spawn takes the new session's compaction settings", () => {
  beforeEach(() => {
    hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({ status: "accepted" });
  });

  it("hands checked settings to the subagent spawn", async () => {
    const tool = createSessionsSpawnTool({ agentSessionKey: "agent:main:main" });
    await tool.execute("call-compaction", {
      task: "Watch the queue",
      taskType: "general",
      compaction: { idleEnabled: true, triggerPercent: 70 },
    });
    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledWith(
      expect.objectContaining({ compaction: { trigger: { percent: 70 }, idle: { enabled: true } } }),
      expect.anything(),
    );
  });

  it("refuses a value out of range and spawns nothing", async () => {
    const tool = createSessionsSpawnTool({ agentSessionKey: "agent:main:main" });
    const result = await tool.execute("call-compaction-bad", {
      task: "Watch the queue",
      taskType: "general",
      compaction: { trigger: "sometimes" },
    });
    expect(result.details).toMatchObject({ status: "error" });
    expect((result.details as { error?: string }).error).toContain("compaction.trigger");
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it('keeps a minimal stub schema pointing to teammate(action="start") without duplicating compaction prose', () => {
    const tool = createSessionsSpawnTool();
    const schema = tool.parameters as {
      properties?: { compaction?: { type?: string; properties?: Record<string, unknown> } };
    };
    expect(tool.description).toContain("legacy helper session");
    expect(tool.description).toContain('teammate(action="start")');
    expect(schema.properties?.compaction?.type).toBe("object");
    expect(Object.keys(schema.properties?.compaction?.properties ?? {})).toEqual([]);
    const wire = JSON.stringify({ name: tool.name, description: tool.description, input_schema: schema });
    expect(wire.length).toBeLessThan(1400);
  });

  // Arc's live check, roll 35: models send the nested shape, and sometimes as JSON text.
  it("reads the nested shape a model sends, as JSON text too, onto the flat fields before the schema check", () => {
    const tool = createSessionsSpawnTool({ agentSessionKey: "agent:main:main" });
    const prepare = tool.prepareArguments as (args: unknown) => Record<string, unknown>;
    expect(
      prepare({ task: "Watch", compaction: '{"idle": {"enabled": true}, "trigger": "{\\"percent\\": 70}"}' }),
    ).toEqual({ task: "Watch", compaction: { idleEnabled: true, triggerPercent: 70 } });
    const flat = { task: "Watch", compaction: { idleEnabled: true } };
    expect(prepare(flat)).toBe(flat);
  });
});

// The new session's key is always made by the spawn: a key from the model
// could name a session that already exists (subagent-spawn.existing-key.test.ts).
describe("sessions_spawn never takes the child's key from the model", () => {
  beforeEach(() => {
    hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({ status: "accepted" });
  });

  it("offers no sessionKey in the schema an agent reads", () => {
    const schema = createSessionsSpawnTool().parameters as { properties?: Record<string, unknown> };
    expect(schema.properties).not.toHaveProperty("sessionKey");
  });

  it("refuses a sessionKey and spawns nothing", async () => {
    const tool = createSessionsSpawnTool({ agentSessionKey: "agent:main:main" });
    await expect(
      tool.execute("call-session-key", {
        task: "Take over the other worker",
        taskType: "general",
        sessionKey: "agent:main:subagent:someone-else",
      }),
    ).rejects.toThrow('does not take "sessionKey"');
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });
});
