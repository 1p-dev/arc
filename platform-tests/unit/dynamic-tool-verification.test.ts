import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import { closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { listToolsForAgent, listToolsForGroup, setCatalogue } from "../../runtime/src/agents/tools/dynamic/catalogue.js";
import { executeDynamicTool } from "../../runtime/src/agents/tools/dynamic/executor.js";
import type { DynamicToolDefinition } from "../../runtime/src/agents/tools/dynamic/schema.js";

// Mandatory-test lifecycle: a dynamic tool created for a jailed agent is
// `verification: pending` -- excluded from every targeting query (so it
// reaches no allowlist and no prompt) AND refused by the executor for
// sandboxed callers. A passing tool_test promotes it to verified; legacy
// definitions without the field are grandfathered.

function def(name: string, extra: Partial<DynamicToolDefinition>): DynamicToolDefinition {
  return {
    name,
    description: `${name} description`,
    input_schema: { type: "object", properties: {} },
    impl: { kind: "http", method: "GET", url: "http://127.0.0.1:9/x" },
    response: { fields: [] },
    createdAt: "2026-07-02T00:00:00Z",
    createdBy: "main",
    version: 1,
    ...extra,
  } as DynamicToolDefinition;
}

describe("catalogue targeting excludes pending tools", () => {
  afterEach(() => setCatalogue([]));

  it("pending tools are invisible to agent and group queries", () => {
    setCatalogue([
      def("sandbox_pending", { availableToAgents: ["jailbot"], availableToGroups: ["support"], verification: { status: "pending" } }),
      def("sandbox_verified", { availableToAgents: ["jailbot"], availableToGroups: ["support"], verification: { status: "verified", testedAt: "2026-07-02T00:00:00Z", mode: "live", by: "main" } }),
      def("sandbox_legacy", { availableToAgents: ["jailbot"], availableToGroups: ["support"] }),
    ]);
    expect(listToolsForAgent("jailbot", "support")).toEqual(["sandbox_legacy", "sandbox_verified"]);
    expect(listToolsForGroup("support")).toEqual(["sandbox_legacy", "sandbox_verified"]);
  });
});

describe("executor refuses pending tools for jailed callers", () => {
  let dir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyn-verify-"));
    for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) savedEnv[k] = process.env[k];
    process.env.PLAYER_ONE_STATE_DIR = dir;
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    fs.writeFileSync(
      path.join(dir, "1p.json"),
      JSON.stringify({ agents: { list: [{ id: "jailbot", sandbox: { mode: "all" } }, { id: "main" }] } }),
    );
    invalidateSandboxCache();
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    // Windows: release the SQLite handle before unlinking the temp dir.
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
    invalidateSandboxCache();
  });

  it("returns unverified_tool for a sandboxed caller", async () => {
    const result = await executeDynamicTool({
      definition: def("sandbox_pending", { verification: { status: "pending" } }),
      input: {},
      agentId: "jailbot",
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("unverified_tool");
  });

  it("does not gate the owner (tool_test path) on a pending tool", async () => {
    const result = await executeDynamicTool({
      definition: def("sandbox_pending", { verification: { status: "pending" } }),
      input: {},
      agentId: "main",
    });
    // Reaches the HTTP step (and fails on the dead upstream) -- the gate did not fire.
    expect(result.error?.code).not.toBe("unverified_tool");
  });

  it("grandfathers legacy definitions without a verification field", async () => {
    const result = await executeDynamicTool({
      definition: def("sandbox_legacy", {}),
      input: {},
      agentId: "jailbot",
    });
    expect(result.error?.code).not.toBe("unverified_tool");
  });

  it("runs verified tools for jailed callers (past the gate)", async () => {
    const result = await executeDynamicTool({
      definition: def("sandbox_verified", { verification: { status: "verified", testedAt: "2026-07-02T00:00:00Z", mode: "live", by: "main" } }),
      input: {},
      agentId: "jailbot",
    });
    expect(result.error?.code).not.toBe("unverified_tool");
  });
});
