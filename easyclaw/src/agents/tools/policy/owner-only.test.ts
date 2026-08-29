import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyOwnerOnlyToolPolicy } from "../../tool-policy.js";
import type { AnyAgentTool } from "../common.js";
import { recordPluginTool } from "../registry/catalog.js";
import { isOwnerOnlyToolName } from "./owner-only.js";

/**
 * Chunk 07 stage two, acceptance criterion 1 (coordinator, 2026-08-28): a
 * tool flagged `ownerOnly` ONLY at construction -- its name in neither the
 * static seed nor any registry -- can no longer be loaded by a non-owner and
 * dropped at dispatch. The dispatch site that reads the flag teaches the one
 * name source, so `tools_load` refuses with `owner_only` and the not-found
 * classifier answers `owner_only`, driven by the constructed tool's own
 * metadata. The negative half: an unflagged constructed tool teaches nothing
 * and loads.
 *
 * The plugin's loader and classifier are loaded dynamically (the plugin is a
 * separate package; a static import would pull its tree into this program).
 */

const pluginSrc = path.resolve(import.meta.dirname, "../../../../../plugin/src");
const loadPluginModule = (relative: string) =>
  import(pathToFileURL(path.join(pluginSrc, relative)).href);

type ToolResult = Record<string, any>;
let createToolsLoadTool: (
  sessionKey?: string,
  deliver?: unknown,
  agentId?: string,
  senderIsOwner?: boolean,
) => { execute: (id: string, params: Record<string, unknown>, ctx?: unknown) => Promise<ToolResult> };
let classifyNotFound: (params: { agentId: string; toolName: string }) => { notFoundCase: string };

const AGENT = "zz-owner-only-s6";
let directory = "";
const previous: Record<string, string | undefined> = {};

beforeAll(async () => {
  ({ createToolsLoadTool } = await loadPluginModule("tools/tools-load.ts"));
  ({ classifyNotFound } = await loadPluginModule("agent-tool-allowlist.ts"));
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "owner-only-s6-"));
  for (const key of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]) previous[key] = process.env[key];
  process.env.OPENCLAW_STATE_DIR = directory;
  process.env.OPENCLAW_CONFIG_PATH = path.join(directory, "openclaw.json");
  // A managed agent with no policy: the allowlist is null, so the owner-only
  // gate is the only thing between the load and the persisted deadlock.
  fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify({ agents: { list: [{ id: AGENT }] } }));
});

afterAll(() => {
  for (const key of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

function constructed(name: string, ownerOnly?: true): AnyAgentTool {
  return {
    name,
    description: `${name} fixture`,
    parameters: { type: "object", properties: {} },
    ...(ownerOnly ? { ownerOnly } : {}),
    execute: async () => ({ content: [], details: {} }),
  } as unknown as AnyAgentTool;
}

describe("a tool flagged owner-only only at construction", () => {
  it("is refused by tools_load and classified owner_only once dispatch has seen it, for a non-owner", async () => {
    const name = "zz_s6_constructed_only";
    recordPluginTool({ name, description: "registered without a flag" });
    expect(isOwnerOnlyToolName(name)).toBe(false);

    // The owner's run constructs it; the dispatch site reads the flag.
    const kept = applyOwnerOnlyToolPolicy([constructed(name, true)], true);
    expect(kept.map((tool) => tool.name)).toEqual([name]);
    expect(isOwnerOnlyToolName(name)).toBe(true);

    const nonOwner = createToolsLoadTool(`agent:${AGENT}:s6`, undefined, AGENT, false);
    const refused = await nonOwner.execute("c", { tools: [name] }, {});
    expect(refused).toMatchObject({ status: "error", error: "owner_only" });
    expect(refused.message).toContain(`Owner-only, cannot load in this session: ${name}.`);
    expect(classifyNotFound({ agentId: AGENT, toolName: name })).toEqual({ notFoundCase: "owner_only" });

    // The gate, not the name, decides: the owner may still load it.
    const owner = createToolsLoadTool(`agent:${AGENT}:s6-owner`, undefined, AGENT, true);
    expect((await owner.execute("c", { tools: [name] }, {})).status).toBe("ok");
    // And a non-owner's dispatch strips it, as before.
    expect(applyOwnerOnlyToolPolicy([constructed(name, true)], false)).toEqual([]);
  });

  it("teaches nothing for an unflagged constructed tool, which a non-owner may load", async () => {
    const name = "zz_s6_plain";
    recordPluginTool({ name, description: "plain fixture" });
    applyOwnerOnlyToolPolicy([constructed(name)], false);
    applyOwnerOnlyToolPolicy([constructed(name)], true);
    expect(isOwnerOnlyToolName(name)).toBe(false);

    const nonOwner = createToolsLoadTool(`agent:${AGENT}:s6-plain`, undefined, AGENT, false);
    const result = await nonOwner.execute("c", { tools: [name] }, {});
    expect(result.status).toBe("ok");
    expect(result.error).toBeUndefined();
    expect(classifyNotFound({ agentId: AGENT, toolName: name })).toEqual({ notFoundCase: "not_loaded" });
  });
});
