import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFlow } from "../../easyclaw/src/flowdown/lib/parser.js";
import { runPass1 } from "../../easyclaw/src/flowdown/lib/pass1.js";

/**
 * The shipped agent-charter template is held to the charter contract its own
 * authoring skill states: a Description is present, the Entry Point parses, and
 * the references it names resolve. `agent-charter` is explicit that there is no
 * architect, codegen or transition linter for this shape, so the state-machine
 * rules in pass 1 are not applied here.
 *
 * The concierge template used to list its four actions as prose bullets under
 * `## Entry Point`, which is the section the platform reserves for ARGUMENTS:
 * EP1 rejected all four, and the template an author copies taught a shape the
 * linter refuses. The backbone's own machine contract lives in manifest.json,
 * so nothing broke -- which is exactly why it went unnoticed.
 */

const root = join(import.meta.dirname, "../..");

function lintBackbone(name: string) {
  const path = `easyclaw/assets/flow-backbones/${name}/FLOW.md`;
  const src = readFileSync(join(root, path), "utf8");
  expect(src.length).toBeGreaterThan(0);
  const flow = parseFlow(src, `flows/${name}/FLOW.md`) as never;
  return runPass1(flow);
}

function errorsFor(results: Array<{ rule: string; status: string }>, rule: string) {
  return results.filter((entry) => entry.rule === rule && entry.status === "error");
}

describe("shipped flow backbones satisfy the charter contract", () => {
  it("the concierge template's Entry Point parses into a schema", () => {
    const results = lintBackbone("concierge");

    expect(errorsFor(results, "EP1")).toEqual([]);
    expect(errorsFor(results, "EP2")).toEqual([]);
    // A Description carries the standing goal, the charter contract's other
    // hard requirement.
    expect(errorsFor(results, "D1")).toEqual([]);
  });

  it("the conductor template's Entry Point parses too", () => {
    const results = lintBackbone("conductor");

    expect(errorsFor(results, "EP1")).toEqual([]);
    expect(errorsFor(results, "EP2")).toEqual([]);
  });

  // Control: the checker being asked is the one that used to fail here, and it
  // still refuses the prose-bullet form the template carried. Without this the
  // three assertions above would pass against a checker that had stopped
  // looking at anything.
  it("EP1 still rejects an action list written as Entry Point bullets", () => {
    const src = [
      "# Flow: probe",
      "",
      "> A probe.",
      "",
      "## Entry Point",
      "",
      "- **start** -- begin the thing.",
      "",
      "## Steps",
      "",
      "### Do it",
      "Do the thing.",
      "",
    ].join("\n");
    const results = runPass1(parseFlow(src, "flows/probe/FLOW.md") as never);

    expect(errorsFor(results, "EP1").length).toBeGreaterThan(0);
  });
});
