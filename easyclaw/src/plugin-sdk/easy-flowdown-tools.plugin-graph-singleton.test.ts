/**
 * `flow_step`'s in-memory run map must be ONE map per process.
 *
 * The plugin loader aliases `easy/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime
 * `agents/tools/flowdown/flow-step.ts` is evaluated a second time in a graph of
 * its own. That second graph is the production arrangement, not a hypothetical:
 * `plugin/index.ts` registers `flow_step` through this seam, and the gateway's
 * own callers reach the factory directly.
 *
 * Two maps would not fail loudly, which is why this is asserted rather than
 * assumed. `start` mints a runId against whichever map its graph holds; the
 * agent's next `complete` looks it up in the other, finds nothing, and answers
 * as though the process had forgotten the run -- so an agent halfway through a
 * flow it was walking correctly is told to begin again. Nothing throws.
 *
 * Unique workspace ids and flow names per case: the map is process-global by
 * construction, so shared data would let one case pass on another's state.
 */
import { dirname, join } from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  clearActiveFlowStepRunsForTests,
  createFlowStepTool,
} from "../agents/tools/flowdown/flow-step.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";

// The seam died with the sweep; the proof loads the flow-step module by path.
type PluginSdkFlowdownTools = typeof import("../agents/tools/flowdown/flow-step.js");

let pluginGraph: PluginSdkFlowdownTools;

vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceFindByLocalPath: vi.fn(async () => workspaceStub),
  workspaceGet: vi.fn(async () => workspaceStub),
}));
vi.mock("../workspaces/access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/access.js")>()),
  requireWorkspaceAccess: vi.fn(async () => ({ workspace: workspaceStub })),
}));

let workspaceStub: { id: string; localPath: string };

const FLOW = (name: string) => `# Flow: ${name}

> One step.

## Shape

\`llm-stepped\`

## Description

A one-step flow.

## Steps

### Do the thing

Do the thing and report back.
`;

/** A throwaway workspace with one flow, and a workspace id unique to the case. */
function seed(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-step-two-graph-"));
  fs.mkdirSync(path.join(dir, "flows", name), { recursive: true });
  fs.writeFileSync(path.join(dir, "flows", name, "FLOW.md"), FLOW(name), "utf8");
  workspaceStub = { id: `ws-${path.basename(dir)}`, localPath: dir };
  return dir;
}

function unwrap(res: unknown): Record<string, unknown> {
  const text = (res as { content?: { text: string }[] })?.content?.[0]?.text;
  return typeof text === "string" ? JSON.parse(text) : (res as Record<string, unknown>);
}

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of flow-step in its graph.
  expect(aliasMap["easy/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    join(dirname(fileURLToPath(import.meta.url)), "..", "agents", "tools", "flowdown", "flow-step.ts"),
  )) as PluginSdkFlowdownTools;
});

afterEach(() => {
  clearActiveFlowStepRunsForTests();
});

describe("flow_step's inline run map is one map per process", () => {
  it("evaluates the tool module twice -- the premise, not the claim", () => {
    // If jiti resolved to the same module object every assertion below would
    // hold trivially. They must be different instances of the same source.
    expect(pluginGraph.createFlowStepTool).not.toBe(createFlowStepTool);
  });

  it("a run started in the gateway graph is found by the plugin graph", async () => {
    const dir = seed("gateway-start");
    const started = unwrap(
      await createFlowStepTool(dir, "main").execute("c", {
        action: "start",
        flowName: "gateway-start",
      }),
    );
    expect(String(started.runId)).toMatch(/^inline_/);

    const seen = unwrap(
      await pluginGraph.createFlowStepTool(dir, "main").execute("c", {
        action: "whereami",
        runId: started.runId as string,
      }),
    );
    expect(seen).toMatchObject({ runId: started.runId, step: "Do the thing" });
  });

  /**
   * The OTHER direction is proved by the delete below rather than by a second
   * `start`, and the reason is worth stating: `vi.mock` rewrites modules in THIS
   * graph only. jiti builds its own, so a `start` driven from the plugin graph
   * reaches the real `workspaces/manager.ts` and `access.ts`, fails to resolve a
   * workspace, and never mints a run -- which would test the doubles, not the
   * map. A `stop` needs no workspace, so it crosses the boundary cleanly and
   * proves a WRITE made in the plugin graph is visible in the gateway's.
   */

  it("a run terminated in one graph is gone from the other", async () => {
    const dir = seed("cross-stop");
    const started = unwrap(
      await createFlowStepTool(dir, "main").execute("c", {
        action: "start",
        flowName: "cross-stop",
      }),
    );
    await pluginGraph.createFlowStepTool(dir, "main").execute("c", {
      action: "stop",
      runId: started.runId as string,
      reason: "stopped from the plugin graph",
    });
    // The delete crossed: the gateway graph no longer holds the run, so its
    // lookup misses and says so by name.
    const after = unwrap(
      await createFlowStepTool(dir, "main").execute("c", {
        action: "whereami",
        runId: started.runId as string,
      }),
    );
    expect(after).toMatchObject({ error: "run_not_found" });
  });

  /**
   * The control. An id neither graph ever minted must be refused by both --
   * otherwise "the plugin graph found it" above would prove nothing about the
   * map and everything about a lookup that answers anything.
   */
  it("refuses an id neither graph minted, in both graphs", async () => {
    const dir = seed("control");
    const bogus = "inline_000000000000";
    expect(
      unwrap(
        await createFlowStepTool(dir, "main").execute("c", { action: "whereami", runId: bogus }),
      ),
    ).toMatchObject({ error: "run_not_found" });
    expect(
      unwrap(
        await pluginGraph
          .createFlowStepTool(dir, "main")
          .execute("c", { action: "whereami", runId: bogus }),
      ),
    ).toMatchObject({ error: "run_not_found" });
  });

  it("carries the test lever on the module; the seam that hid it is gone", () => {
    // The proof loads the MODULE now (the easy-flowdown-tools seam died in
    // the terminal sweep), and the module rightly exports its own lever for
    // this suite. Nothing can reach it through a plugin surface any more --
    // the seam's absence is the strongest form of "off the seam".
    expect(Object.keys(pluginGraph)).toContain("clearActiveFlowStepRunsForTests");
  });
});
