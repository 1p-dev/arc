import { describe, expect, it } from "vitest";
import {
  getGroupTemplate,
  listGroups,
  type ResolvedToolConfig,
} from "../../runtime/src/agents/tools/policy/agent-groups.js";
import { RENAMED_TOOL_ALIASES } from "../../runtime/src/agents/tools/policy/stale-tool-name.js";

/**
 * #658: a group template that keeps a tool's former name beside its current
 * one writes a name matching no tool into the resolved policy of every agent
 * in that group, on every provisioning sweep. Nothing is granted -- the
 * allowlist reader has no such tool -- but the pipeline warns about an unknown
 * allowlist entry once per agent for ever, and the operator cannot clear it,
 * because the sweep puts it straight back.
 *
 * `TOOLS_ANY_ACTIVE` did exactly that with `host_site` after the tool became
 * `hosting`, which is where the fourteen stale entries in the report came
 * from. The keep was justified as insurance against "an old build registering
 * it"; a mixed-version instance is not a state this platform supports (the
 * runtime, the UI and every plugin ship from one commit), so the insurance
 * bought nothing and cost a permanent warning.
 *
 * This is the guard for the next rename, not a re-pin of that one line.
 */
describe("shipped group templates carry no retired tool name (#658)", () => {
  function namesIn(tools: ResolvedToolConfig): string[] {
    return [
      ...(tools.allow ?? []),
      ...(tools.alsoAllow ?? []),
      ...(tools.deny ?? []),
      ...(tools.sandbox?.tools?.allow ?? []),
      ...(tools.sandbox?.tools?.deny ?? []),
    ];
  }

  it("names the current spelling of a renamed tool, never the old one", () => {
    const offenders: string[] = [];
    for (const group of listGroups()) {
      for (const name of namesIn(getGroupTemplate(group.id))) {
        const current = RENAMED_TOOL_ALIASES[name];
        if (current) {
          offenders.push(`${group.id}: ${name} (renamed to ${current})`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("still grants hosting to every active role", () => {
    // The control for the test above: it would also pass if the templates had
    // lost the capability rather than the dead name.
    for (const group of ["main", "coordinator", "worker", "coder"] as const) {
      expect(namesIn(getGroupTemplate(group))).toContain("hosting");
      expect(namesIn(getGroupTemplate(group))).not.toContain("host_site");
    }
  });
});
