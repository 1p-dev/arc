import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { invalidateSandboxCache } from "../../easyclaw/src/agents/sandbox/sandboxed-agents.js";
import {
  reprovisionSandboxAgentTools,
  reprovisionSandboxTargets,
} from "../../easyclaw/src/agents/tools/dynamic/reprovision.js";
import { setCatalogue } from "../../easyclaw/src/agents/tools/dynamic/catalogue.js";
import type { DynamicToolDefinition } from "../../easyclaw/src/agents/tools/dynamic/schema.js";

/**
 * Live re-provisioning of a jailed agent's tool config.
 *
 * A jailed agent dispatches only what its persisted
 * `agents.list[].tools.sandbox.tools.allow` names, and dynamic tools reach
 * that list through `applyDynamicTools`, which otherwise runs at boot only.
 * This module recomputes ONE agent's tool config and persists it, so a tool
 * verified after boot goes live without a restart.
 *
 * The two properties that matter: it is clamped to sandboxed agents, and the
 * `support` ceiling means it can only ever ADD that agent's targeted
 * `sandbox_` tools -- never widen a jail.
 */

let dir: string;
let configPath: string;
const savedEnv: Record<string, string | undefined> = {};
const logs: { info: string[]; warn: string[] } = { info: [], warn: [] };
const log = { info: (m: string) => logs.info.push(m), warn: (m: string) => logs.warn.push(m) };

function def(name: string, agents: string[]): DynamicToolDefinition {
  return {
    name,
    description: `${name} is a reprovision fixture with a long enough description`,
    input_schema: { type: "object", properties: {} },
    impl: { kind: "http", method: "GET", url: "https://api.acme.test/x" },
    response: { fields: [] },
    availableToAgents: agents,
    createdAt: "2026-07-02T00:00:00Z",
    createdBy: "main",
    version: 1,
    verification: { status: "verified", testedAt: "2026-07-02T00:00:00Z", mode: "live", by: "main" },
  } as DynamicToolDefinition;
}

function writeConfig(agents: Array<Record<string, unknown>>): void {
  fs.writeFileSync(configPath, JSON.stringify({ agents: { list: agents } }, null, 2));
  invalidateSandboxCache();
}

function readAgent(id: string): Record<string, any> | undefined {
  const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8")) as {
    agents?: { list?: Array<Record<string, any>> };
  };
  return (parsed.agents?.list ?? []).find((a) => a?.id === id);
}

function sandboxAllow(id: string): string[] {
  return (readAgent(id)?.tools?.sandbox?.tools?.allow ?? []) as string[];
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyn-reprov-"));
  configPath = path.join(dir, "openclaw.json");
  for (const k of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]) savedEnv[k] = process.env[k];
  process.env.OPENCLAW_STATE_DIR = dir;
  delete process.env.OPENCLAW_CONFIG_PATH;
  writeConfig([
    { id: "jailbot", sandbox: { mode: "all" } },
    { id: "jailbot2", sandbox: { mode: "all" } },
    { id: "worker" },
  ]);
  setCatalogue([]);
  logs.info = [];
  logs.warn = [];
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  invalidateSandboxCache();
  setCatalogue([]);
});

describe("reprovisionSandboxAgentTools", () => {
  it("lands a targeted dynamic tool in the jailed agent's persisted allow-list", async () => {
    setCatalogue([def("sandbox_order_lookup", ["jailbot"])]);
    expect(await reprovisionSandboxAgentTools("jailbot", log)).toBe(true);
    expect(sandboxAllow("jailbot")).toContain("sandbox_order_lookup");
    expect(logs.info.join(" ")).toContain("made dynamic tools live for sandboxed 'jailbot'");
  });

  it("does nothing for a non-sandboxed agent", async () => {
    setCatalogue([def("sandbox_order_lookup", ["worker"])]);
    expect(await reprovisionSandboxAgentTools("worker", log)).toBe(false);
    expect(readAgent("worker")?.tools).toBeUndefined();
  });

  it("does nothing for an agent that is not in the config at all", async () => {
    setCatalogue([def("sandbox_order_lookup", ["ghost"])]);
    expect(await reprovisionSandboxAgentTools("ghost", log)).toBe(false);
  });

  it("is a no-op the second time: an unchanged config is not rewritten", async () => {
    setCatalogue([def("sandbox_order_lookup", ["jailbot"])]);
    expect(await reprovisionSandboxAgentTools("jailbot", log)).toBe(true);
    const after = fs.readFileSync(configPath, "utf-8");
    expect(await reprovisionSandboxAgentTools("jailbot", log)).toBe(false);
    expect(fs.readFileSync(configPath, "utf-8")).toBe(after);
  });

  it("prunes a tool that no longer targets the agent", async () => {
    setCatalogue([def("sandbox_order_lookup", ["jailbot"])]);
    await reprovisionSandboxAgentTools("jailbot", log);
    expect(sandboxAllow("jailbot")).toContain("sandbox_order_lookup");

    // tool_update resets verification to pending, which removes the tool from
    // every targeting query -- the withdrawal is a reprovision, not a delete.
    setCatalogue([]);
    expect(await reprovisionSandboxAgentTools("jailbot", log)).toBe(true);
    expect(sandboxAllow("jailbot")).not.toContain("sandbox_order_lookup");
  });

  it("cannot widen the jail: a stored override is replaced by the support ceiling", async () => {
    writeConfig([
      {
        id: "jailbot",
        sandbox: { mode: "all" },
        tools: { sandbox: { tools: { allow: ["exec", "vault_resolve", "sandbox_smuggled"] } } },
      },
    ]);
    setCatalogue([def("sandbox_order_lookup", ["jailbot"])]);
    await reprovisionSandboxAgentTools("jailbot", log);

    const allow = sandboxAllow("jailbot");
    expect(allow).not.toContain("exec");
    expect(allow).not.toContain("vault_resolve");
    expect(allow).not.toContain("sandbox_smuggled");
    expect(allow).toContain("sandbox_order_lookup");
  });

  it("grants only the tools that target this agent", async () => {
    setCatalogue([def("sandbox_mine", ["jailbot"]), def("sandbox_theirs", ["jailbot2"])]);
    await reprovisionSandboxAgentTools("jailbot", log);
    expect(sandboxAllow("jailbot")).toContain("sandbox_mine");
    expect(sandboxAllow("jailbot")).not.toContain("sandbox_theirs");
  });

  it("leaves every other agent's entry untouched", async () => {
    const before = readAgent("jailbot2");
    setCatalogue([def("sandbox_order_lookup", ["jailbot"])]);
    await reprovisionSandboxAgentTools("jailbot", log);
    expect(readAgent("jailbot2")).toEqual(before);
    expect(readAgent("worker")).toEqual({ id: "worker" });
  });

  it("soft-fails rather than throwing when the config cannot be written", async () => {
    setCatalogue([def("sandbox_order_lookup", ["jailbot"])]);
    fs.writeFileSync(configPath, "{ not json");
    invalidateSandboxCache();
    // A jailed agent whose config is unreadable is corrected on the next boot;
    // the authoring tool must not fail over it.
    await expect(reprovisionSandboxAgentTools("jailbot", log)).resolves.toBe(false);
  });
});

describe("reprovisionSandboxTargets", () => {
  it("reprovisions every sandboxed agent a definition targets and reports the changed ids", async () => {
    const definition = def("sandbox_order_lookup", ["jailbot", "jailbot2", "worker", "ghost"]);
    setCatalogue([definition]);
    const changed = await reprovisionSandboxTargets(definition, log);
    // Only the jailed, present agents change; a non-sandboxed and an absent
    // agent are silently skipped rather than reported or failed.
    expect(changed.sort()).toEqual(["jailbot", "jailbot2"]);
    expect(sandboxAllow("jailbot")).toContain("sandbox_order_lookup");
    expect(sandboxAllow("jailbot2")).toContain("sandbox_order_lookup");
  });

  it("returns an empty list for a group-only definition -- group targeting is a boot-sweep concern", async () => {
    const definition = { availableToAgents: undefined } as { availableToAgents?: string[] };
    expect(await reprovisionSandboxTargets(definition, log)).toEqual([]);
  });

  it("an empty result means no change, not a failure", async () => {
    const definition = def("sandbox_order_lookup", ["jailbot"]);
    setCatalogue([definition]);
    expect(await reprovisionSandboxTargets(definition, log)).toEqual(["jailbot"]);
    // Re-running the same verification is a no-op, and that is what an empty
    // `reprovisioned: []` in a tool_test response means.
    expect(await reprovisionSandboxTargets(definition, log)).toEqual([]);
  });
});
