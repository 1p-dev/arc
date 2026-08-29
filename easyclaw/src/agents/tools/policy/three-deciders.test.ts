import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Chunk 07 stage one, step 0: the three deciders agree.
 *
 * "Can this agent call this tool on this turn" is answered three times: the
 * plugin's visibility resolver decides what is ATTACHED (the allow list the
 * tools phase hands the gateway), the gateway's policy pipeline decides what
 * survives its own filters (createOpenClawCodingTools), and dispatch accepts
 * the intersection in allow-list order (attempt.ts baseTools step). This is
 * the test the tool-loading plan wanted and could not write while the halves
 * lived in two packages: for a fixed input, the attached set, the post-policy
 * set, and what dispatch accepts must be the same set.
 *
 * It deliberately reaches across into the plugin (precedent:
 * acp-test-convergence.test.ts) because the defect class IS the gap between
 * the packages (#339, the owner-only dispatch loop).
 *
 * Plugin-provided tools do not exist in a unit environment, so the fixture
 * registers stub plugin tools for exactly the attached names the gateway does
 * not construct natively. That keeps the test about POLICY agreement, not
 * about which subsystems happen to be configured in a bare test process.
 *
 * The last case pins the one divergence that exists today: a session-loaded
 * owner-only tool for a non-owner sender is attached by the resolver and
 * dropped at dispatch (the Phase 0 WARN in attempt.ts). Stage-one step 2
 * makes the loader refuse it instead; when that lands, this pin is updated
 * deliberately, not silently.
 */

// The two constructors the fast-tool-stubs helper also stubs for weight; the
// plugin registry stays real so the pinned-registry path is exercised.
vi.mock("../image-tool.js", () => ({
  createImageTool: () => ({
    name: "image",
    description: "image stub",
    parameters: { type: "object", properties: {} },
    execute: () => undefined,
  }),
}));
vi.mock("../web-tools.js", () => ({
  createWebSearchTool: () => null,
  createWebFetchTool: () => null,
}));

import type { OpenClawConfig } from "../../../config/config.js";
import { resolveStorePath } from "../../../config/sessions/paths.js";
import { mutateSessionStoreEntry } from "../../../config/sessions/store.js";
import type { PluginRegistry } from "../../../plugins/registry.js";
import {
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../../plugins/runtime.js";
import { createOpenClawCodingTools } from "../../pi-tools.js";

const pluginSrc = path.resolve(import.meta.dirname, "../../../../../plugin/src");
const loadPluginModule = (relative: string) =>
  import(pathToFileURL(path.join(pluginSrc, relative)).href);

// Loaded dynamically: the plugin is a separate package and a static import
// would pull its tree into this one's type program (rootDir).
let resolveToolVisibility: (
  config: unknown,
  agentId: string,
  sessionKey: string,
  isSandbox?: boolean,
) => { forceLoaded: Array<{ name: string }> };
let getLoadedTools: (agentId: string, sessionKey: string) => string[];
let getDefaultConfig: (role: string) => unknown;
let resolveTools: (
  group: string,
  overrides?: { alsoAllow?: string[]; deny?: string[] },
) => Record<string, unknown>;
let clearAllowlistCache: () => void;

beforeAll(async () => {
  const visibility = await loadPluginModule("tools-visibility.ts");
  resolveToolVisibility = visibility.resolveToolVisibility;
  // The session's loaded tools are this directory's own module since chunk 07
  // stage two; the plugin reads them through the easy-tool-visibility seam.
  ({ getLoadedTools } = await import("./session-loaded-tools.js"));
  const promptConfig = await loadPluginModule("prompt-config.ts");
  getDefaultConfig = promptConfig.getDefaultConfig;
  // The group resolver is this directory's own module; the plugin's copy of
  // the path was a re-export shim until chunk 05 deleted it.
  const groups = await import("./agent-groups.js");
  resolveTools = groups.resolveTools as unknown as typeof resolveTools;
  const allowlist = await import("./allowlist.js");
  clearAllowlistCache = allowlist.__clearAllowlistCache;
});

function stubPluginTool(name: string) {
  return {
    name,
    description: `${name} fixture stub`,
    parameters: { type: "object", properties: {} },
    execute: () => undefined,
  };
}

function pinFixtureRegistry(pluginToolNames: string[]): void {
  const registry = {
    plugins: [],
    channels: [],
    tools: pluginToolNames.map((name) => ({
      pluginId: "three-deciders-fixture",
      optional: false,
      source: "three-deciders-fixture",
      factory: () => stubPluginTool(name),
    })),
    diagnostics: [],
  } as unknown as PluginRegistry;
  setActivePluginRegistry(registry, `three-deciders:${pluginToolNames.join(",")}`);
}

describe("load, advertise and dispatch agree on the effective tool set", () => {
  let directory: string;

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    clearAllowlistCache?.();
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });

  function setUpFixture(params: {
    agentId: string;
    tools: Record<string, unknown>;
  }): OpenClawConfig {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "three-deciders-"));
    const config = {
      agents: { list: [{ id: params.agentId, tools: params.tools }] },
      plugins: { enabled: true },
    };
    const configPath = path.join(directory, "openclaw.json");
    fs.writeFileSync(configPath, JSON.stringify(config));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(directory, "state"));
    clearAllowlistCache();
    return config as unknown as OpenClawConfig;
  }

  function gatewayToolNames(params: {
    config: OpenClawConfig;
    agentId: string;
    sessionKey: string;
    senderIsOwner: boolean;
  }): string[] {
    return createOpenClawCodingTools({
      config: params.config,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      workspaceDir: path.join(directory, "workspace"),
      agentDir: path.join(directory, "agent"),
      senderIsOwner: params.senderIsOwner,
    }).map((tool) => tool.name);
  }

  /** The attempt.ts baseTools contract: allow-list order, first win, drop absentees. */
  function dispatchAccepts(allow: string[], constructed: string[]): string[] {
    const available = new Set(constructed);
    const seen = new Set<string>();
    const accepted: string[] = [];
    for (const name of allow) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (available.has(name)) accepted.push(name);
    }
    return accepted;
  }

  function attachedNames(role: string, agentId: string, sessionKey: string): string[] {
    return resolveToolVisibility(getDefaultConfig(role), agentId, sessionKey).forceLoaded.map(
      (tool) => tool.name,
    );
  }

  const agreementCases: Array<{ name: string; role: string; agentId: string; group: string }> = [
    { name: "worker group defaults", role: "worker", agentId: "worker", group: "worker" },
    {
      name: "coordinator group defaults",
      role: "coordinator",
      agentId: "coordinator",
      group: "coordinator",
    },
    { name: "main group defaults", role: "main", agentId: "main", group: "main" },
  ];

  for (const testCase of agreementCases) {
    it(`agrees for ${testCase.name}`, () => {
      const sessionKey = `agent:${testCase.agentId}:webchat:three-deciders`;
      const config = setUpFixture({
        agentId: testCase.agentId,
        tools: resolveTools(testCase.group),
      });

      // Probe which attached names the gateway constructs natively, then
      // register the remainder as plugin tools, the way the live plugin does.
      const attached = attachedNames(testCase.role, testCase.agentId, sessionKey);
      pinFixtureRegistry([]);
      const nativeNames = new Set(
        gatewayToolNames({ config, agentId: testCase.agentId, sessionKey, senderIsOwner: true }),
      );
      pinFixtureRegistry(attached.filter((name) => !nativeNames.has(name)));

      const postPolicy = gatewayToolNames({
        config,
        agentId: testCase.agentId,
        sessionKey,
        senderIsOwner: true,
      });
      const accepted = dispatchAccepts(attached, postPolicy);

      // The gateway's post-policy set keeps every attached name...
      expect(attached.filter((name) => !postPolicy.includes(name))).toEqual([]);
      // ...and dispatch accepts exactly the attached set, in allow-list order.
      expect(accepted).toEqual(attached);
    });
  }

  it("pins today's owner-only divergence: attached but dropped at dispatch (Phase 0)", async () => {
    const agentId = "worker";
    const sessionKey = `agent:${agentId}:webchat:three-deciders-owner-only`;
    const config = setUpFixture({
      agentId,
      tools: resolveTools("worker", { alsoAllow: ["oc_cron"] }),
    });

    // A stale session-loaded owner-only tool (the 2026-06-30 incident shape).
    await mutateSessionStoreEntry({
      storePath: resolveStorePath(undefined, { agentId }),
      sessionKey,
      mutate: (existing) => ({
        sessionId: "three-deciders-fixture",
        ...(existing ?? {}),
        loadedTools: ["oc_cron"],
        updatedAt: 1,
      }),
    });
    // Prove the plugin reads the entry we wrote (same store, both resolvers).
    expect(getLoadedTools(agentId, sessionKey)).toEqual(["oc_cron"]);

    const attached = attachedNames("worker", agentId, sessionKey);
    expect(attached).toContain("oc_cron");

    pinFixtureRegistry([]);
    const nativeNames = new Set(
      gatewayToolNames({ config, agentId, sessionKey, senderIsOwner: false }),
    );
    pinFixtureRegistry(attached.filter((name) => name !== "oc_cron" && !nativeNames.has(name)));

    const postPolicy = gatewayToolNames({ config, agentId, sessionKey, senderIsOwner: false });
    const accepted = dispatchAccepts(attached, postPolicy);

    // The divergence: the resolver attaches oc_cron, dispatch drops it.
    expect(postPolicy).not.toContain("oc_cron");
    expect(accepted).not.toContain("oc_cron");
    expect(accepted).toEqual(attached.filter((name) => name !== "oc_cron"));
  });
});
