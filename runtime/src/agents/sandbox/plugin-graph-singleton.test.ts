import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import { invalidateAgentRoleCache, resolveAgentSkillRole } from "../skills/agent-skill-role.js";
import { getAgentOwner, loadAgentOwnershipCache, setAgentOwner } from "./ownership.js";
import { invalidateSandboxCache } from "./sandboxed-agents.js";

/**
 * Three caches in this chunk, one copy of each per process.
 *
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles
 * it with a jiti instance of its own, so every module behind a seam is
 * evaluated a second time in a registry the core graph cannot see. A cache does
 * not fail loudly when that happens -- it answers, from whatever it last read.
 * The failure is a stale security answer: an agent reported as not jailed after
 * its sandbox block was added, or an `assertOwnerOrThrow` that still allows an
 * edit the owner map no longer permits.
 *
 * Each cache is proven in BOTH directions: prime it in one graph, change the
 * world from the other, and require the first to see the change. One direction
 * alone would miss a half-shared arrangement, where a reader takes the shared
 * slot while a writer still assigns a module-local variable -- that reads as
 * convergent from one side and not the other. With two copies each would keep
 * serving what it primed, so a regression to a module-scoped `let` turns these
 * red rather than silent.
 *
 * The config-file cases pin the mtime deliberately: an mtime move would let a
 * second copy notice the change on its own and the case would prove nothing.
 *
 * The reverse direction needs the two cache invalidators, which `player-one-agents`
 * deliberately does not export because no plugin file calls them. The plugin
 * graph's own copies of the two modules are imported through the SAME jiti
 * instance instead, and asserted below to be the very objects the seam
 * re-exports -- so this widens the test's reach, not the seam's.
 */

type PluginSdkAgents = typeof import("../../agents/sandbox/ownership.js") &
  typeof import("../../agents/sandbox/sandboxed-agents.js") &
  typeof import("../../agents/policy/local-resource-principal.js") &
  typeof import("../../agents/skills/agent-skill-role.js");
type SandboxedAgentsModule = typeof import("./sandboxed-agents.js");
type PrincipalModule = typeof import("../policy/local-resource-principal.js");
type SkillRoleModule = typeof import("../skills/agent-skill-role.js");

let pluginGraph: PluginSdkAgents;
let pluginSandbox: SandboxedAgentsModule;
let pluginPrincipal: PrincipalModule;
let pluginRole: SkillRoleModule;
let directory = "";
let configPath = "";
let previousConfigPath: string | undefined;
let previousStateDir: string | undefined;
let previousAgentFiles: string | undefined;

/** Rewrite the config, holding its mtime still so only an explicit drop is felt. */
function writeConfigAtFixedMtime(agents: Array<Record<string, unknown>>): void {
  fs.writeFileSync(configPath, `${JSON.stringify({ agents: { list: agents } })}\n`);
  fs.utimesSync(configPath, 1_700_000_000, 1_700_000_000);
}

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of these modules in its graph.
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = Object.assign(
    {},
    await jiti.import(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "agents", "sandbox", "ownership.ts")),
    await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "agents", "sandbox", "sandboxed-agents.ts"),
    ),
    await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "agents", "policy", "local-resource-principal.ts"),
    ),
    await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "agents", "skills", "agent-skill-role.ts"),
    ),
  ) as PluginSdkAgents;
  pluginSandbox = (await jiti.import(
    fileURLToPath(new URL("./sandboxed-agents.ts", import.meta.url)),
  )) as SandboxedAgentsModule;
  pluginPrincipal = (await jiti.import(
    fileURLToPath(new URL("../policy/local-resource-principal.ts", import.meta.url)),
  )) as PrincipalModule;
  pluginRole = (await jiti.import(
    fileURLToPath(new URL("../skills/agent-skill-role.ts", import.meta.url)),
  )) as SkillRoleModule;
});

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agents-plugin-graph-"));
  configPath = path.join(directory, "1p.json");
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousAgentFiles = process.env.PLAYER_ONE_AGENT_FILES;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  invalidateSandboxCache();
  invalidateAgentRoleCache();
});

afterEach(() => {
  for (const [name, value] of [
    ["PLAYER_ONE_CONFIG_PATH", previousConfigPath],
    ["PLAYER_ONE_STATE_DIR", previousStateDir],
    ["PLAYER_ONE_AGENT_FILES", previousAgentFiles],
  ] as const) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  invalidateSandboxCache();
  invalidateAgentRoleCache();
  // The ownership cache is process-wide by design, so re-prime it from the
  // restored state dir rather than leaving this suite's temporary map behind
  // for whatever runs next in the same fork.
  loadAgentOwnershipCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("the agent caches across plugin loader module graphs", () => {
  it("loads a genuinely separate copy of the modules", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make every convergence check trivially true.
    expect(pluginGraph.isAgentJailed).not.toBe(isAgentJailed);
    expect(pluginGraph.setAgentOwner).not.toBe(setAgentOwner);
    expect(pluginPrincipal.isAgentJailed).not.toBe(isAgentJailed);
    expect(pluginRole.resolveAgentSkillRole).not.toBe(resolveAgentSkillRole);
  });

  it("reaches the plugin graph's own copies, not a third registry", () => {
    // The invalidators the reverse cases call come from these module handles
    // rather than from the seam. They are worth nothing unless they are the
    // same objects the seam re-exports, so that the drop lands on the cache the
    // plugin graph actually reads.
    expect(pluginPrincipal.isAgentJailed).toBe(pluginGraph.isAgentJailed);
    expect(pluginSandbox.invalidateSandboxCache).toBe(pluginGraph.invalidateSandboxCache);
    expect(pluginRole.resolveAgentSkillRole).toBe(pluginGraph.resolveAgentSkillRole);
  });

  it("lets a sandbox-cache drop from core reach the answer the plugin graph gives", () => {
    writeConfigAtFixedMtime([{ id: "jailbot", sandbox: { mode: "all" } }]);
    expect(pluginGraph.isAgentJailed("jailbot")).toBe(true);

    // The agent is un-jailed and the config mtime is held still, so nothing but
    // the explicit drop can tell the plugin graph.
    writeConfigAtFixedMtime([{ id: "jailbot", sandbox: { mode: "off" } }]);
    invalidateSandboxCache();

    expect(pluginGraph.isAgentJailed("jailbot")).toBe(false);
  });

  it("lets a role-cache drop from core reach the answer the plugin graph gives", () => {
    writeConfigAtFixedMtime([{ id: "helper", default: true }]);
    expect(pluginGraph.resolveAgentSkillRole("helper")).toBe("main");

    writeConfigAtFixedMtime([{ id: "helper" }]);
    invalidateAgentRoleCache();
    invalidateSandboxCache();

    expect(pluginGraph.resolveAgentSkillRole("helper")).toBe("worker");
  });

  it("lets a sandbox-cache drop from the plugin graph reach core's answer", () => {
    writeConfigAtFixedMtime([{ id: "jailbot", sandbox: { mode: "all" } }]);
    expect(isAgentJailed("jailbot")).toBe(true);

    writeConfigAtFixedMtime([{ id: "jailbot", sandbox: { mode: "off" } }]);
    pluginSandbox.invalidateSandboxCache();

    expect(isAgentJailed("jailbot")).toBe(false);
  });

  it("lets a role-cache drop from the plugin graph reach core's answer", () => {
    writeConfigAtFixedMtime([{ id: "helper", default: true }]);
    expect(resolveAgentSkillRole("helper")).toBe("main");

    writeConfigAtFixedMtime([{ id: "helper" }]);
    pluginRole.invalidateAgentRoleCache();
    pluginSandbox.invalidateSandboxCache();

    expect(resolveAgentSkillRole("helper")).toBe("worker");
  });

  it("lets an ownership write from core reach the guard the plugin graph applies", async () => {
    // Prime the plugin graph's copy: without this its cache would be null and a
    // cold read from disk would hide a split.
    expect(() => pluginGraph.assertOwnerOrThrow("main", "bot")).not.toThrow();

    await setAgentOwner("bot", "boss");

    expect(() => pluginGraph.assertOwnerOrThrow("boss", "bot")).not.toThrow();
    expect(() => pluginGraph.assertOwnerOrThrow("main", "bot")).toThrow(/not_owner/);
  });

  it("lets an ownership write from the plugin graph reach core's reader", async () => {
    // Prime core's copy against the empty state file, so the assertion below
    // cannot be satisfied by a cold cache re-reading from disk.
    loadAgentOwnershipCache();
    expect(getAgentOwner("bot")).toBeNull();

    await pluginGraph.setAgentOwner("bot", "boss");

    // Core never re-read the file. A second cache would still answer null.
    expect(getAgentOwner("bot")).toBe("boss");
  });
});
