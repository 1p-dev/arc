import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import { listCatalogue, setCatalogue } from "../../runtime/src/agents/tools/dynamic/catalogue.js";
import {
  refreshOne,
  registerAllOnBoot,
  registerOne,
  snapshotCatalogue,
  unregisterOne,
} from "../../runtime/src/agents/tools/dynamic/registrar.js";
import type { DynamicToolDefinition } from "../../runtime/src/agents/tools/dynamic/schema.js";
import { retireDefinition, writeDefinition } from "../../runtime/src/agents/tools/dynamic/storage.js";

/**
 * The registrar: the bridge between definitions on disk and the tools the
 * model is offered.
 *
 * Two properties matter beyond "it registers things". First, boot is
 * best-effort per tool: one bad definition must not cost the others their
 * registration. Second -- the 2026-07-02 incident (main session d08769f9) --
 * a registered factory is a SNAPSHOT, so it re-reads the definition from disk
 * on every call; anything else lets a jailed agent run a stale copy of a
 * definition the owner has since verified, updated or retired.
 */

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

interface BuiltTool {
  name: string;
  description: string;
  parameters: unknown;
  execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
}

/** An api double that behaves like the plugin host: it builds each factory. */
function recordingApi(options: { rejectNamed?: string } = {}) {
  const built: BuiltTool[] = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  return {
    built,
    warnings,
    infos,
    api: {
      registerTool: (factory: (ctx: unknown) => unknown) => {
        const tool = factory({ agentId: "jailbot", sessionKey: "agent:jailbot:s1" }) as BuiltTool;
        if (options.rejectNamed && tool.name === options.rejectNamed) {
          throw new Error(`host refused '${tool.name}'`);
        }
        built.push(tool);
      },
      logger: { info: (m: string) => infos.push(m), warn: (m: string) => warnings.push(m) },
    },
  };
}

function def(name: string, extra: Partial<DynamicToolDefinition> = {}): DynamicToolDefinition {
  return {
    name,
    description: `${name} is a registrar fixture with a long enough description`,
    input_schema: { type: "object", properties: { ref: { type: "string" } } },
    impl: { kind: "http", method: "GET", url: "https://api.acme.test/x" },
    response: { fields: [] },
    availableToAgents: ["jailbot"],
    createdAt: "2026-07-02T00:00:00Z",
    createdBy: "main",
    version: 1,
    verification: { status: "verified", testedAt: "2026-07-02T00:00:00Z", mode: "live", by: "main" },
    ...extra,
  } as DynamicToolDefinition;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyn-registrar-"));
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) savedEnv[k] = process.env[k];
  process.env.PLAYER_ONE_STATE_DIR = dir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  fs.writeFileSync(
    path.join(dir, "1p.json"),
    JSON.stringify({ agents: { list: [{ id: "jailbot", sandbox: { mode: "all" } }] } }),
  );
  invalidateSandboxCache();
  setCatalogue([]);
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
  invalidateSandboxCache();
  setCatalogue([]);
});

describe("registerAllOnBoot", () => {
  it("registers every active definition and publishes them as the catalogue", async () => {
    await writeDefinition(def("sandbox_one_tool"));
    await writeDefinition(def("sandbox_two_tool"));
    const { api, built, infos } = recordingApi();

    registerAllOnBoot(api);

    expect(built.map((t) => t.name).sort()).toEqual(["sandbox_one_tool", "sandbox_two_tool"]);
    expect(listCatalogue().map((d) => d.name).sort()).toEqual(["sandbox_one_tool", "sandbox_two_tool"]);
    expect(infos.join(" ")).toContain("registered 2 tool(s)");
  });

  it("never registers a retired definition, and leaves it out of the catalogue", async () => {
    await writeDefinition(def("sandbox_live_tool"));
    await writeDefinition(def("sandbox_gone_tool"));
    await retireDefinition("sandbox_gone_tool");
    const { api, built } = recordingApi();

    registerAllOnBoot(api);

    expect(built.map((t) => t.name)).toEqual(["sandbox_live_tool"]);
    expect(listCatalogue().map((d) => d.name)).toEqual(["sandbox_live_tool"]);
  });

  it("is best-effort per tool: a host refusal costs that tool only", async () => {
    await writeDefinition(def("sandbox_bad_tool"));
    await writeDefinition(def("sandbox_good_tool"));
    const { api, built, warnings } = recordingApi({ rejectNamed: "sandbox_bad_tool" });

    registerAllOnBoot(api);

    expect(built.map((t) => t.name)).toEqual(["sandbox_good_tool"]);
    // The rejected tool is not advertised either -- catalogue tracks what
    // actually registered, so the group resolver cannot grant a phantom.
    expect(listCatalogue().map((d) => d.name)).toEqual(["sandbox_good_tool"]);
    expect(warnings.join(" ")).toContain("failed to register 'sandbox_bad_tool' on boot");
  });

  it("registers nothing and reports zero on an empty state dir", () => {
    const { api, built, infos } = recordingApi();
    registerAllOnBoot(api);
    expect(built).toEqual([]);
    expect(infos.join(" ")).toContain("registered 0 tool(s)");
  });

  it("offers the model the definition's own name, description and input schema", async () => {
    await writeDefinition(def("sandbox_one_tool", { label: "Order lookup" }));
    const { api, built } = recordingApi();
    registerAllOnBoot(api);
    expect(built[0]).toMatchObject({
      name: "sandbox_one_tool",
      label: "Order lookup",
      description: "sandbox_one_tool is a registrar fixture with a long enough description",
    });
    expect(built[0].parameters).toEqual({ type: "object", properties: { ref: { type: "string" } } });
  });
});

describe("registerOne / unregisterOne / refreshOne", () => {
  it("adds a tool to the catalogue without disturbing the others", async () => {
    setCatalogue([def("sandbox_existing_tool")]);
    const { api } = recordingApi();
    expect(registerOne(api, def("sandbox_new_tool"))).toBe(true);
    expect(listCatalogue().map((d) => d.name).sort()).toEqual(["sandbox_existing_tool", "sandbox_new_tool"]);
  });

  it("replaces an existing entry rather than duplicating it", async () => {
    const { api } = recordingApi();
    registerOne(api, def("sandbox_one_tool"));
    registerOne(api, def("sandbox_one_tool", { version: 2 }));
    expect(listCatalogue()).toHaveLength(1);
    expect(listCatalogue()[0].version).toBe(2);
  });

  it("refuses to register a retired definition at all", async () => {
    const { api, built } = recordingApi();
    expect(registerOne(api, def("sandbox_gone_tool", { retiredAt: "2026-07-03T00:00:00Z" }))).toBe(false);
    expect(built).toEqual([]);
    expect(listCatalogue()).toEqual([]);
  });

  it("reports a refused hot-register and points at the reload that fixes it", async () => {
    const { api, warnings } = recordingApi({ rejectNamed: "sandbox_one_tool" });
    expect(registerOne(api, def("sandbox_one_tool"))).toBe(false);
    expect(warnings.join(" ")).toContain("hot-register failed for 'sandbox_one_tool'");
    expect(warnings.join(" ")).toContain("gateway reload");
    // The catalogue is NOT updated when registration failed.
    expect(listCatalogue()).toEqual([]);
  });

  it("unregisterOne drops just that tool from the catalogue", () => {
    setCatalogue([def("sandbox_one_tool"), def("sandbox_two_tool")]);
    unregisterOne("sandbox_one_tool");
    expect(listCatalogue().map((d) => d.name)).toEqual(["sandbox_two_tool"]);
    // Unknown names are a no-op, never a throw.
    unregisterOne("never_registered");
    expect(listCatalogue().map((d) => d.name)).toEqual(["sandbox_two_tool"]);
  });

  it("refreshOne re-reads from disk and picks up the newer version", async () => {
    setCatalogue([def("sandbox_one_tool")]);
    await writeDefinition(def("sandbox_one_tool", { version: 5 }));
    const refreshed = await refreshOne("sandbox_one_tool");
    expect(refreshed?.version).toBe(5);
    expect(listCatalogue()[0].version).toBe(5);
  });

  it("refreshOne withdraws a tool whose definition has gone", async () => {
    setCatalogue([def("sandbox_one_tool")]);
    expect(await refreshOne("sandbox_one_tool")).toBeNull();
    expect(listCatalogue()).toEqual([]);
  });

  it("refreshOne withdraws a retired tool but still returns its definition", async () => {
    setCatalogue([def("sandbox_one_tool")]);
    await writeDefinition(def("sandbox_one_tool"));
    await retireDefinition("sandbox_one_tool");
    const refreshed = await refreshOne("sandbox_one_tool");
    expect(refreshed?.retiredAt).toBeTruthy();
    expect(listCatalogue()).toEqual([]);
  });

  it("snapshotCatalogue is the catalogue the group resolver reads", () => {
    setCatalogue([def("sandbox_one_tool")]);
    expect(snapshotCatalogue().map((d) => d.name)).toEqual(["sandbox_one_tool"]);
  });
});

describe("a registered factory never trusts its captured snapshot", () => {
  it("honours a retirement written after registration", async () => {
    await writeDefinition(def("sandbox_one_tool"));
    const { api, built } = recordingApi();
    registerAllOnBoot(api);
    const tool = built[0];

    await retireDefinition("sandbox_one_tool");

    const body = JSON.parse((await tool.execute("t", {})).content[0].text) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(body.error).toBe("retired");
  });

  it("honours a definition updated after registration", async () => {
    await writeDefinition(def("sandbox_one_tool"));
    const { api, built } = recordingApi();
    registerAllOnBoot(api);
    const tool = built[0];

    // The owner tightens the schema; the old factory must enforce the new one.
    await writeDefinition(
      def("sandbox_one_tool", {
        version: 2,
        input_schema: { type: "object", required: ["ref"], properties: { ref: { type: "string" } } },
      }),
    );

    const body = JSON.parse((await tool.execute("t", {})).content[0].text) as Record<string, unknown>;
    expect(body.error).toBe("validation_error");
    expect(String(body.message)).toContain("missing required field: ref");
  });

  it("falls back to the captured definition when the file has been removed", async () => {
    await writeDefinition(def("sandbox_one_tool"));
    const { api, built } = recordingApi();
    registerAllOnBoot(api);
    const tool = built[0];

    fs.rmSync(path.join(dir, "dynamic-tools", "sandbox_one_tool"), { recursive: true, force: true });

    // No throw, no silent success: the snapshot still runs, so a tool whose
    // file vanished mid-session degrades to its last known definition.
    const body = JSON.parse((await tool.execute("t", {})).content[0].text) as Record<string, unknown>;
    expect(body.error).not.toBe("retired");
  });

  it("passes the calling agent and session through to the audit path, not the registering one", async () => {
    await writeDefinition(def("sandbox_one_tool", { verification: { status: "pending" } }));
    const { api, built } = recordingApi();
    registerAllOnBoot(api);
    // recordingApi builds every factory with the jailed ctx, so the pending
    // gate must fire for the CALLER, proving ctx.agentId reached the executor.
    const body = JSON.parse((await built[0].execute("t", {})).content[0].text) as Record<string, unknown>;
    expect(body.error).toBe("unverified_tool");
  });

  it("returns the executor result as a single JSON text block", async () => {
    await writeDefinition(def("sandbox_one_tool"));
    const { api, built } = recordingApi();
    registerAllOnBoot(api);
    const result = await built[0].execute("t", {});
    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toMatchObject({ type: "text" });
    expect(() => JSON.parse(result.content[0].text)).not.toThrow();
  });
});
