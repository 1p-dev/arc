import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The gather (agents/tools/policy/turn-visibility.ts, chunk 22) reads the
// speak-back mode from the runtime module directly; the seam double it used
// to carry would be inert against it.
vi.mock("../../runtime/src/voice/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/voice/conversation-modes.js")>()),
  shouldUseSpeakBackMode: () => false,
  SPEAK_BACK_TOOL: "speak_back",
}));

import { __clearAllowlistCache, readAgentToolAllowlist, readAgentToolAllowlistSync, readAgentToolPolicySync } from "../../runtime/src/agents/tools/policy/allowlist.js";
import { getDefaultConfig } from "../../runtime/src/agents/prompt-config/config.js";
import { recordPluginTool } from "../../runtime/src/agents/tools/registry/catalog.js";
import {
  requiresOperatorNotifyTool,
  requiresTeammateTool,
  requiresToolLoader,
} from "../../runtime/src/agents/tools/policy/visibility.js";
import { resolveToolVisibility } from "../../runtime/src/agents/tools/policy/turn-visibility.js";

describe("ordinary runtime-tool visibility floor", () => {
  let directory: string;
  let previousConfigPath: string | undefined;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "tools-visibility-floor-"));
    previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
    fs.writeFileSync(
      process.env.PLAYER_ONE_CONFIG_PATH,
      JSON.stringify({
        agents: {
          list: [
            {
              id: "scout",
              tools: {
                profile: "minimal",
                alsoAllow: ["context_search", "web_search", "web_fetch"],
              },
            },
          ],
        },
      }),
    );
    __clearAllowlistCache();
    recordPluginTool({
      name: "tools_load",
      description: "Load an allowed tool into this session",
    });
    recordPluginTool({
      name: "teammate",
      description: "Message another trusted Player One agent",
    });
    recordPluginTool({
      name: "operator_notify",
      description: "Raise a one-way alert to the operator",
    });
  });

  afterEach(() => {
    __clearAllowlistCache();
    if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
    else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("keeps tools_load and teammate in an ordinary minimal agent's a2a manifest", () => {
    const visibility = resolveToolVisibility(
      getDefaultConfig("worker"),
      "scout",
      "agent:scout:subagent:a2a-test",
    );

    expect(visibility.forceLoaded.map((tool) => tool.name)).toContain("tools_load");
    // 2026-11-07 (Frank): teammate left the default force-loaded kernel (now
    // context_search, tools_load and skills_load only; a loaded tool joins the
    // running turn, so answering a team message costs one tools_load). The floor
    // still admits it past this minimal policy, so it is a discoverable tool
    // here rather than a force-loaded one.
    expect(visibility.forceLoaded.map((tool) => tool.name)).not.toContain("teammate");
    expect(visibility.discoverable.map((tool) => tool.name)).toContain("teammate");
  });

  it("keeps operator_notify visible under an exclusive allowlist that omits it", () => {
    // #339: the agent most likely to need the operator route is the one held to
    // a public/support surface, so an exclusive `allow` must not be able to
    // remove it. This is the layer that decides -- the runtime's matching rule
    // protects the name from its own filter but cannot attach what this filter
    // dropped, which is why the first fix did not hold.
    fs.writeFileSync(
      process.env.PLAYER_ONE_CONFIG_PATH!,
      JSON.stringify({
        agents: { list: [{ id: "scout", tools: { allow: ["context_search"] } }] },
      }),
    );
    __clearAllowlistCache();

    const visibility = resolveToolVisibility(
      getDefaultConfig("worker"),
      "scout",
      "agent:scout:subagent:a2a-notify",
    );

    const everyTier = [
      ...visibility.forceLoaded,
      ...visibility.hinted,
      ...visibility.discoverable,
    ].map((tool) => tool.name);
    expect(everyTier).toContain("operator_notify");
    // The allowlist still restricts everything it is supposed to: teammate is
    // kept out of a public/support policy that did not ask for it.
    expect(everyTier).not.toContain("teammate");
  });

  it("does not give operator_notify to a deny-all or sandboxed agent", () => {
    // The carve-outs the runtime states: deny "*" still yields a toolless
    // agent, and a sandboxed agent does not have the tool at all (operator
    // ruling, 2026-10-20).
    expect(requiresOperatorNotifyTool("relay", false, { profile: "minimal", deny: ["*"] })).toBe(
      false,
    );
    expect(requiresOperatorNotifyTool("relay", true, null)).toBe(false);
    expect(requiresOperatorNotifyTool("passthrough", false, null)).toBe(false);
    expect(requiresOperatorNotifyTool("engram", false, null)).toBe(false);
    expect(requiresOperatorNotifyTool("relay", false, null)).toBe(true);
  });

  it("keeps a hard-excluded vault tool off every tier even when the policy allows it", () => {
    // The exclusion an operator cannot lift: `alsoAllow` accepts the name and
    // the tool still never reaches the agent (#515). Pinned here because the
    // loader now reads the same owner and must not drift from this gate.
    fs.writeFileSync(
      process.env.PLAYER_ONE_CONFIG_PATH!,
      JSON.stringify({
        agents: {
          list: [{ id: "scout", tools: { profile: "minimal", alsoAllow: ["oc_vault_manage"] } }],
        },
      }),
    );
    __clearAllowlistCache();
    recordPluginTool({ name: "oc_vault_manage", description: "Administer the vault" });

    const visibility = resolveToolVisibility(
      getDefaultConfig("worker"),
      "scout",
      "agent:scout:subagent:a2a-vault",
    );

    for (const tier of [visibility.forceLoaded, visibility.hinted, visibility.discoverable]) {
      expect(tier.map((tool) => tool.name)).not.toContain("oc_vault_manage");
    }
  });

  it("does not bypass an explicit deny-all policy", () => {
    const policy = { profile: "minimal", deny: ["*"] };

    expect(requiresToolLoader("relay", false, policy)).toBe(false);
    expect(requiresTeammateTool("relay", false, policy)).toBe(false);
  });

  it("fails closed when the policy config is missing or invalid", async () => {
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH!;
    for (const failure of ["missing", "invalid"] as const) {
      if (failure === "missing") fs.rmSync(configPath, { force: true });
      else fs.writeFileSync(configPath, "{invalid-json");
      __clearAllowlistCache();

      expect(await readAgentToolAllowlist("scout")).toEqual(new Set());
      expect(readAgentToolAllowlistSync("scout")).toEqual(new Set());
      expect(readAgentToolPolicySync("scout")).toEqual({ deny: ["*"] });

      const visibility = resolveToolVisibility(
        getDefaultConfig("worker"),
        "scout",
        `agent:scout:subagent:a2a-${failure}`,
      );
      expect(visibility.forceLoaded.map((tool) => tool.name)).not.toContain("tools_load");
      expect(visibility.forceLoaded.map((tool) => tool.name)).not.toContain("teammate");
    }
  });

  it("keeps a readable missing policy unmanaged", async () => {
    fs.writeFileSync(
      process.env.PLAYER_ONE_CONFIG_PATH!,
      JSON.stringify({ agents: { list: [{ id: "scout" }] } }),
    );
    __clearAllowlistCache();

    expect(await readAgentToolAllowlist("scout")).toBeNull();
    expect(readAgentToolAllowlistSync("scout")).toBeNull();
    expect(readAgentToolPolicySync("scout")).toBeNull();
  });

  it("fails closed for an absent agent in a readable config", async () => {
    fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, JSON.stringify({ agents: { list: [] } }));
    __clearAllowlistCache();

    expect(await readAgentToolAllowlist("scout")).toEqual(new Set());
    expect(readAgentToolAllowlistSync("scout")).toEqual(new Set());
    expect(readAgentToolPolicySync("scout")).toEqual({ deny: ["*"] });

    const visibility = resolveToolVisibility(
      getDefaultConfig("worker"),
      "scout",
      "agent:scout:subagent:a2a-absent",
    );
    expect(visibility.forceLoaded.map((tool) => tool.name)).not.toContain("tools_load");
    expect(visibility.forceLoaded.map((tool) => tool.name)).not.toContain("teammate");
  });
});
