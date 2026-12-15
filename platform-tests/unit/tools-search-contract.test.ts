import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";


import { SessionStore, resolveStorePath } from "player-one/plugin-sdk/config-runtime";
import { listToolsets } from "../../runtime/src/agents/tools/registry/toolsets.js";
import { recordPluginTool } from "../../runtime/src/agents/tools/registry/catalog.js";
import { __clearAllowlistCache } from "../../runtime/src/agents/tools/policy/allowlist.js";
import {
  getDefaultConfig,
  getEffectiveToolsConfig,
  inferPromptConfigRoleHint,
} from "../../runtime/src/agents/prompt-config/config.js";
import { createToolsSearchTool } from "../../runtime/src/agents/tools/tools-search.js";

/**
 * Chunk 07 stage two characterisation: tools_search's discovery contract
 * (chunk 05 TESTS row B handed it here). The tool stays in the plugin this
 * stage because it binds prompt-config; the pin is what makes its later move
 * a pure move. Real config file, real catalogue, real session store.
 */

const AGENT = "zz-tsc-searcher";
const SESSION = `agent:${AGENT}:search`;

let directory: string;
let previousStateDir: string | undefined;
let previousConfigPath: string | undefined;

function writePolicy(tools: Record<string, unknown> | undefined): void {
  fs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH!,
    JSON.stringify({ agents: { list: [{ id: AGENT, ...(tools ? { tools } : {}) }] } }),
  );
  __clearAllowlistCache();
}

function attachedByRole(): string[] {
  return getEffectiveToolsConfig(getDefaultConfig(inferPromptConfigRoleHint({ agentId: AGENT })), AGENT, false)
    .forceLoaded;
}

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "tools-search-contract-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
  recordPluginTool({
    name: "zz_tsc_loadable",
    description: "zzsearch loadable fixture",
    parameters: { type: "object", properties: { q: { type: "string" } } },
  });
  recordPluginTool({ name: "zz_tsc_denied", description: "zzsearch zzdenied fixture" });
  recordPluginTool({ name: "zz_tsc_session", description: "zzsearch session-loaded fixture" });
  for (const name of attachedByRole()) {
    recordPluginTool({ name, description: `${name} role kernel fixture` });
  }
  writePolicy({
    profile: "minimal",
    alsoAllow: [...attachedByRole(), "zz_tsc_loadable", "zz_tsc_session"],
  });
  await SessionStore.mutate(resolveStorePath(undefined, { agentId: AGENT }), SESSION, () => ({
    sessionId: "tsc",
    updatedAt: Date.now(),
    loadedTools: ["zz_tsc_session"],
  }));
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
  else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  __clearAllowlistCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

function tool() {
  return createToolsSearchTool(undefined, AGENT, SESSION);
}

describe("tools_search name= never hides the tool", () => {
  it("answers 'already attached' for a role-kernel tool and for a session-loaded one", async () => {
    const kernel = attachedByRole()[0]!;
    const byRole: Record<string, any> = await tool().execute("c", { name: kernel }, {});
    expect(byRole).toMatchObject({ status: "ok", found: true, tool: { name: kernel, loaded: true } });
    expect(byRole.message).toContain("already attached");

    const bySession: Record<string, any> = await tool().execute("c", { name: "zz_tsc_session" }, {});
    expect(bySession).toMatchObject({ status: "ok", found: true, tool: { loaded: true } });
    expect(bySession.message).toContain("Do NOT tools_load it again");
  });

  it("answers 'not in your role's tool policy' with the remedy for a denied tool", async () => {
    const result: Record<string, any> = await tool().execute("c", { name: "zz_tsc_denied" }, {});
    expect(result).toMatchObject({ status: "ok", found: true, available: false, tool: { loaded: false } });
    expect(result.message).toContain("not in your role's tool policy");
    expect(result.message).toContain("Agents > Advanced > Tools");
  });

  it("returns the full schema for a loadable tool", async () => {
    const result: Record<string, any> = await tool().execute("c", { name: "zz_tsc_loadable" }, {});
    expect(result).toEqual({
      status: "ok",
      found: true,
      tool: {
        name: "zz_tsc_loadable",
        description: "zzsearch loadable fixture",
        source: "plugin",
        loaded: false,
        parameters: { type: "object", properties: { q: { type: "string" } } },
      },
    });
  });

  it("resolves an oc_ tool named without its prefix to the registered tool, and says so (#869)", async () => {
    // On mai `tools_search({ name: "sessions_history" })` answered found:false
    // and the agent spent a second round loading `oc_sessions_history`.
    const result: Record<string, any> = await tool().execute("c", { name: "sessions_history" }, {});
    expect(result).toMatchObject({ status: "ok", found: true, tool: { name: "oc_sessions_history" } });
    expect(result.message).toContain("`sessions_history` is registered as `oc_sessions_history`");
    // A name that is neither registered nor the bare form of one stays unknown.
    const unknown: Record<string, any> = await tool().execute("c", { name: "sessions_histories" }, {});
    expect(unknown).toMatchObject({ status: "ok", found: false, name: "sessions_histories" });
  });

  it("offers up to five loadable suggestions for an unknown name", async () => {
    const result: Record<string, any> = await tool().execute("c", { name: "zzsearch" }, {});
    expect(result).toMatchObject({ status: "ok", found: false, name: "zzsearch" });
    const names = (result.suggestions as Array<{ name: string }>).map((s) => s.name);
    expect(names).toContain("zz_tsc_loadable");
    expect(names).not.toContain("zz_tsc_denied");
    expect(names).not.toContain("zz_tsc_session");
    expect(names.length).toBeLessThanOrEqual(5);
  });
});

describe("tools_search query and list paths", () => {
  it("hides attached and out-of-policy tools from a query", async () => {
    const result: Record<string, any> = await tool().execute("c", { query: "zzsearch" }, {});
    const names = (result.results as Array<{ name: string }>).map((r) => r.name);
    expect(names).toEqual(["zz_tsc_loadable"]);
    expect(result.message).toContain('Found 1 loadable tool(s) matching "zzsearch"');
  });

  it("lists loadable tools for an empty query, honouring the limit and its clamp", async () => {
    const all: Record<string, any> = await tool().execute("c", {}, {});
    expect(all.message).toContain("loadable tools (already-attached and out-of-policy tools hidden)");
    const listed = (all.results as Array<{ name: string }>).map((r) => r.name);
    expect(listed.length).toBeLessThanOrEqual(10);
    expect(all.total).toBeGreaterThanOrEqual(1);

    const one: Record<string, any> = await tool().execute("c", { limit: 0 }, {});
    expect((one.results as unknown[]).length).toBe(1);
    const thirty: Record<string, any> = await tool().execute("c", { limit: 99 }, {});
    expect((thirty.results as unknown[]).length).toBeLessThanOrEqual(30);
  });

  it("includes parameters only when schema=true", async () => {
    const plain: Record<string, any> = await tool().execute("c", { query: "zzsearch" }, {});
    expect((plain.results as Array<Record<string, unknown>>)[0]).not.toHaveProperty("parameters");
    const withSchema: Record<string, any> = await tool().execute("c", { query: "zzsearch", schema: true }, {});
    expect((withSchema.results as Array<Record<string, unknown>>)[0]).toHaveProperty("parameters");
  });

  it("says so when nothing loadable matches", async () => {
    // "zzdenied" hits the denied fixture alone; the name itself would split
    // into "tsc", which every fixture here shares.
    const result: Record<string, any> = await tool().execute("c", { query: "zzdenied" }, {});
    expect(result).toMatchObject({ status: "ok", results: [] });
    expect(result.message).toContain("No loadable tools matched");
  });

  it("offers at most ten toolsets, each with a loadable count, and drops dead ones", async () => {
    const set = listToolsets().find((candidate) => candidate.tools.length >= 2)!;
    writePolicy({ profile: "minimal", alsoAllow: [...attachedByRole(), set.tools[0]!] });
    const result: Record<string, any> = await tool().execute("c", { query: set.id }, {});
    const offered = result.toolsets as Array<{ id: string; loadable: number; tools: number; load: string }>;
    expect(offered.length).toBeLessThanOrEqual(10);
    const mine = offered.find((entry) => entry.id === set.id)!;
    expect(mine).toMatchObject({ loadable: 1, tools: set.tools.length, load: `tools_load({ toolsets: ["${set.id}"] })` });
    for (const entry of offered) expect(entry.loadable).toBeGreaterThan(0);
    expect(result.message).toContain("Related toolset(s)");

    writePolicy({ profile: "minimal", alsoAllow: [...attachedByRole()] });
    const none: Record<string, any> = await tool().execute("c", { query: set.id }, {});
    expect((none.toolsets as unknown[] | undefined)?.find((e) => (e as { id: string }).id === set.id)).toBeUndefined();
  });

  it("fails open for an unmanaged agent: no policy means nothing is hidden for policy", async () => {
    writePolicy(undefined);
    const result: Record<string, any> = await tool().execute("c", { query: "zzsearch" }, {});
    const names = (result.results as Array<{ name: string }>).map((r) => r.name);
    expect(names).toContain("zz_tsc_denied");
    expect(names).toContain("zz_tsc_loadable");
    expect(names).not.toContain("zz_tsc_session");
  });

  it("treats a call with no agent context as unattached and unmanaged", async () => {
    const anonymous = createToolsSearchTool(undefined, undefined, undefined);
    const result: Record<string, any> = await anonymous.execute("c", { query: "zzsearch" }, {});
    const names = (result.results as Array<{ name: string }>).map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(["zz_tsc_loadable", "zz_tsc_denied", "zz_tsc_session"]));
  });

  it("handles Object.prototype property words in queries without throwing (T-1213)", async () => {
    for (const query of ["constructor", "constructors", "toString", "__proto__", "hasOwnProperty"]) {
      const result: Record<string, any> = await tool().execute("c", { query }, {});
      expect(result.status).toBe("ok");
    }
    const combined: Record<string, any> = await tool().execute(
      "c",
      { query: "zzsearch constructor constructors toString __proto__ hasOwnProperty" },
      {},
    );
    expect(combined.status).toBe("ok");
    const names = (combined.results as Array<{ name: string }>).map((r) => r.name);
    expect(names).toContain("zz_tsc_loadable");
  });
});
