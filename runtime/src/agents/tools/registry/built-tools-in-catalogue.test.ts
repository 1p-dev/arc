import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import "../../test-helpers/fast-core-tools.js";
import { createPlayerOneTools } from "../../player-one-tools.js";
import { SESSIONS_HISTORY_TOOL_NAME } from "../sessions-history-tool.js";
import { getTool, listTools } from "./catalog.js";
import { resolveOcToolAlias } from "./tool-name-alias.js";

/**
 * One agent-facing name per tool (#869).
 *
 * A tool reaches an agent under the name `createPlayerOneTools` registers (most
 * built-ins get the `oc_` prefix there), while `tools_search` and `tools_load`
 * answer from the catalogue, and skills tell the agent what to call. On mai
 * the guidance named `sessions_history`, the catalogue `oc_sessions_history`,
 * and an ordinary turn spent an extra round finding out. These pin the three
 * against each other so the next drift fails here rather than on a tenant.
 */

const ASSETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../assets");

function builtNames(): string[] {
  return createPlayerOneTools({
    agentSessionKey: "agent:main:main",
    config: { agents: { list: [{ id: "main", default: true }] } },
  }).map((tool) => tool.name);
}

/**
 * Built for main and deliberately not in the catalogue, so `tools_search` and
 * `tools_load` never offer them. Each stays callable where it is meant to be
 * and nowhere else; cataloguing one would widen who can find and load it. A
 * name missing from the catalogue that is not listed here is a drift.
 */
const BUILT_NOT_CATALOGUED: Record<string, string> = {
  // Sandbox jail-floor voice reply, attached only by the sandbox floor
  // (SANDBOX_BUILTINS); ordinary agents speak through phone_line, and a
  // sandboxed agent has no tools_load to find it with.
  call_say: "sandbox jail floor only",
  // Deprecated wrapper for teammate(action=start|send) (9cf84f83d), kept
  // callable for old transcripts, notes and stored policy, not advertised.
  oc_agent_chat: "deprecated alias of teammate",
  // Same: the other pre-teammate send, kept callable, not advertised.
  oc_sessions_send: "deprecated alias of teammate",
  // Legacy turn-based wait: implemented for old transcripts and explicit stored
  // policy only, no longer advertised or granted (agent-tool-groups.ts).
  oc_sessions_yield: "legacy wait, not granted by default",
};

function markdownFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return markdownFiles(full);
    }
    return entry.name.endsWith(".md") ? [full] : [];
  });
}

describe("tool names agree across the build, the catalogue and the guidance (#869)", () => {
  it("catalogues every tool the runtime builds, under the name it registers", () => {
    const missing = builtNames()
      .filter((name) => !getTool(name))
      .toSorted();
    expect(missing).toEqual(Object.keys(BUILT_NOT_CATALOGUED).toSorted());
  });

  it("resolves every oc_ tool from its bare name, and leaves a registered name as itself", () => {
    const catalogued = (name: string) => getTool(name) !== undefined;
    const prefixed = listTools()
      .map((entry) => entry.name)
      .filter((name) => name.startsWith("oc_"));
    expect(prefixed).toContain("oc_sessions_history");
    for (const name of prefixed) {
      const bare = name.slice(3);
      if (getTool(bare)) {
        continue;
      }
      expect(resolveOcToolAlias(bare, catalogued), bare).toBe(name);
      expect(resolveOcToolAlias(name, catalogued), name).toBe(name);
    }
    expect(resolveOcToolAlias("no_such_tool_869", catalogued)).toBeUndefined();
  });

  it("hands back invocations that name the registered history tool", () => {
    expect(builtNames()).toContain(SESSIONS_HISTORY_TOOL_NAME);
    expect(getTool(SESSIONS_HISTORY_TOOL_NAME)?.name).toBe(SESSIONS_HISTORY_TOOL_NAME);
  });

  it("names no oc_ tool by its bare name in the skills", () => {
    const built = builtNames();
    const bare = built.filter((name) => name.startsWith("oc_")).map((name) => name.slice(3));
    // Names with an underscore are tool names wherever they appear in code
    // spans; single words (`message`, `cron`, `image`) are also field names and
    // schedule kinds, so only "the `x` tool" counts for them.
    const compound = bare.filter((name) => name.includes("_"));
    const single = bare.filter((name) => !name.includes("_"));
    const compoundPattern = new RegExp("`(" + compound.join("|") + ")[`( ]", "g");
    const singlePattern = new RegExp("`(" + single.join("|") + ")` tool", "g");
    const offending: string[] = [];
    for (const file of markdownFiles(ASSETS)) {
      // Player One's MCP server documents its own tools, `agents_list` among them:
      // a different surface with its own names.
      if (file.includes(`${path.sep}mcp-harness${path.sep}`)) {
        continue;
      }
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        for (const match of [...line.matchAll(compoundPattern), ...line.matchAll(singlePattern)]) {
          offending.push(`${path.relative(ASSETS, file)}:${index + 1}: ${match[0]}`);
        }
      });
    }
    expect(offending).toEqual([]);
  });
});
