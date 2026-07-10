import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import {
  a2aDeniedMessage,
  createAgentToAgentPolicy,
  createSessionVisibilityGuard,
  resolveEffectiveSessionToolsVisibility,
  resolveSandboxSessionToolsVisibility,
  resolveSandboxedSessionToolContext,
  resolveSessionToolsVisibility,
} from "./sessions-access.js";
import { __testing as resolutionTesting } from "./sessions-resolution.js";

afterEach(() => {
  resolutionTesting.setDepsForTest();
});

describe("resolveSessionToolsVisibility", () => {
  it("defaults to all when unset or invalid", () => {
    expect(resolveSessionToolsVisibility({} as unknown as OpenClawConfig)).toBe("all");
    expect(
      resolveSessionToolsVisibility({
        tools: { sessions: { visibility: "invalid" } },
      } as unknown as OpenClawConfig),
    ).toBe("all");
  });

  it("accepts known visibility values case-insensitively", () => {
    expect(
      resolveSessionToolsVisibility({
        tools: { sessions: { visibility: "ALL" } },
      } as unknown as OpenClawConfig),
    ).toBe("all");
  });
});

describe("resolveEffectiveSessionToolsVisibility", () => {
  it("clamps to tree in sandbox when sandbox visibility is spawned", () => {
    const cfg = {
      tools: { sessions: { visibility: "all" } },
      agents: { defaults: { sandbox: { sessionToolsVisibility: "spawned" } } },
    } as unknown as OpenClawConfig;
    expect(resolveEffectiveSessionToolsVisibility({ cfg, sandboxed: true })).toBe("tree");
  });

  it("preserves visibility when sandbox clamp is all", () => {
    const cfg = {
      tools: { sessions: { visibility: "all" } },
      agents: { defaults: { sandbox: { sessionToolsVisibility: "all" } } },
    } as unknown as OpenClawConfig;
    expect(resolveEffectiveSessionToolsVisibility({ cfg, sandboxed: true })).toBe("all");
  });
});

describe("sandbox session-tools context", () => {
  it("defaults sandbox visibility clamp to spawned", () => {
    expect(resolveSandboxSessionToolsVisibility({} as unknown as OpenClawConfig)).toBe("spawned");
  });

  it("restricts non-subagent sandboxed sessions to spawned visibility", () => {
    const cfg = {
      tools: { sessions: { visibility: "all" } },
      agents: { defaults: { sandbox: { sessionToolsVisibility: "spawned" } } },
    } as unknown as OpenClawConfig;
    const context = resolveSandboxedSessionToolContext({
      cfg,
      agentSessionKey: "agent:main:main",
      sandboxed: true,
    });

    expect(context.restrictToSpawned).toBe(true);
    expect(context.requesterInternalKey).toBe("agent:main:main");
    expect(context.effectiveRequesterKey).toBe("agent:main:main");
  });

  it("does not restrict subagent sessions in sandboxed mode", () => {
    const cfg = {
      tools: { sessions: { visibility: "all" } },
      agents: { defaults: { sandbox: { sessionToolsVisibility: "spawned" } } },
    } as unknown as OpenClawConfig;
    const context = resolveSandboxedSessionToolContext({
      cfg,
      agentSessionKey: "agent:main:subagent:abc",
      sandboxed: true,
    });

    expect(context.restrictToSpawned).toBe(false);
    expect(context.requesterInternalKey).toBe("agent:main:subagent:abc");
  });

  it("exposes the requester agent's canonical main session key", () => {
    const context = resolveSandboxedSessionToolContext({
      cfg: {} as OpenClawConfig,
      agentSessionKey: "agent:ops:subagent:abc",
    });
    expect(context.mainSessionKey).toBe("agent:ops:main");
  });

  it("falls back to the default agent's canonical main when no requester key is known", () => {
    const cfg = {
      agents: { list: [{ id: "primary", default: true }] },
    } as unknown as OpenClawConfig;
    const context = resolveSandboxedSessionToolContext({ cfg });
    expect(context.mainSessionKey).toBe("agent:primary:main");
    expect(context.effectiveRequesterKey).toBe("agent:primary:main");
  });

  it("maps a bare main requester key to the canonical main so guard comparisons line up", () => {
    const context = resolveSandboxedSessionToolContext({
      cfg: {} as OpenClawConfig,
      agentSessionKey: "main",
    });
    expect(context.requesterInternalKey).toBe("agent:main:main");
    expect(context.effectiveRequesterKey).toBe("agent:main:main");
  });
});

describe("createAgentToAgentPolicy", () => {
  it("is enabled by default (cross-agent on unless explicitly disabled)", () => {
    const policy = createAgentToAgentPolicy({} as unknown as OpenClawConfig);
    expect(policy.enabled).toBe(true);
    expect(policy.isAllowed("main", "main")).toBe(true);
    expect(policy.isAllowed("main", "ops")).toBe(true);
  });

  it("denies cross-agent access when explicitly disabled", () => {
    const policy = createAgentToAgentPolicy({
      tools: { agentToAgent: { enabled: false } },
    } as unknown as OpenClawConfig);
    expect(policy.enabled).toBe(false);
    expect(policy.isAllowed("main", "main")).toBe(true);
    expect(policy.isAllowed("main", "ops")).toBe(false);
  });

  it("honors allow patterns when set", () => {
    const policy = createAgentToAgentPolicy({
      tools: {
        agentToAgent: {
          allow: ["ops-*", "main"],
        },
      },
    } as unknown as OpenClawConfig);

    expect(policy.isAllowed("ops-a", "ops-b")).toBe(true);
    expect(policy.isAllowed("main", "ops-a")).toBe(true);
    expect(policy.isAllowed("guest", "ops-a")).toBe(false);
  });

  it("excludes a sandboxed requester from cross-agent messaging", () => {
    const policy = createAgentToAgentPolicy({} as unknown as OpenClawConfig, {
      requesterSandboxed: true,
    });
    expect(policy.enabled).toBe(true);
    expect(policy.isAllowed("main", "main")).toBe(true);
    expect(policy.isAllowed("main", "ops")).toBe(false);
  });

  it("excludes the passthrough agent on either side", () => {
    const policy = createAgentToAgentPolicy({} as unknown as OpenClawConfig);
    expect(policy.isAllowed("passthrough", "ops")).toBe(false);
    expect(policy.isAllowed("main", "passthrough")).toBe(false);
  });
});

describe("a2aDeniedMessage", () => {
  const policy = createAgentToAgentPolicy({
    tools: { agentToAgent: { allow: ["ops-*"] } },
  } as unknown as OpenClawConfig);

  it("names the requester when only the requester is missing from the allow list", () => {
    const msg = a2aDeniedMessage({
      action: "send",
      requesterAgentId: "guest",
      targetAgentId: "ops-a",
      matchesAllow: policy.matchesAllow,
    });
    expect(msg).toContain('requester agent "guest"');
    // The guidance sentence mentions "target agent ids" generically; only a
    // quoted target id would mean the target side was blamed.
    expect(msg).not.toContain('target agent "');
    expect(msg).toContain("restricts BOTH sides");
  });

  it("names the target when only the target is missing from the allow list", () => {
    const msg = a2aDeniedMessage({
      action: "history",
      requesterAgentId: "ops-a",
      targetAgentId: "guest",
      matchesAllow: policy.matchesAllow,
    });
    expect(msg).toContain('target agent "guest"');
    expect(msg).not.toContain('requester agent "');
    expect(msg).toContain("Agent-to-agent history");
  });

  it("names both sides when neither matches the allow list", () => {
    const msg = a2aDeniedMessage({
      action: "send",
      requesterAgentId: "guest",
      targetAgentId: "other",
      matchesAllow: policy.matchesAllow,
    });
    expect(msg).toContain('requester agent "guest" and target agent "other"');
  });
});

describe("createSessionVisibilityGuard", () => {
  it("allows cross-agent send by default (visibility all, no config)", async () => {
    const guard = await createSessionVisibilityGuard({
      action: "send",
      requesterSessionKey: "agent:main:main",
      visibility: "all",
      a2aPolicy: createAgentToAgentPolicy({} as unknown as OpenClawConfig),
    });

    expect(guard.check("agent:ops:main")).toEqual({ allowed: true });
  });

  it("blocks cross-agent send when agent-to-agent is explicitly disabled", async () => {
    const guard = await createSessionVisibilityGuard({
      action: "send",
      requesterSessionKey: "agent:main:main",
      visibility: "all",
      a2aPolicy: createAgentToAgentPolicy({
        tools: { agentToAgent: { enabled: false } },
      } as unknown as OpenClawConfig),
    });

    expect(guard.check("agent:ops:main")).toEqual({
      allowed: false,
      status: "forbidden",
      error:
        "Agent-to-agent messaging is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent sends.",
    });
  });

  it("enforces self visibility for same-agent sessions", async () => {
    const guard = await createSessionVisibilityGuard({
      action: "history",
      requesterSessionKey: "agent:main:main",
      visibility: "self",
      a2aPolicy: createAgentToAgentPolicy({} as unknown as OpenClawConfig),
    });

    expect(guard.check("agent:main:main")).toEqual({ allowed: true });
    expect(guard.check("agent:main:telegram:group:1")).toEqual({
      allowed: false,
      status: "forbidden",
      error:
        "Session history visibility is restricted to the current session (tools.sessions.visibility=self).",
    });
  });

  it("allows tree access to spawned sessions and denies others with the tree message", async () => {
    resolutionTesting.setDepsForTest({
      callGateway: (async () => ({
        sessions: [{ key: "agent:main:subagent:child" }],
      })) as never,
    });
    const guard = await createSessionVisibilityGuard({
      action: "history",
      requesterSessionKey: "agent:main:main",
      visibility: "tree",
      a2aPolicy: createAgentToAgentPolicy({} as unknown as OpenClawConfig),
    });

    expect(guard.check("agent:main:subagent:child")).toEqual({ allowed: true });
    expect(guard.check("agent:main:subagent:stranger")).toEqual({
      allowed: false,
      status: "forbidden",
      error:
        "Session history visibility is restricted to the current session tree (tools.sessions.visibility=tree).",
    });
  });

  it("reports a verification failure -- not a policy denial -- when the spawned listing fails", async () => {
    resolutionTesting.setDepsForTest({
      callGateway: (async () => {
        throw new Error("gateway down");
      }) as never,
    });
    const guard = await createSessionVisibilityGuard({
      action: "history",
      requesterSessionKey: "agent:main:main",
      visibility: "tree",
      a2aPolicy: createAgentToAgentPolicy({} as unknown as OpenClawConfig),
    });

    expect(guard.check("agent:main:main")).toEqual({ allowed: true });
    expect(guard.check("agent:main:subagent:child")).toEqual({
      allowed: false,
      status: "forbidden",
      error:
        "Session history denied: could not list this session's spawned sessions to verify tree visibility (transient gateway error, not a policy change). Retry.",
    });
  });
});
