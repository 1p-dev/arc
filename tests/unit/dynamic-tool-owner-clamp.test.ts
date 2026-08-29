import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { invalidateSandboxCache } from "../../easyclaw/src/agents/sandbox/sandboxed-agents.js";
import { setCatalogue } from "../../easyclaw/src/agents/tools/dynamic/catalogue.js";
import type { DynamicToolDefinition } from "../../easyclaw/src/agents/tools/dynamic/schema.js";
import {
  createToolCreateTool,
  createToolListTool,
  createToolReachableTool,
  createToolRetireTool,
  createToolSandboxMigrateTool,
  createToolSecretDeleteTool,
  createToolSecretListTool,
  createToolSecretSetTool,
  createToolTestTool,
  createToolUpdateTool,
} from "../../easyclaw/src/agents/tools/dynamic/tool-create.js";

/**
 * The main-only clamp on dynamic-tool authoring.
 *
 * Dynamic tools are the capability channel that reaches jailed,
 * customer-facing agents, and their secrets live on main's side of the
 * boundary (invariant 3 of `sandboxed-agents-first-class`). So authoring is
 * clamped to one agent id, `main`, by a literal comparison in
 * `tool-create.ts`. This suite is the characterisation of that clamp: which
 * tools carry it, what a refusal looks like, that it is decided BEFORE any
 * argument is read or any byte is written, and -- the negative that matters
 * just as much -- that `tool_list` deliberately does not carry it.
 *
 * Written against the plugin implementation ahead of chunk 06's move; the
 * assertions are on the tool contract, which the move does not touch.
 */

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

/** Every caller id that is not exactly `main`. The clamp is a literal `!==`. */
const NON_OWNERS = [
  // an ordinary teammate agent
  "coordinator",
  "worker",
  // a jailed, customer-facing agent -- the principal the clamp exists for
  "jailbot",
  // case and whitespace: the comparison is exact, not normalised
  "Main",
  "MAIN",
  " main",
  "main ",
  // near-misses that must not be read as the owner
  "main2",
  "submain",
  "not-main",
  // degenerate ids the tool ctx can carry
  "",
  "unknown",
] as const;

interface ToolLike {
  name: string;
  execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
}

const noopApi = () => ({
  registerTool: () => {},
  logger: { info: () => {}, warn: () => {} },
});

/** The nine clamped tools, built for one caller. */
function clampedTools(caller: string): ToolLike[] {
  const api = noopApi();
  return [
    createToolCreateTool(caller, api),
    createToolUpdateTool(caller, api),
    createToolRetireTool(caller),
    createToolTestTool(caller, api),
    createToolSecretSetTool(caller),
    createToolSecretListTool(caller),
    createToolSecretDeleteTool(caller),
    createToolReachableTool(caller),
    createToolSandboxMigrateTool(caller, api),
  ] as unknown as ToolLike[];
}

/** Arguments that are otherwise valid, so a refusal can only be the clamp. */
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  tool_create: {
    definition: {
      name: "sandbox_probe_tool",
      description: "a probe definition that would otherwise validate",
      input_schema: { type: "object", properties: {} },
      impl: { kind: "http", method: "GET", url: "https://example.test/probe" },
      response: { fields: [] },
      availableToAgents: ["jailbot"],
    },
  },
  tool_update: { name: "sandbox_probe_tool", definition: { description: "changed description here" } },
  tool_retire: { name: "sandbox_probe_tool" },
  tool_test: { name: "sandbox_probe_tool", input: {} },
  tool_secret_set: {
    name: "probe_secret",
    ref: { source: "vault", provider: "easy", id: "probe-item" },
  },
  tool_secret_list: {},
  tool_secret_delete: { name: "probe_secret" },
  tool_reachable: { name: "sandbox_probe_tool", agentId: "jailbot" },
  tool_sandbox_migrate: { agentId: "jailbot" },
};

function parse(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

function definition(name: string, extra: Partial<DynamicToolDefinition> = {}): DynamicToolDefinition {
  return {
    name,
    description: `${name} is a catalogue fixture for the clamp suite`,
    input_schema: { type: "object", properties: {} },
    impl: { kind: "http", method: "GET", url: "https://example.test/x" },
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyn-clamp-"));
  for (const k of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]) savedEnv[k] = process.env[k];
  process.env.OPENCLAW_STATE_DIR = dir;
  delete process.env.OPENCLAW_CONFIG_PATH;
  fs.writeFileSync(
    path.join(dir, "openclaw.json"),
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
  fs.rmSync(dir, { recursive: true, force: true });
  invalidateSandboxCache();
  setCatalogue([]);
});

describe("dynamic-tool authoring is clamped to the main agent", () => {
  it("exactly nine of the ten tools carry the clamp, and tool_list is the one that does not", () => {
    const clamped = clampedTools("main").map((t) => t.name).sort();
    expect(clamped).toEqual([
      "tool_create",
      "tool_reachable",
      "tool_retire",
      "tool_sandbox_migrate",
      "tool_secret_delete",
      "tool_secret_list",
      "tool_secret_set",
      "tool_test",
      "tool_update",
    ]);
    // tool_list takes no caller id at all -- it cannot be clamped, by
    // construction. Pinned here so a future signature change is loud.
    expect(createToolListTool.length).toBe(0);
    expect((createToolListTool() as unknown as ToolLike).name).toBe("tool_list");
  });

  for (const caller of NON_OWNERS) {
    it(`refuses every clamped tool for caller '${caller}'`, async () => {
      for (const tool of clampedTools(caller)) {
        const body = parse(await tool.execute("t", VALID_ARGS[tool.name] ?? {}));
        expect(body.error, `${tool.name} for '${caller}'`).toBe("not_owner");
        expect(String(body.message)).toContain("only 'main' may author dynamic tools");
        // The refusal names the caller, so an operator reading the transcript
        // can see which agent tried.
        expect(String(body.message)).toContain(`called from '${caller}'`);
      }
    });
  }

  it("refuses before reading any argument: the clamp needs no valid params", async () => {
    for (const tool of clampedTools("jailbot")) {
      const body = parse(await tool.execute("t", {}));
      expect(body.error, tool.name).toBe("not_owner");
    }
  });

  it("a refused call writes nothing: no definition directory, no state file", async () => {
    for (const tool of clampedTools("jailbot")) {
      await tool.execute("t", VALID_ARGS[tool.name] ?? {});
    }
    expect(fs.existsSync(path.join(dir, "dynamic-tools"))).toBe(false);
    expect(fs.readdirSync(dir).sort()).toEqual(["openclaw.json"]);
  });

  it("a refused call cannot mutate the live catalogue", async () => {
    setCatalogue([definition("sandbox_existing_tool")]);
    for (const tool of clampedTools("jailbot")) {
      await tool.execute("t", VALID_ARGS[tool.name] ?? {});
    }
    const listed = parse(await (createToolListTool() as unknown as ToolLike).execute("t", {}));
    expect((listed.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(["sandbox_existing_tool"]);
  });

  it("the owner passes the clamp: refusals for 'main' are about the arguments, never authority", async () => {
    for (const tool of clampedTools("main")) {
      const body = parse(await tool.execute("t", {}));
      expect(body.error, tool.name).not.toBe("not_owner");
    }
  });

  it("tool_list is readable by a jailed caller and never leaks a secret value", async () => {
    setCatalogue([
      definition("sandbox_ticket_lookup", {
        impl: {
          kind: "http",
          method: "GET",
          url: "https://api.example.test/tickets",
          headers: { Authorization: "Bearer {{secret:acme_key}}" },
        },
      } as Partial<DynamicToolDefinition>),
    ]);
    const body = parse(await (createToolListTool() as unknown as ToolLike).execute("t", {}));
    const rows = body.tools as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    // Secret NAMES are reported so main can see what still needs registering;
    // no header, URL or value is projected into the row.
    expect(rows[0].referencedSecrets).toEqual(["acme_key"]);
    expect(JSON.stringify(rows[0])).not.toContain("Bearer");
    expect(Object.keys(rows[0]).sort()).toEqual([
      "availableToAgents",
      "availableToGroups",
      "createdAt",
      "createdBy",
      "description",
      "implKind",
      "label",
      "name",
      "referencedSecrets",
      "retiredAt",
      "verification",
      "version",
    ]);
  });

  it("tool_list's includeRetired flag is inert -- the catalogue never holds a retired tool", async () => {
    setCatalogue([
      definition("sandbox_live_tool"),
      definition("sandbox_gone_tool", { retiredAt: "2026-07-03T00:00:00Z" }),
      definition("sandbox_legacy_tool", { verification: undefined }),
    ]);
    const names = async (includeRetired: boolean) => {
      const listed = parse(
        await (createToolListTool() as unknown as ToolLike).execute("t", { includeRetired }),
      );
      return (listed.tools as Array<{ name: string }>).map((t) => t.name).sort();
    };
    // `setCatalogue` drops retired definitions on the way in, so the flag has
    // nothing to reveal: retired tools are recovered from disk (tool_reachable,
    // the executor's retired check), never from this list.
    expect(await names(false)).toEqual(["sandbox_legacy_tool", "sandbox_live_tool"]);
    expect(await names(true)).toEqual(["sandbox_legacy_tool", "sandbox_live_tool"]);
  });

  it("tool_list reports a grandfathered definition as null verification, not pending", async () => {
    setCatalogue([
      definition("sandbox_legacy_tool", { verification: undefined }),
      definition("sandbox_new_tool"),
    ]);
    const listed = parse(await (createToolListTool() as unknown as ToolLike).execute("t", {}));
    const rows = listed.tools as Array<Record<string, unknown>>;
    // A definition predating mandatory verification reports null, not pending:
    // it is grandfathered, and that difference is exactly what the executor's
    // jailed-caller gate reads.
    expect(rows.find((t) => t.name === "sandbox_legacy_tool")?.verification).toBeNull();
    expect(rows.find((t) => t.name === "sandbox_new_tool")?.verification).toEqual({
      status: "verified",
      testedAt: "2026-07-02T00:00:00Z",
      mode: "live",
      by: "main",
    });
  });
});
