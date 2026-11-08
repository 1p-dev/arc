import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Chunk 05 characterisation: the advertised tool list, byte for byte, for a
 * fixed configuration across every agent kind.
 *
 * The catalogue is an INPUT to the visibility resolver: its listing supplies
 * the discoverable tier, the descriptions of every advertised tool and the
 * expansion of the `"*"` sentinel, in registry order. 07's allow-order
 * snapshot pins the force-loaded ORDER; this pins all three tiers (force-
 * loaded, hinted, discoverable) against a fixed registry, so a catalogue
 * change that alters what any agent kind is told about shows up as a diff.
 *
 * The fixture registers, as plugin tools, every name any group template or
 * role default mentions that the built-in mirror does not already carry --
 * the shape the live registry has after boot, minus the tools nothing
 * advertises. Everything else (policy, groups, hard exclusions) is the real
 * code path, and the session store is stubbed to hold no loaded tools.
 */

// The gather (agents/tools/policy/turn-visibility.ts, chunk 22) reads the
// speak-back mode from the runtime module directly; the seam double it used
// to carry would be inert against it.
vi.mock("../../runtime/src/voice/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/voice/conversation-modes.js")>()),
  shouldUseSpeakBackMode: () => false,
  SPEAK_BACK_TOOL: "audio_say",
}));

vi.mock("player-one/plugin-sdk/config-runtime", async (importOriginal) => {
  const actual = (await importOriginal()) as { SessionStore: Record<string, unknown> };
  return {
    ...actual,
    SessionStore: { ...actual.SessionStore, get: () => undefined },
  };
});

import { __clearAllowlistCache } from "../../runtime/src/agents/tools/policy/allowlist.js";
import { listGroups, resolveTools, type ToolGroup } from "player-one/plugin-sdk/tool-policy";
import { getDefaultConfig, type AgentRoleHint } from "../../runtime/src/agents/prompt-config/config.js";
import { getTool, listTools, recordPluginTool } from "../../runtime/src/agents/tools/registry/catalog.js";
import { resolveToolVisibility } from "../../runtime/src/agents/tools/policy/turn-visibility.js";

function roleFor(group: ToolGroup, isSandbox: boolean): AgentRoleHint {
  if (isSandbox) return "sandbox";
  if (group === "main" || group === "coordinator" || group === "engram" || group === "passthrough") {
    return group;
  }
  return "worker";
}

const ROLES: AgentRoleHint[] = ["main", "coordinator", "worker", "engram", "passthrough", "sandbox"];

/** Every name a template or a role default can advertise, registered once. */
function registerFixtureTools(): string[] {
  const names = new Set<string>();
  for (const group of listGroups()) {
    const resolved = resolveTools(group.id);
    for (const name of [...(resolved.allow ?? []), ...(resolved.alsoAllow ?? [])]) names.add(name);
  }
  for (const role of ROLES) {
    const config = getDefaultConfig(role);
    for (const name of [...(config.tools?.forceLoaded ?? []), ...(config.tools?.hinted ?? [])]) {
      names.add(name);
    }
  }
  const added: string[] = [];
  for (const name of [...names].sort()) {
    if (name === "*" || getTool(name)) continue;
    recordPluginTool({ name, description: `fixture ${name}` });
    added.push(name);
  }
  return added;
}

describe("advertised tool list is byte-identical per agent kind for a fixed catalogue", () => {
  let directory: string;
  let configPath: string;
  let previousConfigPath: string | undefined;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "tool-registry-advertised-"));
    configPath = path.join(directory, "1p.json");
    previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    __clearAllowlistCache();
  });

  afterEach(() => {
    __clearAllowlistCache();
    if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
    else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("registers the fixture and lists it in registry order", () => {
    const added = registerFixtureTools();
    expect(added.length).toBeGreaterThan(50);
    const names = listTools().map((tool) => tool.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(names).toMatchSnapshot();
  });

  it("emits the pinned three tiers for every group, and for the jailed support agent", () => {
    // RE-PINNED 2026-11-07 (Frank): every active, non-jailed group is
    // force-loaded `context_search tools_load skills_load` only (config.ts
    // LEAN_TOOL_KERNEL), with nothing universal added. The tools that left the
    // force-loaded tier (teammate, tools_search, oc_vault, save_memory, todo,
    // read/edit/exec, timer, ui_show, ui_update and the coordinator's run-control
    // tools) did not leave the group: the allow-lists are unchanged, so each
    // now sits in that group's discoverable tier. Hinted tiers and the jailed
    // support row are unchanged.
    registerFixtureTools();
    const rows: string[] = [];
    const kinds: Array<{ group: ToolGroup; isSandbox: boolean }> = [
      ...listGroups().map((group) => ({ group: group.id, isSandbox: false })),
      { group: "support", isSandbox: true },
    ];
    for (const { group, isSandbox } of kinds) {
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          agents: {
            list: [
              {
                id: group,
                tools: resolveTools(group),
                ...(isSandbox ? { sandbox: { mode: "all" } } : {}),
              },
            ],
          },
        }),
      );
      __clearAllowlistCache();
      const visibility = resolveToolVisibility(
        getDefaultConfig(roleFor(group, isSandbox)),
        group,
        `agent:${group}:advertised:${isSandbox}`,
        isSandbox,
      );
      const tier = (list: Array<{ name: string; description: string }>) =>
        list.map((tool) => `${tool.name}=${tool.description}`).join(" ");
      rows.push(`${group} sandbox=${isSandbox}`);
      rows.push(`  forceLoaded :: ${tier(visibility.forceLoaded)}`);
      rows.push(`  hinted      :: ${tier(visibility.hinted)}`);
      rows.push(`  discoverable :: ${tier(visibility.discoverable)}`);
    }
    expect(rows.join("\n")).toMatchSnapshot();
  });
});
