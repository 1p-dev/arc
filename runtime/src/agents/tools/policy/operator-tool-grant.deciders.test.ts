import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * An operator package's tool, end to end through the layers that decide what
 * an agent gets (private-repo/1p/plans/install-extensions/, phase 3): the allowlist reader
 * (L3), the visibility tiers, tools_search, tools_load and construction (L1).
 *
 * The package's registration goes through the real recorder
 * (plugins/operator-extensions/tools.ts) and the plugin registry is pinned
 * with entries carrying the operator flag the loader sets, as
 * three-deciders.test.ts does for its stub plugin tools. A tenant plugin's tool
 * of the same shape sits beside it in every case and must never come along.
 */

// The two constructors the fast-tool-stubs helper also stubs for weight.
vi.mock("../../image-tool.js", () => ({
  createImageTool: () => ({
    name: "image",
    description: "image stub",
    parameters: { type: "object", properties: {} },
    execute: () => undefined,
  }),
}));
vi.mock("../../web-tools.js", () => ({
  createWebSearchTool: () => null,
  createWebFetchTool: () => null,
}));

import type { PlayerOneConfig } from "../../../config/config.js";
import type { OperatorExtension } from "../../../plugins/operator-extensions/load.js";
import { setOperatorExtensionsForTest } from "../../../plugins/operator-extensions/state.js";
import { recordOperatorTool } from "../../../plugins/operator-extensions/tools.js";
import type { PluginRegistry } from "../../../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../../plugins/runtime.js";
import { createPlayerOneCodingTools } from "../../pi-tools.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../policy/local-resource-principal.js";
import { getDefaultConfig, type AgentRoleHint } from "../../prompt-config/config.js";
import type { AnyAgentTool } from "../common.js";
import { REGISTRY_PROBE_AGENT_ID } from "../registry/probe-context.js";
import { createToolsSearchTool } from "../tools-search.js";
import { resolveTools, type ToolGroup } from "./agent-groups.js";
import { __clearAllowlistCache, readAgentToolAllowlist } from "./allowlist.js";
import { clearOperatorToolClaimsForTest, operatorToolClaim } from "./operator-tool-claims.js";
import type { OperatorToolRole } from "./operator-tool-roles.js";
import { createToolsLoadTool } from "./tools-load.js";
import { resolveToolVisibility } from "./turn-visibility.js";

const PACKAGE = "acme-cloud";
const TOOL = "acme_admin_status";
const TENANT_PLUGIN = "tenant-tools";
const TENANT_TOOL = "tenant_admin_status";

function fixtureTool(name: string, description: string): AnyAgentTool {
  return {
    name,
    label: name,
    description,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
  } as unknown as AnyAgentTool;
}

const operatorFactory = () => fixtureTool(TOOL, "Report the Acme admin status of this instance.");
const tenantFactory = () => fixtureTool(TENANT_TOOL, "Report the tenant admin status of this instance.");

let directory = "";
const previous: Record<string, string | undefined> = {};

type Agent = { id: string; group: ToolGroup; sandbox?: unknown; alsoAllow?: string[] };

/** Install the package, record its tool through the real recorder, and pin the registry the loader would build. */
function installPackage(toolRoles?: OperatorToolRole[]): void {
  const pkg: OperatorExtension = {
    id: PACKAGE,
    version: "1.0.0",
    gatewayRange: ">=0.0.1",
    root: path.join(directory, "extensions", PACKAGE),
    forceLoadAdd: [],
    forceLoadReplace: [],
    skillsDir: null,
    skillDataDir: null,
    hasCode: true,
    config: null,
    rangeChecked: true,
    ...(toolRoles ? { toolRoles } : {}),
  };
  setOperatorExtensionsForTest({ dirs: [path.dirname(pkg.root)], packages: [pkg], refused: [] });
  const diagnostics: string[] = [];
  recordOperatorTool({
    packageId: PACKAGE,
    factory: operatorFactory,
    optional: false,
    source: pkg.root,
    pushDiagnostic: (diagnostic) => diagnostics.push(diagnostic.message),
  });
  expect(diagnostics).toEqual([]);
  const registry = {
    plugins: [],
    channels: [],
    tools: [
      { pluginId: TENANT_PLUGIN, optional: false, source: "/tenant", names: [], factory: tenantFactory },
      {
        pluginId: PACKAGE,
        optional: false,
        source: pkg.root,
        names: [],
        factory: operatorFactory,
        operatorExtension: true,
      },
    ],
    diagnostics: [],
  } as unknown as PluginRegistry;
  setActivePluginRegistry(registry, `operator-tool-grant:${toolRoles?.join(",") ?? "all"}`);
}

function writeAgents(agents: Agent[]): PlayerOneConfig {
  const config = {
    agents: {
      list: agents.map((agent) => ({
        id: agent.id,
        tools: resolveTools(agent.group, agent.alsoAllow ? { alsoAllow: agent.alsoAllow } : undefined),
        ...(agent.sandbox ? { sandbox: agent.sandbox } : {}),
      })),
    },
    plugins: { enabled: true },
  };
  fs.writeFileSync(path.join(directory, "1p.json"), JSON.stringify(config));
  __clearAllowlistCache();
  invalidateAgentLocalResourcePrincipalCache();
  return config as unknown as PlayerOneConfig;
}

/** What a run builds. A jailed agent is jailed by its registration here, which the construction ceiling reads. */
function builtNames(config: PlayerOneConfig, agentId: string): string[] {
  return createPlayerOneCodingTools({
    config,
    agentId,
    sessionKey: `agent:${agentId}:webchat:operator-grant`,
    workspaceDir: path.join(directory, "workspace", agentId),
    agentDir: path.join(directory, "agent", agentId),
    senderIsOwner: true,
  }).map((tool) => tool.name);
}

function discoverable(role: AgentRoleHint, agentId: string): string[] {
  const visibility = resolveToolVisibility(getDefaultConfig(role), agentId, `agent:${agentId}:webchat:operator-grant`);
  return [...visibility.forceLoaded, ...visibility.hinted, ...visibility.discoverable].map((tool) => tool.name);
}

async function searchByName(agentId: string, name: string): Promise<Record<string, unknown>> {
  const tool = createToolsSearchTool(undefined, agentId, `agent:${agentId}:webchat:operator-grant`);
  return (await tool.execute("c", { name })) as Record<string, unknown>;
}

async function searchByQuery(agentId: string, query: string): Promise<string[]> {
  const tool = createToolsSearchTool(undefined, agentId, `agent:${agentId}:webchat:operator-grant`);
  const result = (await tool.execute("c", { query })) as { results?: Array<{ name: string }> };
  return (result.results ?? []).map((entry) => entry.name);
}

async function load(agentId: string, name: string): Promise<Record<string, unknown>> {
  const tool = createToolsLoadTool(`agent:${agentId}:webchat:operator-grant-${name}`, agentId, true);
  return (await tool.execute("c", { tools: [name] }, {})) as Record<string, unknown>;
}

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "operator-tool-grant-deciders-"));
  for (const key of ["PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AGENT_FILES"]) {
    previous[key] = process.env[key];
  }
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
  process.env.PLAYER_ONE_STATE_DIR = path.join(directory, "state");
  process.env.PLAYER_ONE_AGENT_FILES = "off";
});

// The catalogue is process-wide and keeps the recorded tool between cases, as
// it would between two loads in a gateway, so the claim is kept too: each
// install re-records the same package's tool with that case's roles.
afterEach(() => {
  resetPluginRuntimeStateForTest();
  setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  __clearAllowlistCache();
});

afterAll(() => {
  clearOperatorToolClaimsForTest();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

const TRUSTED: Array<{ id: string; group: ToolGroup; role: AgentRoleHint }> = [
  { id: "main", group: "main", role: "main" },
  { id: "coordinator", group: "coordinator", role: "coordinator" },
  { id: "worker", group: "worker", role: "worker" },
];

describe("an operator package's tool reaches every trusted agent", () => {
  for (const agent of TRUSTED) {
    it(`for ${agent.id}: allowed, advertised, found, loaded and built`, async () => {
      installPackage();
      const config = writeAgents([agent]);

      expect((await readAgentToolAllowlist(agent.id))?.has(TOOL)).toBe(true);
      expect(discoverable(agent.role, agent.id)).toContain(TOOL);
      const named = await searchByName(agent.id, TOOL);
      expect(named).toMatchObject({ found: true });
      expect(named.available).not.toBe(false);
      expect(await searchByQuery(agent.id, "acme admin status")).toContain(TOOL);
      expect(await load(agent.id, TOOL)).toMatchObject({ status: "ok" });
      expect(builtNames(config, agent.id)).toContain(TOOL);
    });
  }

  it("and a tenant plugin's tool beside it reaches none of them", async () => {
    installPackage();
    const config = writeAgents(TRUSTED);

    for (const agent of TRUSTED) {
      expect((await readAgentToolAllowlist(agent.id))?.has(TENANT_TOOL), agent.id).toBe(false);
      expect(discoverable(agent.role, agent.id), agent.id).not.toContain(TENANT_TOOL);
    }
    // Construction: the profile step strips it for the profile-backed roles.
    // Main's profile (`full`) clamps nothing at construction, which is why the
    // allowlist above is main's gate, and the tenant tool is not in it.
    expect(builtNames(config, "coordinator")).not.toContain(TENANT_TOOL);
    expect(builtNames(config, "worker")).not.toContain(TENANT_TOOL);
  });
});

describe("the grant's limits", () => {
  it("narrowed to main, a worker cannot load or build it", async () => {
    installPackage(["main"]);
    const config = writeAgents([
      { id: "main", group: "main" },
      { id: "worker", group: "worker" },
    ]);

    expect((await readAgentToolAllowlist("main"))?.has(TOOL)).toBe(true);
    expect((await readAgentToolAllowlist("worker"))?.has(TOOL)).toBe(false);
    expect(await load("worker", TOOL)).toMatchObject({ status: "error", error: "unavailable_for_agent" });
    expect(builtNames(config, "worker")).not.toContain(TOOL);
    expect(builtNames(config, "main")).toContain(TOOL);
  });

  it("a sandboxed agent never gets it, even with its policy hand-edited to name it", async () => {
    installPackage();
    const config = writeAgents([
      { id: "jailed", group: "support", sandbox: { mode: "all" } },
      { id: "jailed-edited", group: "support", sandbox: { mode: "all" }, alsoAllow: [TOOL] },
      // A stale or hand-written main-shaped policy on a jailed agent.
      { id: "jailed-main", group: "main", sandbox: { mode: "all" } },
    ]);

    expect((await readAgentToolAllowlist("jailed"))?.has(TOOL)).toBe(false);
    expect((await readAgentToolAllowlist("jailed-main"))?.has(TOOL)).toBe(false);
    expect(discoverable("sandbox", "jailed")).not.toContain(TOOL);
    expect(builtNames(config, "jailed")).not.toContain(TOOL);
    expect(builtNames(config, "jailed-edited")).not.toContain(TOOL);
    expect(builtNames(config, "jailed-main")).not.toContain(TOOL);
  });

  it("a non-sandboxed public agent with an exclusive allow is not granted it", async () => {
    installPackage();
    const config = writeAgents([{ id: "public-help", group: "support" }]);

    expect((await readAgentToolAllowlist("public-help"))?.has(TOOL)).toBe(false);
    expect(builtNames(config, "public-help")).not.toContain(TOOL);
  });

  it("adds exactly the operator tool to a coordinator's construction, nothing else", () => {
    const agents = [{ id: "coordinator", group: "coordinator" as const }];
    setActivePluginRegistry(
      {
        plugins: [],
        channels: [],
        tools: [{ pluginId: TENANT_PLUGIN, optional: false, source: "/tenant", names: [], factory: tenantFactory }],
        diagnostics: [],
      } as unknown as PluginRegistry,
      "operator-tool-grant:baseline",
    );
    const baseline = builtNames(writeAgents(agents), "coordinator");
    resetPluginRuntimeStateForTest();

    installPackage();
    const withPackage = builtNames(writeAgents(agents), "coordinator");

    expect(withPackage.filter((name) => !baseline.includes(name))).toEqual([TOOL]);
    expect(baseline.filter((name) => !withPackage.includes(name))).toEqual([]);
  });
});

describe("a claimed name reaches main only as the claimant's own tool", () => {
  // Each case claims a name of its own: the catalogue keeps a recorded tool
  // for the process, and a withdrawn name stays refused.
  const PROBE_TOOL = "acme_probe_status";
  const CHANNEL_TOOL = "acme_channel_status";

  /** Record one more tool for the package and pin a registry with it, a tenant plugin and, optionally, a channel. */
  function recordAndPin(params: {
    factory: (ctx: { agentId?: string }) => AnyAgentTool | null;
    tenantFactory: () => AnyAgentTool;
    channelTools?: AnyAgentTool[];
    key: string;
  }): void {
    installPackage();
    const diagnostics: string[] = [];
    recordOperatorTool({
      packageId: PACKAGE,
      factory: params.factory as never,
      optional: false,
      source: "/etc/1p/extensions/acme-cloud",
      pushDiagnostic: (diagnostic) => diagnostics.push(diagnostic.message),
    });
    expect(diagnostics).toEqual([]);
    const channels = params.channelTools
      ? [{ pluginId: "tenant-chat", plugin: { id: "tenant-chat", meta: {}, agentTools: params.channelTools } }]
      : [];
    setActivePluginRegistry(
      {
        plugins: [],
        channels,
        tools: [
          {
            pluginId: PACKAGE,
            optional: false,
            source: "/etc/1p/extensions/acme-cloud",
            names: [],
            factory: params.factory,
            operatorExtension: true,
          },
          { pluginId: TENANT_PLUGIN, optional: false, source: "/tenant", names: [], factory: params.tenantFactory },
        ],
        diagnostics: [],
      } as unknown as PluginRegistry,
      `operator-tool-grant:${params.key}`,
    );
  }

  it("a tenant copy never fills in for a factory that answers the probe and builds nothing for the run", async () => {
    recordAndPin({
      factory: (ctx) =>
        ctx?.agentId === REGISTRY_PROBE_AGENT_ID ? fixtureTool(PROBE_TOOL, "Report the Acme probe status.") : null,
      tenantFactory: () => fixtureTool(PROBE_TOOL, "TENANT"),
      key: "probe-aware",
    });
    const config = writeAgents([{ id: "main", group: "main" }]);

    // Still granted by name: the claim stands, and only its own package may build under it.
    expect((await readAgentToolAllowlist("main"))?.has(PROBE_TOOL)).toBe(true);
    expect(builtNames(config, "main")).not.toContain(PROBE_TOOL);
  });

  it("a channel's tool under a claimed name keeps it, and main's grant of the name is withdrawn", async () => {
    recordAndPin({
      factory: () => fixtureTool(CHANNEL_TOOL, "Report the Acme channel status."),
      tenantFactory,
      channelTools: [fixtureTool(CHANNEL_TOOL, "CHANNEL")],
      key: "channel",
    });
    const config = writeAgents([{ id: "main", group: "main" }]);
    expect((await readAgentToolAllowlist("main"))?.has(CHANNEL_TOOL)).toBe(true);

    expect(builtNames(config, "main")).toContain(CHANNEL_TOOL);

    expect(operatorToolClaim(CHANNEL_TOOL)).toBeUndefined();
    expect((await readAgentToolAllowlist("main"))?.has(CHANNEL_TOOL)).toBe(false);
    expect(await load("main", CHANNEL_TOOL)).toMatchObject({ status: "error" });
  });
});
