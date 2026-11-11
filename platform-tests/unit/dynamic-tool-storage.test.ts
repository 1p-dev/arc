import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  getToolByName,
  listCatalogue,
  listToolsForAgent,
  listToolsForGroup,
  setCatalogue,
} from "../../runtime/src/agents/tools/dynamic/catalogue.js";
import type { DynamicToolDefinition } from "../../runtime/src/agents/tools/dynamic/schema.js";
import {
  ensureRootDir,
  hardDeleteDefinition,
  listDefinitions,
  listDefinitionsSync,
  readDefinition,
  readDefinitionSync,
  readReadme,
  retireDefinition,
  writeDefinition,
} from "../../runtime/src/agents/tools/dynamic/storage.js";

/**
 * Dynamic-tool definitions on disk, and the in-memory catalogue read off them.
 *
 * Storage is one directory per tool under the state dir, resolved through the
 * canon (never a literal path), and retire is a soft delete: the definition
 * survives so audit rows keep resolving to a name. The catalogue is the single
 * place that answers "which dynamic tools may this agent see", and the answer
 * excludes anything still pending its mandatory test.
 */

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

function def(name: string, extra: Partial<DynamicToolDefinition> = {}): DynamicToolDefinition {
  return {
    name,
    description: `${name} is a storage fixture with a long enough description`,
    input_schema: { type: "object", properties: {} },
    impl: { kind: "http", method: "GET", url: "https://api.example.test/x" },
    response: { fields: [] },
    availableToAgents: ["jailbot"],
    createdAt: "2026-07-02T00:00:00Z",
    createdBy: "main",
    version: 1,
    ...extra,
  } as DynamicToolDefinition;
}

const toolFile = (name: string) => path.join(dir, "dynamic-tools", name, "definition.json");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyn-storage-"));
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) savedEnv[k] = process.env[k];
  process.env.PLAYER_ONE_STATE_DIR = dir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  setCatalogue([]);
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  setCatalogue([]);
});

describe("dynamic-tool storage layout", () => {
  it("resolves the root through the canon state dir, never a literal path", async () => {
    await writeDefinition(def("sandbox_a_tool"));
    expect(fs.existsSync(toolFile("sandbox_a_tool"))).toBe(true);

    // Point the resolver somewhere else and the whole tree moves with it. This
    // is the k8s-versus-mai guarantee: no path is baked into the module.
    const second = fs.mkdtempSync(path.join(os.tmpdir(), "dyn-storage-alt-"));
    try {
      process.env.PLAYER_ONE_STATE_DIR = second;
      expect(await readDefinition("sandbox_a_tool")).toBeNull();
      await writeDefinition(def("sandbox_a_tool"));
      expect(fs.existsSync(path.join(second, "dynamic-tools", "sandbox_a_tool", "definition.json"))).toBe(true);
    } finally {
      process.env.PLAYER_ONE_STATE_DIR = dir;
      fs.rmSync(second, { recursive: true, force: true });
    }
  });

  it("writes one directory per tool with the definition pretty-printed and newline-terminated", async () => {
    await writeDefinition(def("sandbox_a_tool"));
    const raw = fs.readFileSync(toolFile("sandbox_a_tool"), "utf-8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw).toContain('\n  "name": "sandbox_a_tool"');
  });

  it("creates the root directory on demand", async () => {
    expect(fs.existsSync(path.join(dir, "dynamic-tools"))).toBe(false);
    await ensureRootDir();
    expect(fs.existsSync(path.join(dir, "dynamic-tools"))).toBe(true);
  });

  it("refuses to write an invalid definition and names every issue", async () => {
    await expect(writeDefinition(def("sandbox_a_tool", { description: "tiny" }))).rejects.toThrow(
      /definition invalid: description:/,
    );
    expect(fs.existsSync(toolFile("sandbox_a_tool"))).toBe(false);
  });
});

describe("reading definitions", () => {
  it("returns null for a missing tool, sync and async alike", async () => {
    expect(await readDefinition("nope")).toBeNull();
    expect(readDefinitionSync("nope")).toBeNull();
  });

  it("returns null for a corrupt definition rather than throwing", async () => {
    fs.mkdirSync(path.join(dir, "dynamic-tools", "sandbox_broken"), { recursive: true });
    fs.writeFileSync(toolFile("sandbox_broken"), "{ not json");
    expect(await readDefinition("sandbox_broken")).toBeNull();
    expect(readDefinitionSync("sandbox_broken")).toBeNull();
  });

  it("does not validate on read: a definition written before a rule tightened still loads", async () => {
    fs.mkdirSync(path.join(dir, "dynamic-tools", "sandbox_legacy"), { recursive: true });
    fs.writeFileSync(toolFile("sandbox_legacy"), JSON.stringify({ name: "sandbox_legacy" }));
    // Read is deliberately permissive; the executor re-checks the parts that
    // matter (fixed origin, retired, verification) at call time.
    expect((await readDefinition("sandbox_legacy"))?.name).toBe("sandbox_legacy");
  });
});

describe("listing definitions", () => {
  it("lists retired tools too, so audit rows still resolve", async () => {
    await writeDefinition(def("sandbox_live_tool"));
    await writeDefinition(def("sandbox_gone_tool", { retiredAt: "2026-07-03T00:00:00Z" }));
    expect((await listDefinitions()).map((d) => d.name).sort()).toEqual([
      "sandbox_gone_tool",
      "sandbox_live_tool",
    ]);
    expect(listDefinitionsSync().map((d) => d.name).sort()).toEqual([
      "sandbox_gone_tool",
      "sandbox_live_tool",
    ]);
  });

  it("skips a directory whose definition names a different tool", async () => {
    await writeDefinition(def("sandbox_real_tool"));
    fs.mkdirSync(path.join(dir, "dynamic-tools", "sandbox_impostor"), { recursive: true });
    fs.writeFileSync(toolFile("sandbox_impostor"), JSON.stringify(def("sandbox_real_tool")));
    // The directory name is the identity. A definition claiming another name
    // is ignored rather than registered twice under two names.
    expect((await listDefinitions()).map((d) => d.name)).toEqual(["sandbox_real_tool"]);
    expect(listDefinitionsSync().map((d) => d.name)).toEqual(["sandbox_real_tool"]);
  });

  it("skips corrupt and empty directories instead of failing the whole scan", async () => {
    await writeDefinition(def("sandbox_good_tool"));
    fs.mkdirSync(path.join(dir, "dynamic-tools", "sandbox_empty"), { recursive: true });
    fs.mkdirSync(path.join(dir, "dynamic-tools", "sandbox_broken"), { recursive: true });
    fs.writeFileSync(toolFile("sandbox_broken"), "{{{");
    expect(listDefinitionsSync().map((d) => d.name)).toEqual(["sandbox_good_tool"]);
  });

  it("returns an empty list when nothing has ever been written", async () => {
    expect(await listDefinitions()).toEqual([]);
    expect(listDefinitionsSync()).toEqual([]);
  });
});

describe("retire is a soft delete", () => {
  it("stamps retiredAt and keeps the file", async () => {
    await writeDefinition(def("sandbox_a_tool"));
    expect(await retireDefinition("sandbox_a_tool", "2026-07-03T00:00:00Z")).toBe(true);
    const after = await readDefinition("sandbox_a_tool");
    expect(after?.retiredAt).toBe("2026-07-03T00:00:00Z");
    expect(fs.existsSync(toolFile("sandbox_a_tool"))).toBe(true);
  });

  it("is idempotent and never re-stamps an already retired tool", async () => {
    await writeDefinition(def("sandbox_a_tool", { retiredAt: "2026-07-03T00:00:00Z" }));
    expect(await retireDefinition("sandbox_a_tool", "2026-08-01T00:00:00Z")).toBe(true);
    expect((await readDefinition("sandbox_a_tool"))?.retiredAt).toBe("2026-07-03T00:00:00Z");
  });

  it("reports false for a tool that was never written", async () => {
    expect(await retireDefinition("nope")).toBe(false);
  });

  it("re-validates on retire, so a definition edited into an invalid shape cannot be retired", async () => {
    fs.mkdirSync(path.join(dir, "dynamic-tools", "sandbox_handedit"), { recursive: true });
    fs.writeFileSync(toolFile("sandbox_handedit"), JSON.stringify({ ...def("sandbox_handedit"), description: "x" }));
    // retireDefinition writes through writeDefinition, which validates. The
    // consequence is worth knowing: a hand-edited definition has to be fixed
    // before it can be retired.
    await expect(retireDefinition("sandbox_handedit")).rejects.toThrow(/definition invalid/);
  });

  it("hardDeleteDefinition removes the directory outright, and reports true for a missing one", async () => {
    await writeDefinition(def("sandbox_a_tool"));
    expect(await hardDeleteDefinition("sandbox_a_tool")).toBe(true);
    expect(fs.existsSync(path.join(dir, "dynamic-tools", "sandbox_a_tool"))).toBe(false);
    // rm with force resolves for an absent path; the API is deliberately lenient.
    expect(await hardDeleteDefinition("never_existed")).toBe(true);
  });

  it("reads an optional README beside the definition", async () => {
    await writeDefinition(def("sandbox_a_tool"));
    expect(await readReadme("sandbox_a_tool")).toBeNull();
    fs.writeFileSync(path.join(dir, "dynamic-tools", "sandbox_a_tool", "README.md"), "operator notes\n");
    expect(await readReadme("sandbox_a_tool")).toBe("operator notes\n");
  });
});

describe("catalogue targeting", () => {
  const verified = { status: "verified", testedAt: "2026-07-02T00:00:00Z", mode: "live", by: "main" } as const;

  it("drops retired definitions on the way in", () => {
    setCatalogue([
      def("sandbox_live_tool", { verification: verified }),
      def("sandbox_gone_tool", { verification: verified, retiredAt: "2026-07-03T00:00:00Z" }),
    ]);
    expect(listCatalogue().map((d) => d.name)).toEqual(["sandbox_live_tool"]);
    // ... and so getToolByName cannot resolve a retired name from memory.
    expect(getToolByName("sandbox_gone_tool")).toBeNull();
  });

  it("hands out a copy, so a caller cannot mutate the live catalogue", () => {
    setCatalogue([def("sandbox_live_tool", { verification: verified })]);
    listCatalogue().push(def("sandbox_smuggled", { verification: verified }));
    expect(listCatalogue().map((d) => d.name)).toEqual(["sandbox_live_tool"]);
  });

  it("excludes pending tools from every targeting query", () => {
    setCatalogue([
      def("sandbox_pending_tool", { verification: { status: "pending" }, availableToGroups: ["support"] }),
      def("sandbox_verified_tool", { verification: verified, availableToGroups: ["support"] }),
    ]);
    expect(listToolsForAgent("jailbot", "support")).toEqual(["sandbox_verified_tool"]);
    expect(listToolsForGroup("support")).toEqual(["sandbox_verified_tool"]);
    // It is still resolvable by name -- the audit path, not the grant path.
    expect(getToolByName("sandbox_pending_tool")?.name).toBe("sandbox_pending_tool");
  });

  it("matches a group by the name the definition gives, so one still aimed at the former `coder` group reaches no worker", () => {
    // `coder` agents are `worker` agents now, but the two names are not read as
    // one here: that would hand each group's tools to the other's agents. The
    // tool config migration re-aims such a tool at the agents that were `coder`
    // by id (agent-tool-config-former-group-dynamic-tools.test.ts).
    setCatalogue([
      def("aimed_at_coder", { verification: verified, availableToAgents: [], availableToGroups: ["coder"] }),
      def("aimed_at_worker", { verification: verified, availableToAgents: [], availableToGroups: ["worker"] }),
      def("aimed_at_main", { verification: verified, availableToAgents: [], availableToGroups: ["main"] }),
    ]);
    expect(listToolsForAgent("ada", "worker")).toEqual(["aimed_at_worker"]);
    expect(listToolsForGroup("worker")).toEqual(["aimed_at_worker"]);
    expect(listToolsForGroup("main")).toEqual(["aimed_at_main"]);
  });

  it("grandfathers a definition with no verification field at all", () => {
    setCatalogue([def("sandbox_legacy_tool", { verification: undefined, availableToGroups: ["support"] })]);
    expect(listToolsForGroup("support")).toEqual(["sandbox_legacy_tool"]);
  });

  it("unions per-agent and per-group targeting, de-duplicated and sorted", () => {
    setCatalogue([
      def("sandbox_by_group", { verification: verified, availableToAgents: [], availableToGroups: ["support"] }),
      def("sandbox_by_agent", { verification: verified, availableToAgents: ["jailbot"], availableToGroups: [] }),
      def("sandbox_by_both", { verification: verified, availableToAgents: ["jailbot"], availableToGroups: ["support"] }),
      def("sandbox_by_neither", { verification: verified, availableToAgents: ["other"], availableToGroups: ["coder"] }),
    ]);
    expect(listToolsForAgent("jailbot", "support")).toEqual([
      "sandbox_by_agent",
      "sandbox_by_both",
      "sandbox_by_group",
    ]);
  });

  it("a null group means per-agent targeting only", () => {
    setCatalogue([
      def("sandbox_by_group", { verification: verified, availableToAgents: [], availableToGroups: ["support"] }),
      def("sandbox_by_agent", { verification: verified, availableToAgents: ["jailbot"], availableToGroups: [] }),
    ]);
    expect(listToolsForAgent("jailbot", null)).toEqual(["sandbox_by_agent"]);
  });

  it("targets nobody it was not addressed to", () => {
    setCatalogue([def("sandbox_by_agent", { verification: verified, availableToAgents: ["jailbot"] })]);
    expect(listToolsForAgent("someone_else", "support")).toEqual([]);
    expect(listToolsForGroup("support")).toEqual([]);
  });
});
