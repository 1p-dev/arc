import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadTools } from "../../easyclaw/src/agents/tools/policy/session-loaded-tools.js";
import { recordPluginTool } from "../../easyclaw/src/agents/tools/registry/catalog.js";
import { createToolsLoadTool } from "../../easyclaw/src/agents/tools/policy/tools-load.js";

/**
 * tools_load's owner-only verdict reads the gateway's name authority, not a
 * hand-kept mirror.
 *
 * The 2026-06-30 loop closed with a plugin-registry `ownerOnly` flag kept in
 * sync BY HAND with the gateway's owner-only set. A name owner-only on the
 * gateway side but unflagged in the plugin registry would load with
 * status:ok for a non-owner and then return "Tool not found" at every call
 * -- the exact deadlock, reopened by drift instead of by design. Since
 * chunk 07 stage-one step 2 the loader's verdict is the UNION of the
 * registry flag and the gateway's `isOwnerOnlyToolName` (via the tool-policy
 * seam), so the mirror cannot drift the loop back into existence.
 *
 * The first case is the bite: a registry entry named `cron` with NO
 * ownerOnly flag. Before the union it loaded ok for a non-owner; now it
 * refuses `owner_only`. The owner-sender case pins the other side of the
 * gate (identical input, opposite gate value, opposite outcome).
 */

vi.mock("../../easyclaw/src/agents/tools/policy/session-loaded-tools.js", () => ({
  loadTools: vi.fn(),
}));

// No allowlist ceiling: an unmanaged agent, so the owner-only gate is the
// only thing standing between the load and the persisted deadlock.
// The loader reads its policy from these two modules directly (they are
// its siblings now, not seam imports), so this is where the doubles go.
vi.mock("../../easyclaw/src/agents/tools/policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/agents/tools/policy/allowlist.js")>()),
  readAgentToolAllowlist: () => null,
}));

vi.mock("../../easyclaw/src/agents/tools/policy/not-found.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/agents/tools/policy/not-found.js")>()),
  policyDeniedRemedy: () => "ask the operator to add it to your role's tool policy.",
}));

const mockedLoadTools = vi.mocked(loadTools);

describe("tools_load owner-only verdicts come from the shared authority", () => {
  beforeEach(() => {
    // Deliberately NOT flagged ownerOnly: the drifted-mirror shape. The name
    // normalizes into the gateway's owner-only fallback set.
    recordPluginTool({ name: "cron", description: "Manage gateway cron jobs (drift fixture)" });
    // Flagged in the registry, as production records it: the pre-existing
    // Phase 0 behaviour that must not regress.
    recordPluginTool({
      name: "oc_cron",
      description: "Manage gateway cron jobs",
      ownerOnly: true,
    });
    mockedLoadTools.mockResolvedValue({ added: [], alreadyPresent: [] });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("refuses a gateway-owner-only name the registry forgot to flag (non-owner)", async () => {
    const tool = createToolsLoadTool(undefined, "worker", false);

    const result: Record<string, any> = await tool.execute(
      "call-drifted-cron",
      { tools: ["cron"] },
      { sessionKey: "agent:worker:aa:owner-authority", agentId: "worker" },
    );

    expect(result).toMatchObject({ status: "error", error: "owner_only" });
    // The refusal is terminal guidance, not a retry invitation.
    expect(result.message).toContain("Do NOT retry");
    // Never persisted: a persisted name would come back `alreadyPresent` and
    // deadlock recovery forever (the live bug).
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("loads the same name for an owner sender (the gate, not the name, decides)", async () => {
    mockedLoadTools.mockResolvedValue({ added: ["cron"], alreadyPresent: [] });
    const tool = createToolsLoadTool(undefined, "worker", true);

    const result: Record<string, any> = await tool.execute(
      "call-owner-cron",
      { tools: ["cron"] },
      { sessionKey: "agent:worker:aa:owner-authority-owner", agentId: "worker" },
    );

    expect(result).toMatchObject({ status: "ok", loaded: ["cron"] });
    expect(mockedLoadTools).toHaveBeenCalledWith(
      "worker",
      "agent:worker:aa:owner-authority-owner",
      ["cron"],
    );
  });

  it("still refuses a registry-flagged owner-only tool for a non-owner (Phase 0 regression pin)", async () => {
    const tool = createToolsLoadTool(undefined, "worker", false);

    const result: Record<string, any> = await tool.execute(
      "call-oc-cron",
      { tools: ["oc_cron"] },
      { sessionKey: "agent:worker:aa:owner-authority-flagged", agentId: "worker" },
    );

    expect(result).toMatchObject({ status: "error", error: "owner_only" });
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });
});
