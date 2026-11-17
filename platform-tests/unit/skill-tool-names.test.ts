/**
 * The shipped skills call tools by the names the runtime registers.
 *
 * A skill is an instruction an agent follows literally. A call to a tool that does not exist fails in front of
 * the operator, as "Tool not found", and the agent then improvises round the documented path. The wording sweep of
 * 2026-09-03 (7e883e661c) rewrote `gateway({ ... })` as `runtime({ ... })` in seven skills, because the word
 * gateway had become Runtime in customer-facing text. No tool is called `runtime`: the tool is `gateway`, and the
 * rename rule changes wording, not identifiers. It stood for ten weeks, until the fix for issue #98 found it in
 * email-connect (2b3dde86d3) and the other six were corrected after it.
 *
 * WHY A DENY LIST AND NOT A CHECK AGAINST THE REGISTRY. Checking every `name({` against the full list of registered
 * tools would catch more, but there is no list of every registered tool that a test can read without booting the
 * runtime, and the candidates are not clean enough to stand in for one:
 *  - docs/technical/reference/tools.md is generated and lags the tools that landed since it was written.
 *  - The role policies and the catalogue mirror are what an agent may be offered, which is a different thing: the
 *    policies still carry legacy aliases that are not callable (`browser`, `oc_gateway`), and a tool can be
 *    registered and granted to no role (`flow_patch`).
 *  - The registration inventory in agent-tool-reachability-inventory.test.ts is an AST walk of two files that
 *    does not export its result, and dynamic and operator tools do not appear in any source at all.
 *  - Skills are full of `name(` shapes that are not tool calls: Flowdown script functions (`attempt`, `await`,
 *    `register`), Blender and dbt functions (`export_gltf`, `is_incremental`), CSS, SQL, Solidity and Python in the
 *    agent packs, and example `sandbox_*` custom tools. An audit of the tree on 2026-11-17 found about sixty such
 *    names, so a registry check needs an allow list that grows with every new skill, which is the false positive
 *    this test is built to avoid.
 * So each rule here is an exact spelling that is known to be wrong, with the right name beside it. The spellings
 * come from the sources that own them wherever one does (the retired names, the `oc_` prefix, the gateway tool's
 * own action list), and only the sweep's `runtime` and the policy alias `oc_gateway` are written out. A rule fires
 * on the notation the skills use for a tool call, `name({`, inside inline code or a fence with no language tag, so
 * prose and other languages never match.
 *
 * The existing `built-tools-in-catalogue.test.ts` (runtime) covers the same ground for the compound bare names
 * (`sessions_history`) wherever they appear in backticks, and for the single words only in the phrase "the `x`
 * tool". This one adds the call notation, which is how a regression of the `runtime(` kind is written, and the
 * single words and fences that one leaves out.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createGatewayTool } from "../../runtime/src/agents/tools/gateway-tool.js";
import { RENAMED_TOOL_ALIASES } from "../../runtime/src/agents/tools/policy/stale-tool-name.js";
import { getTool, listTools } from "../../runtime/src/agents/tools/registry/catalog.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const runtimeRoot = path.join(repoRoot, "runtime");

/** Every place a skill ships from: the bundled trees, the agent packs, and the skills a bundled extension carries. */
function skillRoots(): string[] {
  const assets = ["skills", "skill-data", "skills-agent", "templates"].map((dir) =>
    path.join(runtimeRoot, "assets", dir),
  );
  const extensions = path.join(runtimeRoot, "extensions");
  const own = existsSync(extensions)
    ? readdirSync(extensions, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(extensions, entry.name, "skills"))
    : [];
  return [...assets, ...own].filter((dir) => existsSync(dir));
}

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : markdownFiles(full);
    return entry.name.endsWith(".md") ? [full] : [];
  });
}

const FILES = skillRoots().flatMap(markdownFiles);

/**
 * A line that shows a WRONG call on purpose carries the repo's counter-example marker, as in
 * skill-config-write-examples.test.ts. Dropping it keeps the line number of every other line.
 */
function withoutCounterExamples(body: string): string {
  return body
    .split("\n")
    .map((line) => (line.includes("❌") ? "" : line))
    .join("\n");
}

const FENCE = /^\s*(`{3,}|~{3,})\s*(.*)$/;
/** A fence with no language, or plain text, holds what an agent is told to type. A tagged one holds some other language. */
const CALL_FENCES = new Set(["", "text", "txt"]);

type CodeLine = { file: string; line: number; text: string };

/** The text of each line that is inline code, or inside a fence an agent's call is written in. */
function codeLines(file: string): CodeLine[] {
  const out: CodeLine[] = [];
  let fence: { marker: string; scannable: boolean } | null = null;
  withoutCounterExamples(readFileSync(file, "utf8"))
    .split("\n")
    .forEach((raw, index) => {
      const open = FENCE.exec(raw);
      if (fence) {
        const closes = open && open[1][0] === fence.marker[0] && open[1].length >= fence.marker.length && !open[2];
        if (closes) fence = null;
        else if (fence.scannable) out.push({ file, line: index + 1, text: raw });
        return;
      }
      if (open) {
        const language = (open[2].split(/\s+/)[0] ?? "").toLowerCase();
        fence = { marker: open[1], scannable: CALL_FENCES.has(language) };
        return;
      }
      for (const span of raw.matchAll(/`([^`\n]+)`/g)) out.push({ file, line: index + 1, text: span[1] });
    });
  return out;
}

const CODE = FILES.flatMap(codeLines);

/** Not preceded by a word character, a dot (a method), `$`, `/` or `-` (a path or a kebab-case name). */
function callsOf(name: string): RegExp {
  return new RegExp(`(?<![\\w.$/-])${name}\\(\\s*\\{`);
}

/** Each place a skill calls one of the wrong names, with the right one beside it. */
function offenders(wrong: Readonly<Record<string, string>>): string[] {
  const rules = Object.entries(wrong).map(([name, right]) => ({ name, right, pattern: callsOf(name) }));
  const found: string[] = [];
  for (const { file, line, text } of CODE) {
    for (const { name, right, pattern } of rules) {
      if (pattern.test(text)) {
        found.push(`${path.relative(repoRoot, file)}:${line} calls \`${name}(\`, the tool is \`${right}\``);
      }
    }
  }
  return found;
}

describe("shipped skills call tools by the names the runtime registers", () => {
  it("reads the real shipped skills", () => {
    expect(FILES.length).toBeGreaterThan(300);
    expect(FILES.some((file) => file.endsWith(path.join("skills", "config-safety", "SKILL.md")))).toBe(true);
  });

  it("calls the config tool `gateway`, never `runtime` or its policy alias", () => {
    // `runtime` is the 2026-09-03 wording sweep. `oc_gateway` is the legacy spelling the policy tables still carry:
    // the tool is registered as `gateway` and keeps no `oc_` prefix.
    expect(offenders({ runtime: "gateway", oc_gateway: "gateway" })).toEqual([]);
  });

  it("calls a retired tool by the name it has now", () => {
    const retired: Record<string, string> = {};
    for (const [former, live] of Object.entries(RENAMED_TOOL_ALIASES)) {
      retired[former] = live;
      retired[`oc_${former}`] = live;
    }
    expect(Object.keys(retired)).toContain("host_site");
    expect(offenders(retired)).toEqual([]);
  });

  it("calls an oc_ tool by its registered name, not the bare word", () => {
    // Most built-in tools register under the `oc_` prefix. `tools_load` and `tools_search` accept the bare word, but
    // a call by it is not a call to a registered tool, so the skill must write `oc_browser({`, not `browser({`.
    const bare: Record<string, string> = {};
    for (const { name } of listTools()) {
      if (/^oc_[a-z0-9_]+$/.test(name) && !getTool(name.slice(3))) bare[name.slice(3)] = name;
    }
    expect(bare.browser).toBe("oc_browser");
    expect(bare.cron).toBe("oc_cron");
    expect(offenders(bare)).toEqual([]);
  });

  it("gives the gateway tool only actions it has", () => {
    // Issue #98: email-connect asked the gateway tool for `channels.list` and told the agent to call
    // `channels.reload` after each patch. Neither is an action. A channel is restarted by a `config.patch` under its
    // own config prefix, and no tool lists the channel plugins.
    const schema = createGatewayTool().parameters as unknown as { properties: { action: { enum: string[] } } };
    const actions = new Set(schema.properties.action.enum);
    expect(actions.has("config.patch")).toBe(true);
    expect(actions.has("channels.reload")).toBe(false);

    const used: string[] = [];
    const wrong: string[] = [];
    for (const file of FILES) {
      const body = withoutCounterExamples(readFileSync(file, "utf8"));
      for (const call of body.matchAll(/(?<![\w.$/-])gateway\(\s*\{\s*action\s*:\s*["']([^"']+)["']/g)) {
        used.push(call[1]);
        if (actions.has(call[1])) continue;
        const line = body.slice(0, call.index).split("\n").length;
        wrong.push(`${path.relative(repoRoot, file)}:${line} calls gateway action "${call[1]}"`);
      }
    }
    // The scan must find the calls it exists to read, or a changed notation would pass it for the wrong reason.
    expect(used.length).toBeGreaterThan(10);
    expect(wrong).toEqual([]);
  });
});
