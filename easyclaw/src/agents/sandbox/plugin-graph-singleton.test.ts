import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildPluginLoaderAliasMap,
  buildPluginLoaderJitiOptions,
} from "../../plugins/sdk-alias.js";
import { invalidateAgentRoleCache } from "../skills/agent-skill-role.js";
import { getAgentOwner, loadAgentOwnershipCache, setAgentOwner } from "./ownership.js";
import { invalidateSandboxCache, isAgentSandboxed } from "./sandboxed-agents.js";

/**
 * Three caches in this chunk, one copy of each per process.
 *
 * The plugin loader aliases `openclaw/plugin-sdk/*` onto `src/**` and compiles
 * it with a jiti instance of its own, so every module behind a seam is
 * evaluated a second time in a registry the core graph cannot see. A cache does
 * not fail loudly when that happens -- it answers, from whatever it last read.
 * The failure is a stale security answer: an agent reported as not jailed after
 * its sandbox block was added, or an `assertOwnerOrThrow` that still allows an
 * edit the owner map no longer permits.
 *
 * Each case below primes the cache in the PLUGIN graph, changes the world from
 * CORE, and requires the plugin graph to see the change. With two copies each
 * would keep serving what it primed, so a regression to a module-scoped `let`
 * turns these red rather than silent.
 *
 * The config-file cases pin the mtime deliberately: an mtime move would let a
 * second copy notice the change on its own and the case would prove nothing.
 */

type PluginSdkAgents = typeof import("../../plugin-sdk/easy-agents.js");

let pluginGraph: PluginSdkAgents;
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
  expect(aliasMap["openclaw/plugin-sdk/easy-agents"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/easy-agents\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import("openclaw/plugin-sdk/easy-agents")) as PluginSdkAgents;
});

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agents-plugin-graph-"));
  configPath = path.join(directory, "openclaw.json");
  previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  previousAgentFiles = process.env.OPENCLAW_AGENT_FILES;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.OPENCLAW_STATE_DIR = directory;
  invalidateSandboxCache();
  invalidateAgentRoleCache();
});

afterEach(() => {
  for (const [name, value] of [
    ["OPENCLAW_CONFIG_PATH", previousConfigPath],
    ["OPENCLAW_STATE_DIR", previousStateDir],
    ["OPENCLAW_AGENT_FILES", previousAgentFiles],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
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
    expect(pluginGraph.isAgentSandboxed).not.toBe(isAgentSandboxed);
    expect(pluginGraph.setAgentOwner).not.toBe(setAgentOwner);
  });

  it("lets a sandbox-cache drop from core reach the answer the plugin graph gives", () => {
    writeConfigAtFixedMtime([{ id: "jailbot", sandbox: { mode: "all" } }]);
    expect(pluginGraph.isAgentSandboxed("jailbot")).toBe(true);

    // The agent is un-jailed and the config mtime is held still, so nothing but
    // the explicit drop can tell the plugin graph.
    writeConfigAtFixedMtime([{ id: "jailbot", sandbox: { mode: "off" } }]);
    invalidateSandboxCache();

    expect(pluginGraph.isAgentSandboxed("jailbot")).toBe(false);
  });

  it("lets a role-cache drop from core reach the answer the plugin graph gives", () => {
    writeConfigAtFixedMtime([{ id: "helper", default: true }]);
    expect(pluginGraph.resolveAgentSkillRole("helper")).toBe("main");

    writeConfigAtFixedMtime([{ id: "helper" }]);
    invalidateAgentRoleCache();
    invalidateSandboxCache();

    expect(pluginGraph.resolveAgentSkillRole("helper")).toBe("worker");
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
