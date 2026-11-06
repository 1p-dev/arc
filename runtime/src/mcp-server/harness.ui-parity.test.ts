// The MCP page (ui/src/pages/Mcp.tsx) says what a harness can do and hands
// over the Player One skill, and the UI build cannot import the runtime, so it keeps
// copies: the tool list with each tool's scope (ui/src/lib/mcpTools.ts), the
// setup tool's name its prompt names, where each harness keeps a skill
// (ui/src/lib/harnessConnect.ts), and the skill itself
// (ui/src/lib/player-one-harness-skill.md). This file fails when a copy drifts from
// its owner here. The UI modules are loaded by a computed path so the
// runtime's type-check never follows them out of the package (TS6059).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  HARNESS_SKILL_FALLBACK,
  HARNESS_SKILL_LOCATIONS,
  harnessSkillPath,
  readHarnessSkill,
} from "./harness-skill.js";
import { MCP_ANY_SCOPE } from "./tool-definition.js";
import { MCP_TOOLS } from "./tools/index.js";
import { MCP_SETUP_TOOL_NAME } from "./tools/setup.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiLib = path.resolve(here, "..", "..", "..", "ui", "src", "lib");

type UiTools = {
  MCP_ANY_SCOPE: string;
  MCP_SETUP_TOOL: string;
  MCP_TOOL_SUMMARIES: ReadonlyArray<{ name: string; scope: string; what: string }>;
};
type UiConnect = {
  HARNESS_SKILL_LOCATIONS: ReadonlyArray<{ harness: string; user: string; project: string }>;
  HARNESS_SKILL_FALLBACK: string;
  harnessSetupPrompt: (origin: string, keyLabel?: string) => string;
};

/**
 * Tools the page already lists whose lanes have not landed on main yet, with
 * the final names and scopes of private-repo/1p/plans/easy-mcp/PLAN.md ("Scopes"). Each
 * is pinned by the runtime's own list from the moment it arrives, so its
 * entry here is then inert and can go; it does not fail the lane that lands
 * it. A name not in the runtime and not here fails the test.
 */
const NOT_YET_IN_THE_RUNTIME: Readonly<Record<string, string>> = {
  // Lane 4, Easy to the harness.
  inbox: "mcp.read",
};

let tools: UiTools;
let connect: UiConnect;

beforeAll(async () => {
  tools = (await import(/* @vite-ignore */ path.join(uiLib, "mcpTools.ts"))) as UiTools;
  connect = (await import(/* @vite-ignore */ path.join(uiLib, "harnessConnect.ts"))) as UiConnect;
});

describe("the MCP page's tool list and the runtime's agree", () => {
  it("loads the UI copy (control: the parity check has something to compare)", () => {
    expect(tools.MCP_TOOL_SUMMARIES.length).toBeGreaterThan(0);
  });

  it("lists every runtime tool, under the scope that opens it", () => {
    const page = new Map(tools.MCP_TOOL_SUMMARIES.map((tool) => [tool.name, tool.scope]));
    for (const tool of MCP_TOOLS) {
      expect(page.get(tool.name), `${tool.name} is missing from the MCP page, or under another scope`).toBe(tool.scope);
    }
  });

  it("lists nothing the runtime lacks, beyond the tools of lanes still to land", () => {
    const runtime = new Map(MCP_TOOLS.map((tool) => [tool.name, tool.scope as string]));
    for (const tool of tools.MCP_TOOL_SUMMARIES) {
      if (runtime.has(tool.name)) {
        continue;
      }
      expect(
        NOT_YET_IN_THE_RUNTIME[tool.name],
        `the MCP page lists ${tool.name}, which the runtime does not have`,
      ).toBe(tool.scope);
    }
    expect(new Set(tools.MCP_TOOL_SUMMARIES.map((tool) => tool.name)).size).toBe(tools.MCP_TOOL_SUMMARIES.length);
  });

  it("names the setup tool as the runtime does, open to every key", () => {
    expect(tools.MCP_SETUP_TOOL).toBe(MCP_SETUP_TOOL_NAME);
    expect(tools.MCP_ANY_SCOPE).toBe(MCP_ANY_SCOPE);
    expect(MCP_TOOLS.find((tool) => tool.name === tools.MCP_SETUP_TOOL)?.scope).toBe(MCP_ANY_SCOPE);
    expect(connect.harnessSetupPrompt("https://player-one.example.test")).toContain(`the ${MCP_SETUP_TOOL_NAME} tool`);
  });
});

describe("the MCP page's Player One skill and the shipped one agree", () => {
  it("is the same file, byte for byte, so it carries the same version", () => {
    const ui = fs.readFileSync(path.join(uiLib, "player-one-harness-skill.md"));
    const runtime = fs.readFileSync(harnessSkillPath());
    expect(
      ui.equals(runtime),
      "ui/src/lib/player-one-harness-skill.md differs from runtime/assets/docs/mcp-harness/SKILL.md: copy the runtime file over it",
    ).toBe(true);
    expect(ui.toString("utf8")).toContain(`version: "${readHarnessSkill().version}"`);
  });

  it("says the same about where each harness keeps it", () => {
    expect(connect.HARNESS_SKILL_LOCATIONS).toEqual(HARNESS_SKILL_LOCATIONS);
    expect(connect.HARNESS_SKILL_FALLBACK).toBe(HARNESS_SKILL_FALLBACK);
  });
});
