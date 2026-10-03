/**
 * Characterisation pins for `resolveFlowdownCapabilityInventory`, which had no
 * test naming it.
 *
 * Chunk 17, lane 17B, series 17B-f. Written green against
 * `plugin/src/flowdownCapabilityInventory.ts`, then repointed with it at
 * `runtime/src/flowdown/capability-inventory.ts`.
 *
 * This is COMPILE AUTHORITY. `flowdown_check_capabilities` asks it which of a
 * flow's declared capabilities the server can actually substantiate, and mints
 * a dispatch permit from the answer. The security property is written in the
 * module's own header and is what these pins protect: the caller's `requested`
 * list is an INTERSECTION FILTER ONLY -- it can remove capabilities, never add
 * one. A caller that could add would mint compile authority for a skill, tool
 * or channel that does not exist.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getTool = vi.hoisted(() => vi.fn());
const readAgentToolAllowlist = vi.hoisted(() => vi.fn());
const resolveSkillWithContext = vi.hoisted(() => vi.fn());
const isAgentJailed = vi.hoisted(() => vi.fn(() => false));
const getAgentProfile = vi.hoisted(() => vi.fn());
const listFlowProviders = vi.hoisted(() => vi.fn(() => [] as unknown[]));
const listFlows = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
const checkCapabilities = vi.hoisted(() => vi.fn());

vi.mock("../../runtime/src/flowdown/lib/capabilities.js", () => ({ checkCapabilities }));
vi.mock("../../runtime/src/agents/tools/registry/catalog.js", async (io) => ({
  ...(await io<typeof import("../../runtime/src/agents/tools/registry/catalog.js")>()),
  getTool,
}));
vi.mock("../../runtime/src/agents/tools/policy/allowlist.js", async (io) => ({
  ...(await io<typeof import("../../runtime/src/agents/tools/policy/allowlist.js")>()),
  readAgentToolAllowlist,
}));
vi.mock("../../runtime/src/agents/skills/resolution.js", async (io) => ({
  ...(await io<typeof import("../../runtime/src/agents/skills/resolution.js")>()),
  resolveSkillWithContext,
}));
vi.mock("../../runtime/src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/policy/local-resource-principal.js")>()),
  isAgentJailed,
}));
vi.mock("../../runtime/src/agents/registry/profiles.js", async (io) => ({
  ...(await io<typeof import("../../runtime/src/agents/registry/profiles.js")>()),
  getAgentProfile,
}));
vi.mock("../../runtime/src/flowdown/store/provider-registry.js", async (io) => ({
  ...(await io<typeof import("../../runtime/src/flowdown/store/provider-registry.js")>()),
  listFlowProviders,
}));
vi.mock("../../runtime/src/flowdown/list.js", async (io) => ({
  ...(await io<typeof import("../../runtime/src/flowdown/list.js")>()),
  listFlows,
}));

import {
  resolveFlowdownCapabilityInventory,
  resolveFlowRuntimeAgents,
} from "../../runtime/src/flowdown/capability-inventory.js";

const context = { workspaceDir: "/ws", workspaceId: "ws-1", agentId: "main" };

/** `checkCapabilities` is the only source of candidates; drive it directly. */
function candidates(...entries: Array<{ id: string; kind: string; name: string }>) {
  checkCapabilities.mockReturnValue({ declared: entries, implicit: [] });
}

const flow = {} as never;

beforeEach(() => {
  for (const m of [
    getTool,
    readAgentToolAllowlist,
    resolveSkillWithContext,
    getAgentProfile,
    listFlowProviders,
    listFlows,
    checkCapabilities,
  ])
    m.mockReset();
  isAgentJailed.mockReturnValue(false);
  listFlowProviders.mockReturnValue([]);
  listFlows.mockResolvedValue([]);
  readAgentToolAllowlist.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the requested list can only narrow", () => {
  it("returns every candidate the server can substantiate when nothing is requested", async () => {
    candidates({ id: "service:job-runner", kind: "service", name: "job-runner" });
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["service:job-runner"]);
  });

  it("intersects with the requested list", async () => {
    candidates(
      { id: "service:job-runner", kind: "service", name: "job-runner" },
      { id: "channel:operator", kind: "channel", name: "operator" },
    );
    expect(
      await resolveFlowdownCapabilityInventory(flow, {
        ...context,
        requested: ["channel:operator"],
      }),
    ).toEqual(["channel:operator"]);
  });

  /**
   * THE SECURITY PROPERTY. A capability the flow never declared cannot be
   * added by asking for it: `requested` filters the server's candidate set and
   * is never a source of one.
   */
  it("cannot mint a capability the flow never declared", async () => {
    candidates({ id: "service:job-runner", kind: "service", name: "job-runner" });
    expect(
      await resolveFlowdownCapabilityInventory(flow, {
        ...context,
        requested: ["tool:invented", "channel:telegram"],
      }),
    ).toEqual([]);
  });

  it("matches a request by name as well as by id, case-insensitively", async () => {
    candidates({ id: "service:job-runner", kind: "service", name: "job-runner" });
    expect(
      await resolveFlowdownCapabilityInventory(flow, { ...context, requested: ["JOB-RUNNER"] }),
    ).toEqual(["service:job-runner"]);
  });

  it("treats an empty requested list as asking for nothing, not for everything", async () => {
    candidates({ id: "service:job-runner", kind: "service", name: "job-runner" });
    expect(await resolveFlowdownCapabilityInventory(flow, { ...context, requested: [] })).toEqual(
      [],
    );
  });
});

describe("what makes each kind authoritative", () => {
  it("accepts a skill the resolver can find, and refuses one it cannot", async () => {
    candidates({ id: "skill:triage", kind: "skill", name: "triage" });
    resolveSkillWithContext.mockResolvedValue({ name: "triage" });
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["skill:triage"]);
    resolveSkillWithContext.mockResolvedValue(null);
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual([]);
  });

  it("refuses a skill whose resolution throws, rather than propagating", async () => {
    candidates({ id: "skill:triage", kind: "skill", name: "triage" });
    resolveSkillWithContext.mockRejectedValue(new Error("project gone"));
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual([]);
  });

  it("requires a tool to exist AND to be on the agent's allowlist", async () => {
    candidates({ id: "tool:web_search", kind: "tool", name: "web_search" });
    getTool.mockReturnValue({ name: "web_search" });
    readAgentToolAllowlist.mockResolvedValue(new Set(["web_search"]));
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["tool:web_search"]);
    readAgentToolAllowlist.mockResolvedValue(new Set(["something_else"]));
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual([]);
  });

  it("refuses a tool the registry does not have, allowlist or not", async () => {
    candidates({ id: "tool:invented", kind: "tool", name: "invented" });
    getTool.mockReturnValue(undefined);
    readAgentToolAllowlist.mockResolvedValue(new Set(["invented"]));
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual([]);
  });

  /** A null allowlist means "no per-agent restriction", not "nothing allowed". */
  it("accepts a registered tool when the agent has no allowlist at all", async () => {
    candidates({ id: "tool:web_search", kind: "tool", name: "web_search" });
    getTool.mockReturnValue({ name: "web_search" });
    readAgentToolAllowlist.mockResolvedValue(null);
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["tool:web_search"]);
  });

  /**
   * `operator` is the exception, and the comment says why: ASK OPERATOR always
   * has the durable in-app request path, so it needs no adapter row.
   */
  it("always allows the operator channel", async () => {
    candidates({ id: "channel:operator", kind: "channel", name: "operator" });
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["channel:operator"]);
    expect(listFlowProviders).toHaveBeenCalledWith({ workspaceId: "ws-1", state: "active" });
  });

  it("requires a live adapter-backed provider for any other channel", async () => {
    candidates({ id: "channel:telegram", kind: "channel", name: "telegram" });
    listFlowProviders.mockReturnValue([
      {
        id: "p",
        name: "telegram",
        kind: "channel-message",
        managedBy: "channel-adapter",
        manifest: { channel: "telegram" },
      },
    ]);
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["channel:telegram"]);
  });

  it("refuses a channel whose provider is not adapter-managed", async () => {
    candidates({ id: "channel:telegram", kind: "channel", name: "telegram" });
    listFlowProviders.mockReturnValue([
      {
        id: "p",
        name: "telegram",
        kind: "channel-message",
        managedBy: "compiled-artifact",
        manifest: { channel: "telegram" },
      },
    ]);
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual([]);
  });

  it("only asks for ACTIVE providers, so a disabled adapter cannot substantiate one", async () => {
    candidates({ id: "channel:telegram", kind: "channel", name: "telegram" });
    listFlowProviders.mockReturnValue([]);
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual([]);
    expect(listFlowProviders).toHaveBeenCalledWith({ workspaceId: "ws-1", state: "active" });
  });

  it("matches a provider by id or by name", async () => {
    candidates({ id: "provider:acme", kind: "provider", name: "acme" });
    listFlowProviders.mockReturnValue([{ id: "flow_provider_x", name: "acme", manifest: {} }]);
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["provider:acme"]);
  });

  it("allows only job-runner as a service", async () => {
    candidates(
      { id: "service:job-runner", kind: "service", name: "job-runner" },
      { id: "service:invented", kind: "service", name: "invented" },
    );
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["service:job-runner"]);
  });

  it("requires a real agent profile", async () => {
    candidates({ id: "agent:main", kind: "agent", name: "main" });
    getAgentProfile.mockReturnValue({ id: "main" });
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["agent:main"]);
    getAgentProfile.mockReturnValue(undefined);
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual([]);
  });

  /**
   * #919: the runtime grant of a compiled flow reads the same declarations
   * through the same existence rule, so a flow the report passes is a flow the
   * grant admits, and an agent the report fails is one the build refuses.
   */
  it("hands the runtime grant exactly the declared agents the report passes", async () => {
    candidates(
      { id: "agent:zz-reviewer", kind: "agent", name: "zz-reviewer" },
      { id: "agent:zz-ghost", kind: "agent", name: "zz-ghost" },
      { id: "skill:zz-style", kind: "skill", name: "zz-style" },
    );
    getAgentProfile.mockImplementation((id: string) => (id === "zz-reviewer" ? { agentId: "zz-reviewer" } : undefined));
    resolveSkillWithContext.mockResolvedValue({ name: "zz-style" });

    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["agent:zz-reviewer", "skill:zz-style"]);
    expect(resolveFlowRuntimeAgents(flow)).toEqual({ agentIds: ["zz-reviewer"], missing: ["zz-ghost"] });
  });

  it("treats a blank agent declaration as missing in both, never as the default agent", async () => {
    // The registry reads a blank id as `main`; neither the report nor the grant may.
    candidates({ id: "agent:", kind: "agent", name: "" });
    getAgentProfile.mockImplementation(() => ({ agentId: "main" }));

    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual([]);
    expect(resolveFlowRuntimeAgents(flow)).toEqual({ agentIds: [], missing: [""] });
  });

  it("requires a flow to exist in the workspace, matched case-insensitively", async () => {
    candidates({ id: "flow:Triage", kind: "flow", name: "Triage" });
    listFlows.mockResolvedValue([{ name: "triage" }]);
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["flow:Triage"]);
    listFlows.mockResolvedValue([{ name: "other" }]);
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual([]);
  });

  it("refuses a kind it does not know", async () => {
    candidates({ id: "quantum:thing", kind: "quantum", name: "thing" });
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual([]);
  });
});

describe("it does no work it does not need", () => {
  it("does not read the tool allowlist when no tool is in play", async () => {
    candidates({ id: "service:job-runner", kind: "service", name: "job-runner" });
    await resolveFlowdownCapabilityInventory(flow, context);
    expect(readAgentToolAllowlist).not.toHaveBeenCalled();
  });

  it("does not list providers or flows when none is in play", async () => {
    candidates({ id: "service:job-runner", kind: "service", name: "job-runner" });
    await resolveFlowdownCapabilityInventory(flow, context);
    expect(listFlowProviders).not.toHaveBeenCalled();
    expect(listFlows).not.toHaveBeenCalled();
  });

  it("dedupes candidates that arrive from both declared and implicit", async () => {
    checkCapabilities.mockReturnValue({
      declared: [{ id: "service:job-runner", kind: "service", name: "job-runner" }],
      implicit: [{ id: "service:job-runner", kind: "service", name: "job-runner" }],
    });
    expect(await resolveFlowdownCapabilityInventory(flow, context)).toEqual(["service:job-runner"]);
  });
});
