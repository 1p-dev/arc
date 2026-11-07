/**
 * The judge-facing summary table: that every tool the catalogue holds has an
 * entry, that a factory's own summary beats the table, and that an entry is one
 * short line.
 *
 * The hydrated `context_search` judge reads one summary per tool. A tool with
 * none falls back to its schema description, which teaches the model the call
 * and says nothing about when the tool is the right one, so a missing entry is
 * the failure this file exists to catch when a tool is added.
 *
 * The registry is process-global, so the one test that installs the core tools
 * runs first and every fixture name here starts with `zz_`.
 */
import { describe, expect, it } from "vitest";
import * as toolGroups from "../policy/agent-tool-groups.js";
import { getTool, listTools, recordPluginTool } from "./catalog.js";
import { DIAGNOSTIC_AND_RECOVERY_SUMMARIES } from "./summaries/diagnostics-and-recovery.js";
import { FLOW_AND_SURFACE_SUMMARIES } from "./summaries/flows-and-surfaces.js";
import { JOB_AND_AGENT_SUMMARIES } from "./summaries/jobs-and-agents.js";
import { NATIVE_TOOL_SUMMARIES } from "./summaries/native-tools.js";
import { WORKSPACE_AND_KNOWLEDGE_SUMMARIES } from "./summaries/workspaces-and-knowledge.js";
import { TOOL_SUMMARIES, tableSummaryFor } from "./tool-summaries.js";
import { listToolsets } from "./toolsets.js";

/** The longest a summary may be: the judge reads one per tool, so they add up. */
const SUMMARY_MAX_CHARS = 250;

/**
 * Names the policy tables list that no tool is registered under. `oc_gateway`
 * is the legacy policy spelling of `gateway` (the tool is never prefixed).
 */
const POLICY_NAMES_WITHOUT_A_TOOL = new Set(["oc_gateway"]);

const FAMILIES: ReadonlyArray<Readonly<Record<string, string>>> = [
  JOB_AND_AGENT_SUMMARIES,
  WORKSPACE_AND_KNOWLEDGE_SUMMARIES,
  FLOW_AND_SURFACE_SUMMARIES,
  NATIVE_TOOL_SUMMARIES,
  DIAGNOSTIC_AND_RECOVERY_SUMMARIES,
];

function withoutSummary(names: Iterable<string>): string[] {
  return [...new Set(names)].filter((name) => !tableSummaryFor(name)).toSorted();
}

describe("every tool the catalogue holds has a judge-facing summary", () => {
  it("covers every static mirror row, taking the table's wording", () => {
    const mirror = listTools().filter((entry) => entry.source === "player-one");
    // The control: the mirror is the built-ins, so a count near zero means the
    // filter found nothing and the loop below proved nothing.
    expect(mirror.length).toBeGreaterThan(30);

    expect(mirror.filter((entry) => !entry.summary).map((entry) => entry.name)).toEqual([]);
    for (const entry of mirror) {
      expect(entry.summary, entry.name).toBe(tableSummaryFor(entry.name));
    }
  });

  it("covers every tool the core install registers", async () => {
    await import("../core-tools-install.js");
    const registered = listTools().filter((entry) => entry.source === "plugin" && !entry.name.startsWith("zz_"));
    // The control: the install really recorded the core tools.
    expect(registered.length).toBeGreaterThan(100);

    expect(registered.filter((entry) => !entry.summary).map((entry) => entry.name)).toEqual([]);
    for (const entry of registered) {
      expect(entry.summary, entry.name).toBe(tableSummaryFor(entry.name));
    }
  }, 180_000);

  it("covers every name the policy groups and toolsets list, which reaches what the gateway registrations add", () => {
    const grouped = Object.values(toolGroups)
      .flat()
      .filter((name) => !POLICY_NAMES_WITHOUT_A_TOOL.has(name));
    const members = listToolsets().flatMap((toolset) => toolset.tools);
    // The control: both lists are real and large.
    expect(grouped.length).toBeGreaterThan(150);
    expect(members.length).toBeGreaterThan(100);

    expect(withoutSummary(grouped)).toEqual([]);
    expect(withoutSummary(members)).toEqual([]);
  });
});

describe("the table's entries", () => {
  it("are one short line of plain text", () => {
    const entries = Object.entries(TOOL_SUMMARIES);
    expect(entries.length).toBeGreaterThan(150);

    for (const [name, summary] of entries) {
      expect(summary, name).toBe(summary.replace(/\s+/g, " ").trim());
      expect(summary.length, name).toBeGreaterThanOrEqual(40);
      expect(summary.length, name).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
      expect(summary, name).not.toContain("—");
    }
  });

  it("claim a tool name once across the families", () => {
    const claimed = FAMILIES.flatMap((family) => Object.keys(family));
    expect(new Set(claimed).size).toBe(claimed.length);
    expect(Object.keys(TOOL_SUMMARIES).length).toBe(claimed.length);
  });

  it("are found by own property only, so a name from Object.prototype finds nothing", () => {
    for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__", ""]) {
      expect(tableSummaryFor(name), name).toBeUndefined();
    }
    expect(tableSummaryFor("job_create")).toBe(TOOL_SUMMARIES.job_create);
  });
});

describe("the lookup order: the factory's own summary, then the table, then none", () => {
  const DESCRIPTION = "Cheap config patch for the review loop.";

  it("takes the table's entry when the factory sets no summary", () => {
    recordPluginTool({ name: "flow_patch", description: DESCRIPTION });

    expect(getTool("flow_patch")?.summary).toBe(tableSummaryFor("flow_patch"));
    expect(getTool("flow_patch")?.summary).toBeTruthy();
  });

  it("lets a factory's own summary win over the table, whitespace collapsed", () => {
    recordPluginTool({
      name: "flow_patch",
      description: DESCRIPTION,
      summary: "  Own words\n  for the patch tool. ",
    });

    expect(getTool("flow_patch")?.summary).toBe("Own words for the patch tool.");
    expect(getTool("flow_patch")?.summary).not.toBe(tableSummaryFor("flow_patch"));
  });

  it("falls back to the table when the factory's summary is blank", () => {
    recordPluginTool({ name: "flow_patch", description: DESCRIPTION, summary: " \n " });

    expect(getTool("flow_patch")?.summary).toBe(tableSummaryFor("flow_patch"));
  });

  it("returns to the table when the tool registers again without a summary of its own", () => {
    recordPluginTool({ name: "flow_patch", description: DESCRIPTION, summary: "Own words." });
    recordPluginTool({ name: "flow_patch", description: DESCRIPTION });

    expect(getTool("flow_patch")?.summary).toBe(tableSummaryFor("flow_patch"));
  });

  it("carries no summary for a name neither the factory nor the table knows", () => {
    recordPluginTool({ name: "zz_tool_summaries_unknown", description: DESCRIPTION });

    expect(getTool("zz_tool_summaries_unknown")).toBeDefined();
    expect(getTool("zz_tool_summaries_unknown")).not.toHaveProperty("summary");
  });

  it("keeps a factory's summary for a name the table does not know", () => {
    recordPluginTool({
      name: "zz_tool_summaries_own",
      description: DESCRIPTION,
      summary: "Only the factory says.",
    });

    expect(getTool("zz_tool_summaries_own")?.summary).toBe("Only the factory says.");
  });
});
