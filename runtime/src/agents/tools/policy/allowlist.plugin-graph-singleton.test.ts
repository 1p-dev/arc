import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../../plugins/sdk-alias.js";
import { __clearAllowlistCache, readAgentToolAllowlistSync } from "./allowlist.js";

/**
 * The sync reader's mtime cache is ONE per process across the plugin loader's
 * second graph.
 *
 * The cache exists because the not-found classifier runs on a synchronous hook
 * in a hot failing loop. Two copies would not be a correctness bug on their own
 * -- but `__clearAllowlistCache` in one graph would leave the other serving a
 * config the operator has already changed, which is the shape of every stale
 * policy incident this reader is the authority for. The case below forces the
 * question: the file changes with its mtime held back, so ONLY a shared cache
 * can produce the stale answer, and only a shared clear can produce the fresh
 * one.
 */

type AllowlistModule = typeof import("./allowlist.js");

const AGENT = "zz-allowlist-graph";
let pluginGraph: AllowlistModule;
let directory = "";
let configPath = "";
const previous: Record<string, string | undefined> = {};

function writeConfig(alsoAllow: string[], mtime?: Date): void {
  fs.writeFileSync(configPath, JSON.stringify({ agents: { list: [{ id: AGENT, tools: { alsoAllow } }] } }));
  if (mtime) {
    fs.utimesSync(configPath, mtime, mtime);
  }
}

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "allowlist-graph-"));
  configPath = path.join(directory, "1p.json");
  for (const key of ["PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES"]) {
    previous[key] = process.env[key];
  }
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  // No agent files: the roster is the one in the config above.
  process.env.PLAYER_ONE_AGENT_FILES = "off";

  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "allowlist.ts"),
  )) as AllowlistModule;
  // The seam died with chunk 23's tool cutover; the proof compiles the module
  // by path -- the same second evaluation any transitive plugin-graph import
  // gets.
});

afterAll(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("the allowlist reader's config cache is one across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.readAgentToolAllowlistSync).not.toBe(readAgentToolAllowlistSync);
    expect(pluginGraph.__clearAllowlistCache).not.toBe(__clearAllowlistCache);
  });

  it("serves the plugin graph the parse core cached, and clears for both at once", () => {
    const pinned = new Date(Date.now() - 60_000);
    writeConfig(["web_search"], pinned);
    __clearAllowlistCache();

    expect([...(readAgentToolAllowlistSync(AGENT) ?? [])]).toContain("web_search");

    // Same mtime, different content: a reader with its own empty cache would
    // read the file and see the new tool.
    writeConfig(["web_fetch"], pinned);
    const throughSeam = [...(pluginGraph.readAgentToolAllowlistSync(AGENT) ?? [])];
    expect(throughSeam).toContain("web_search");
    expect(throughSeam).not.toContain("web_fetch");

    // The clear is shared too: core drops the entry, the plugin graph re-reads.
    __clearAllowlistCache();
    expect([...(pluginGraph.readAgentToolAllowlistSync(AGENT) ?? [])]).toContain("web_fetch");
  });

  it("clears in the other direction as well", () => {
    const pinned = new Date(Date.now() - 30_000);
    writeConfig(["todo"], pinned);
    pluginGraph.__clearAllowlistCache();
    expect([...(pluginGraph.readAgentToolAllowlistSync(AGENT) ?? [])]).toContain("todo");

    writeConfig(["timer"], pinned);
    expect([...(readAgentToolAllowlistSync(AGENT) ?? [])]).toContain("todo");

    pluginGraph.__clearAllowlistCache();
    expect([...(readAgentToolAllowlistSync(AGENT) ?? [])]).toContain("timer");
  });
});
