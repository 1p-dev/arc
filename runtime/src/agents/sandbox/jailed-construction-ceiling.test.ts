/**
 * The jail's ceiling holds at tool construction too (review of 2026-10-20;
 * audit item 10): a jailed agent whose stored lists were edited by hand to name
 * tools outside the floor, the owner's built-in `sandbox_` tools among them,
 * is built none of them, while an owner-authored tool the catalogue grants it
 * is still built. The plugin layer is stubbed under the real names.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createPlayerOneCodingTools } from "../pi-tools.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { setCatalogue } from "../tools/dynamic/catalogue.js";

const { pluginStubs } = vi.hoisted(() => {
  const names = [
    "suggestion_record",
    "ui_show",
    "todo",
    "sandbox_search",
    "sandbox_agent_edit",
    "sandbox_nudge",
    "sandbox_workspace_share",
    "sandbox_workspace_unshare",
    "sandbox_workspace_list",
    "sandbox_order_status",
  ];
  return {
    pluginStubs: (existing: ReadonlySet<string> | undefined) =>
      names
        .filter((name) => !existing?.has(name))
        .map((name) => ({
          name,
          label: name,
          description: `${name} stub`,
          parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [] }),
        })),
  };
});

vi.mock("../../plugins/tools.js", () => ({
  resolvePluginTools: (params: { existingToolNames?: ReadonlySet<string> }) => pluginStubs(params.existingToolNames),
  getPluginToolMeta: () => undefined,
}));
vi.mock("../tools/image-tool.js", () => ({ createImageTool: () => null }));
vi.mock("../tools/web-tools.js", () => ({ createWebSearchTool: () => null, createWebFetchTool: () => null }));

const AGENT_ID = "jailbot";
const OUTSIDE = [
  "exec",
  "write",
  "sandbox_agent_edit",
  "sandbox_nudge",
  "sandbox_workspace_share",
  "sandbox_workspace_unshare",
  "sandbox_workspace_list",
];
const HAND_EDITED = ["read", "suggestion_record", "ui_show", "sandbox_search", "sandbox_order_status", ...OUTSIDE];

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("jailed-construction-ceiling-");
  env.writeAgentsConfig([{ id: AGENT_ID, sandbox: { mode: "all" } }]);
  invalidateAgentLocalResourcePrincipalCache();
  setCatalogue([{ name: "sandbox_order_status", availableToAgents: [AGENT_ID] }] as never);
});

afterEach(() => {
  setCatalogue([]);
  env.dispose();
  invalidateAgentLocalResourcePrincipalCache();
});

function built(): string[] {
  const config = {
    agents: {
      list: [
        {
          id: AGENT_ID,
          sandbox: { mode: "all" },
          tools: { allow: HAND_EDITED, sandbox: { tools: { allow: HAND_EDITED, deny: [] } } },
        },
      ],
    },
  } as PlayerOneConfig;
  return createPlayerOneCodingTools({
    config,
    sessionKey: `agent:${AGENT_ID}:telegram:direct:4711`,
    workspaceDir: env.directory,
    agentDir: env.directory,
    senderIsOwner: true,
  }).map((tool) => tool.name);
}

describe("a jailed agent's construction", () => {
  it("builds nothing outside the ceiling, whatever its stored lists name", () => {
    const names = built();
    // THE CONTROL: the floor and the agent's own authored tool are built.
    expect(names).toContain("read");
    expect(names).toContain("sandbox_search");
    expect(names).toContain("sandbox_order_status");
    for (const name of OUTSIDE) {
      expect(names, `${name} built for a jailed agent`).not.toContain(name);
    }
  });
});
