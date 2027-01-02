import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "./lib/parser.js";
import { runPass1 } from "./lib/pass1.js";
import { invalidateWorkspaceIndex, resolveFlow } from "./lib/resolver.js";
import { searchFlows } from "./search.js";

let workspaceRoot = "";
let flowsDir = "";

function makeFlowMd(name: string, description: string, body = "Do the work."): string {
  return [
    `# Flow: ${name}`,
    "",
    `> ${description}`,
    "",
    "## Trigger",
    "",
    "Started by the operator.",
    "",
    "## Steps",
    "",
    "### Run",
    "",
    body,
    "",
  ].join("\n");
}

function writeFlowAt(relativeDir: string, name: string, description: string, body?: string): void {
  const file = path.join(flowsDir, relativeDir, "FLOW.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, makeFlowMd(name, description, body));
}

beforeEach(() => {
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "flowdown-node-modules-"));
  flowsDir = path.join(workspaceRoot, "flows");
  writeFlowAt("real-flow", "real-flow", "Real user workflow");
  writeFlowAt(path.join("node_modules", "vendored-flow"), "vendored-flow", "Vendored dependency flow");
  writeFlowAt(path.join("real-flow", "node_modules", "nested-dep-flow"), "nested-dep-flow", "Nested dependency flow");
});

afterEach(() => {
  invalidateWorkspaceIndex("ws-node-modules-test");
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("flowdown skips node_modules directories consistently", () => {
  it("resolveFlow ignores FLOW.md inside node_modules", () => {
    const opts = { workspaceLocalPath: workspaceRoot, workspaceId: "ws-node-modules-test" };

    expect(resolveFlow("real-flow", opts)?.name).toBe("real-flow");
    expect(resolveFlow("vendored-flow", opts)).toBeNull();
    expect(resolveFlow("nested-dep-flow", opts)).toBeNull();
  });

  it("searchFlows ignores FLOW.md inside node_modules", () => {
    const opts = { agentWorkspacePath: workspaceRoot, agentWorkspaceId: "ws-node-modules-test" };

    expect(searchFlows("real-flow", opts).map((f) => f.name)).toEqual(["real-flow"]);
    expect(searchFlows("vendored", opts)).toEqual([]);
    expect(searchFlows("nested", opts)).toEqual([]);
  });

  it("pass1 R1 does not treat a node_modules directory as a valid RUN FLOW target", () => {
    const validCaller = parseFlow(makeFlowMd("caller-ok", "Calls real flow", "**RUN FLOW:** real-flow"), "FLOW.md");
    const validR1 = runPass1(validCaller, { flowsDir }).filter((r) => r.rule === "R1");
    expect(validR1).toHaveLength(1);
    expect(validR1[0]?.status).toBe("pass");

    const depCaller = parseFlow(
      makeFlowMd("caller-dep", "Calls vendored flow", "**RUN FLOW:** vendored-flow"),
      "FLOW.md",
    );
    const depR1 = runPass1(depCaller, { flowsDir }).filter((r) => r.rule === "R1");
    expect(depR1.some((r) => r.status === "error")).toBe(true);

    const nestedCaller = parseFlow(
      makeFlowMd("caller-nested", "Calls nested dep flow", "**RUN FLOW:** nested-dep-flow"),
      "FLOW.md",
    );
    const nestedR1 = runPass1(nestedCaller, { flowsDir }).filter((r) => r.rule === "R1");
    expect(nestedR1.some((r) => r.status === "error")).toBe(true);
  });
});
