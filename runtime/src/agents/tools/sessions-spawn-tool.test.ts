import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const spawnSubagentDirectMock = vi.fn();
  const spawnAcpDirectMock = vi.fn();
  return {
    spawnSubagentDirectMock,
    spawnAcpDirectMock,
  };
});

vi.mock("../subagent-spawn.js", () => ({
  SUBAGENT_SPAWN_MODES: ["run", "session"],
  spawnSubagentDirect: (...args: unknown[]) => hoisted.spawnSubagentDirectMock(...args),
}));

vi.mock("../acp-spawn.js", () => ({
  ACP_SPAWN_MODES: ["run", "session"],
  ACP_SPAWN_STREAM_TARGETS: ["parent"],
  spawnAcpDirect: (...args: unknown[]) => hoisted.spawnAcpDirectMock(...args),
}));

const { createSessionsSpawnTool, routeRoleForTaskType } = await import("./sessions-spawn-tool.js");

describe("sessions_spawn tool", () => {
  beforeEach(() => {
    hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({
      status: "accepted",
      childSessionKey: "agent:main:subagent:1",
      runId: "run-subagent",
    });
    hoisted.spawnAcpDirectMock.mockReset().mockResolvedValue({
      status: "accepted",
      childSessionKey: "agent:codex:acp:1",
      runId: "run-acp",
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
    expect(hoisted.spawnAcpDirectMock).not.toHaveBeenCalled();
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

  it("routes to ACP runtime when runtime=acp", async () => {
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      agentChannel: "discord",
      agentAccountId: "default",
      agentTo: "channel:123",
      agentThreadId: "456",
    });

    const result = await tool.execute("call-2", {
      runtime: "acp",
      task: "investigate the failing CI run",
      agentId: "codex",
      cwd: "/workspace",
      thread: true,
      mode: "session",
      streamTo: "parent",
    });

    expect(result.details).toMatchObject({
      status: "accepted",
      childSessionKey: "agent:codex:acp:1",
      runId: "run-acp",
    });
    expect(hoisted.spawnAcpDirectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "investigate the failing CI run",
        agentId: "codex",
        cwd: "/workspace",
        thread: true,
        mode: "session",
        streamTo: "parent",
      }),
      expect.objectContaining({
        agentSessionKey: "agent:main:main",
      }),
    );
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it("forwards ACP sandbox options and requester sandbox context", async () => {
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:subagent:parent",
      sandboxed: true,
    });

    await tool.execute("call-2b", {
      runtime: "acp",
      task: "investigate",
      agentId: "codex",
      sandbox: "require",
    });

    expect(hoisted.spawnAcpDirectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "investigate",
        sandbox: "require",
      }),
      expect.objectContaining({
        agentSessionKey: "agent:main:subagent:parent",
        sandboxed: true,
      }),
    );
  });

  it("passes resumeSessionId through to ACP spawns", async () => {
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
    });

    await tool.execute("call-2c", {
      runtime: "acp",
      task: "resume prior work",
      agentId: "codex",
      resumeSessionId: "7f4a78e0-f6be-43fe-855c-c1c4fd229bc4",
    });

    expect(hoisted.spawnAcpDirectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "resume prior work",
        agentId: "codex",
        resumeSessionId: "7f4a78e0-f6be-43fe-855c-c1c4fd229bc4",
      }),
      expect.any(Object),
    );
  });

  it("rejects resumeSessionId without runtime=acp", async () => {
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
    });

    const result = await tool.execute("call-guard", {
      task: "resume prior work",
      resumeSessionId: "7f4a78e0-f6be-43fe-855c-c1c4fd229bc4",
    });

    expect(JSON.stringify(result)).toContain("resumeSessionId is only supported for runtime=acp");
    expect(result.details).toMatchObject({
      deprecationWarning: expect.stringContaining("teammate(action=start)"),
    });
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
    expect(hoisted.spawnAcpDirectMock).not.toHaveBeenCalled();
  });

  it("rejects attachments for ACP runtime", async () => {
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      agentChannel: "discord",
      agentAccountId: "default",
      agentTo: "channel:123",
      agentThreadId: "456",
    });

    const result = await tool.execute("call-3", {
      runtime: "acp",
      task: "analyze file",
      attachments: [{ name: "a.txt", content: "hello", encoding: "utf8" }],
    });

    expect(result.details).toMatchObject({
      status: "error",
    });
    expect(result.details).not.toHaveProperty("deprecationWarning");
    const details = result.details as { error?: string };
    expect(details.error).toContain("attachments are currently unsupported for runtime=acp");
    expect(hoisted.spawnAcpDirectMock).not.toHaveBeenCalled();
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it('silently drops streamTo when runtime is not "acp"', async () => {
    // Coordinator LLMs set streamTo:"parent" without runtime:"acp"; a hard
    // error here used to kill the whole delegation, so the tool drops the
    // flag and spawns anyway.
    const tool = createSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
    });

    const result = await tool.execute("call-3b", {
      runtime: "subagent",
      task: "analyze file",
      streamTo: "parent",
    });

    expect(result.details).toMatchObject({
      status: "accepted",
      childSessionKey: "agent:main:subagent:1",
    });
    expect(hoisted.spawnAcpDirectMock).not.toHaveBeenCalled();
    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledTimes(1);
    const payload = hoisted.spawnSubagentDirectMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("streamTo");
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

describe("sessions_spawn passes the spawner's title and description to both runtimes", () => {
  beforeEach(() => {
    hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({ status: "accepted" });
    hoisted.spawnAcpDirectMock.mockReset().mockResolvedValue({ status: "accepted" });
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

  it("hands them to the ACP spawn too", async () => {
    const tool = createSessionsSpawnTool({ agentSessionKey: "agent:main:main" });
    await tool.execute("call-title-acp", {
      task: "Rewrite the settings page",
      taskType: "coding",
      runtime: "acp",
      title: "Working on UI",
      description: "Rebuilding the settings page so it loads without a flash.",
    });
    expect(hoisted.spawnAcpDirectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Working on UI",
        description: "Rebuilding the settings page so it loads without a flash.",
      }),
      expect.anything(),
    );
  });
});

// A sub-agent can be created with its compaction settings, idle included
// (session-compaction-strategies, task 5.3): the tool checks them by the
// writer's own applier and hands them to the spawn, which writes them before
// the child's first turn (subagent-spawn.compaction.test.ts).
describe("sessions_spawn takes the new session's compaction settings", () => {
  beforeEach(() => {
    hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({ status: "accepted" });
    hoisted.spawnAcpDirectMock.mockReset().mockResolvedValue({ status: "accepted" });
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

  it("refuses them for an ACP harness, which compacts its own context", async () => {
    const tool = createSessionsSpawnTool({ agentSessionKey: "agent:main:main" });
    const result = await tool.execute("call-compaction-acp", {
      task: "Watch the queue",
      taskType: "general",
      runtime: "acp",
      compaction: { idle: { enabled: true } },
    });
    expect(result.details).toMatchObject({ status: "error" });
    expect(hoisted.spawnAcpDirectMock).not.toHaveBeenCalled();
  });

  it("describes idle in the schema an agent reads", () => {
    const schema = createSessionsSpawnTool().parameters as {
      properties?: { compaction?: { description?: string; properties?: { idleEnabled?: { description?: string } } } };
    };
    expect(schema.properties?.compaction?.description).toContain("before its first turn");
    expect(schema.properties?.compaction?.properties?.idleEnabled?.description).toContain("prompt cache");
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
