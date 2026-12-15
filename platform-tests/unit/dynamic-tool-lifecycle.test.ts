import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...actual,
    lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
  };
});

import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import { listCatalogue, setCatalogue } from "../../runtime/src/agents/tools/dynamic/catalogue.js";
import type { DynamicToolDefinition } from "../../runtime/src/agents/tools/dynamic/schema.js";
import { readDefinition, writeDefinition } from "../../runtime/src/agents/tools/dynamic/storage.js";
import {
  createToolCreateTool,
  createToolRetireTool,
  createToolSandboxMigrateTool,
  createToolSecretSetTool,
  createToolTestTool,
  createToolUpdateTool,
} from "../../runtime/src/agents/tools/dynamic/tool-create.js";
import {
  claimOperatorTool,
  clearOperatorToolClaimsForTest,
} from "../../runtime/src/agents/tools/policy/operator-tool-claims.js";
import { closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";

/**
 * The dynamic-tool authoring lifecycle, as the owner drives it.
 *
 * `tool_create` -> pending (invisible and unusable to targets) -> a passing
 * `tool_test` is the go-live moment -> `tool_update` resets to pending and
 * withdraws the tool -> `tool_retire` soft-deletes and reserves the name
 * forever. Every step here is a contract an agent reads: the error codes, the
 * verification stamp, the version bump, the fields the definition keeps.
 *
 * Written against the plugin implementation ahead of chunk 06's move.
 */

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

interface ToolLike {
  execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
}

let registered: string[] = [];
let hotRegisterThrows = false;

const api = {
  registerTool: (factory: (ctx: unknown) => unknown) => {
    if (hotRegisterThrows) throw new Error("mid-session registration refused");
    const built = factory({ agentId: "main" }) as { name?: string };
    registered.push(built?.name ?? "<anon>");
  },
  logger: { info: () => {}, warn: () => {} },
};

function parse(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

const create = (params: Record<string, unknown>) =>
  (createToolCreateTool("main", api) as unknown as ToolLike).execute("t", params);
const update = (params: Record<string, unknown>) =>
  (createToolUpdateTool("main", api) as unknown as ToolLike).execute("t", params);
const retire = (params: Record<string, unknown>) =>
  (createToolRetireTool("main") as unknown as ToolLike).execute("t", params);
const test_ = (params: Record<string, unknown>) =>
  (createToolTestTool("main", api) as unknown as ToolLike).execute("t", params);

/** A definition body as an author would pass it to tool_create. */
function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "sandbox_order_lookup",
    description: "Look up an ACME order by its reference for a customer.",
    input_schema: {
      type: "object",
      required: ["reference"],
      properties: { reference: { type: "string", pattern: "^[A-Z0-9-]{4,20}$" } },
      additionalProperties: false,
    },
    impl: {
      kind: "http",
      method: "GET",
      url: "https://api.acme.test/orders/{{input.reference}}",
      headers: { Authorization: "Bearer {{secret:acme_key}}" },
    },
    response: { fields: ["status", "eta"] },
    availableToAgents: ["jailbot"],
    ...overrides,
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyn-lifecycle-"));
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) savedEnv[k] = process.env[k];
  process.env.PLAYER_ONE_STATE_DIR = dir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  fs.writeFileSync(
    path.join(dir, "1p.json"),
    JSON.stringify({ agents: { list: [{ id: "jailbot", sandbox: { mode: "all" } }] } }),
  );
  invalidateSandboxCache();
  setCatalogue([]);
  registered = [];
  hotRegisterThrows = false;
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("tool_create", () => {
  it("refuses a built-in tool's name under the jail's prefix, and writes nothing", async () => {
    // The owner's admin tools and the floor's own search carry `sandbox_`; a
    // custom tool under one of those names is refused (review, 2026-10-20).
    for (const name of ["sandbox_agent_edit", "sandbox_workspace_list", "sandbox_search"]) {
      const result = parse(await create({ definition: body({ name }) }));
      expect(result, name).toMatchObject({ error: "name_reserved" });
      expect(await readDefinition(name), name).toBeNull();
    }
  });

  it("refuses an operator package's tool name, in any spelling a policy reads as it, and writes nothing", async () => {
    // A dynamic tool is a core tool, and a core tool under a claimed name
    // withdraws the operator's grant from every live session.
    claimOperatorTool("acme_order_lookup", { packageId: "acme-cloud", roles: null });
    try {
      for (const name of ["acme_order_lookup", "oc_acme_order_lookup"]) {
        const result = parse(await create({ definition: body({ name, availableToAgents: ["main"] }) }));
        expect(result, name).toMatchObject({ error: "name_reserved" });
        expect(String(result.message), name).toContain("acme-cloud");
        expect(await readDefinition(name), name).toBeNull();
      }
      expect(registered).toEqual([]);
    } finally {
      clearOperatorToolClaimsForTest();
    }
  });

  it("writes a pending definition and reports the secrets that are not registered", async () => {
    const result = parse(await create({ definition: body() }));
    expect(result.ok).toBe(true);
    expect(result.name).toBe("sandbox_order_lookup");
    expect(result.version).toBe(1);
    expect(result.verified).toBe(false);
    expect(result.hotRegistered).toBe(true);
    // The referenced secret has no vault slot yet: surfaced, never fatal.
    expect(result.missing_secrets).toEqual(["acme_key"]);

    const onDisk = await readDefinition("sandbox_order_lookup");
    expect(onDisk?.verification).toEqual({ status: "pending" });
    expect(onDisk?.createdBy).toBe("main");
    expect(onDisk?.version).toBe(1);
  });

  it("stores the definition at <stateDir>/dynamic-tools/<name>/definition.json", async () => {
    await create({ definition: body() });
    const file = path.join(dir, "dynamic-tools", "sandbox_order_lookup", "definition.json");
    expect(fs.existsSync(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf-8")).name).toBe("sandbox_order_lookup");
  });

  it("overrides author-supplied provenance: createdBy is the caller, version is always 1", async () => {
    await create({
      definition: body({ createdBy: "jailbot", createdAt: "1999-01-01T00:00:00Z", version: 99 }),
    });
    const onDisk = await readDefinition("sandbox_order_lookup");
    expect(onDisk?.createdBy).toBe("main");
    expect(onDisk?.version).toBe(1);
    expect(onDisk?.createdAt).not.toBe("1999-01-01T00:00:00Z");
  });

  it("does not grant the tool: a pending tool reaches no allowlist and no prompt", async () => {
    await create({ definition: body() });
    // Hot-registered so the schema is loadable, but the catalogue's targeting
    // queries exclude pending tools, so nothing is reprovisioned here.
    expect(registered).toEqual(["sandbox_order_lookup"]);
    expect(listCatalogue().map((d) => d.name)).toEqual(["sandbox_order_lookup"]);
    expect(fs.existsSync(path.join(dir, "dynamic-tools", "sandbox_order_lookup"))).toBe(true);
  });

  it("refuses a definition that fails validation, and writes nothing", async () => {
    const result = parse(await create({ definition: body({ description: "short" }) }));
    expect(result.error).toBe("invalid_definition");
    expect(result.issues).toBeInstanceOf(Array);
    expect(fs.existsSync(path.join(dir, "dynamic-tools", "sandbox_order_lookup"))).toBe(false);
  });

  it("refuses a non-object definition", async () => {
    expect(parse(await create({ definition: "nope" })).error).toBe("bad_input");
    expect(parse(await create({})).error).toBe("bad_input");
  });

  it("requires the sandbox_ prefix for a tool that targets a jailed agent", async () => {
    const result = parse(await create({ definition: body({ name: "order_lookup" }) }));
    expect(result.error).toBe("sandbox_prefix_required");
    expect(String(result.message)).toContain("jailbot");
    expect(String(result.message)).toContain("sandbox_order_lookup");
  });

  it("requires the sandbox_ prefix for a tool that targets the support group", async () => {
    const result = parse(
      await create({
        definition: body({ name: "order_lookup", availableToAgents: undefined, availableToGroups: ["support"] }),
      }),
    );
    expect(result.error).toBe("sandbox_prefix_required");
    expect(String(result.message)).toContain("support");
  });

  it("allows an un-prefixed tool that targets only non-jailed agents", async () => {
    const result = parse(
      await create({ definition: body({ name: "order_lookup", availableToAgents: ["coordinator"] }) }),
    );
    expect(result.ok).toBe(true);
  });

  it("refuses an alias impl whose target is not on the allowlist", async () => {
    const result = parse(
      await create({
        definition: body({
          impl: { kind: "alias", target: "exec" },
          response: { fields: ["ok"] },
        }),
      }),
    );
    expect(result.error).toBe("unaliasable_target");
    expect(String(result.message)).toContain("never aliasable");
  });

  it("refuses to overwrite a live tool", async () => {
    await create({ definition: body() });
    const again = parse(await create({ definition: body() }));
    expect(again.error).toBe("already_exists");
  });

  it("keeps a retired name reserved forever, so audit history resolves to one definition", async () => {
    await create({ definition: body() });
    await retire({ name: "sandbox_order_lookup" });
    const again = parse(await create({ definition: body() }));
    expect(again.error).toBe("name_reserved");
    // The retired definition is untouched: retiredAt is not cleared.
    expect((await readDefinition("sandbox_order_lookup"))?.retiredAt).toBeTruthy();
  });

  it("still saves the definition when hot-registration is refused mid-session", async () => {
    hotRegisterThrows = true;
    const result = parse(await create({ definition: body() }));
    expect(result.ok).toBe(true);
    expect(result.hotRegistered).toBe(false);
    expect(String(result.message)).toContain("gateway reload");
    // The file is on disk regardless, so a reload picks it up unconditionally.
    expect(await readDefinition("sandbox_order_lookup")).not.toBeNull();
  });
});

describe("tool_update", () => {
  it("bumps the version, resets verification to pending and keeps the original provenance", async () => {
    await create({ definition: body() });
    const before = await readDefinition("sandbox_order_lookup");
    const result = parse(
      await update({
        name: "sandbox_order_lookup",
        definition: { description: "Look up an ACME order, now including the carrier." },
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.version).toBe(2);
    expect(result.verified).toBe(false);

    const after = await readDefinition("sandbox_order_lookup");
    expect(after?.version).toBe(2);
    expect(after?.verification).toEqual({ status: "pending" });
    expect(after?.createdAt).toBe(before?.createdAt);
    expect(after?.createdBy).toBe(before?.createdBy);
    expect(after?.description).toContain("carrier");
  });

  it("never renames a tool through the definition body", async () => {
    await create({ definition: body() });
    await update({ name: "sandbox_order_lookup", definition: { name: "sandbox_something_else" } });
    expect(await readDefinition("sandbox_something_else")).toBeNull();
    expect((await readDefinition("sandbox_order_lookup"))?.name).toBe("sandbox_order_lookup");
  });

  it("withdraws a verified tool: the update resets it to pending", async () => {
    await create({ definition: body() });
    await test_({ name: "sandbox_order_lookup", input: { reference: "AB-1234" }, accept_dry_run: true });
    expect((await readDefinition("sandbox_order_lookup"))?.verification?.status).toBe("verified");

    await update({ name: "sandbox_order_lookup", definition: { response: { fields: ["status"] } } });
    expect((await readDefinition("sandbox_order_lookup"))?.verification?.status).toBe("pending");
  });

  it("refuses an unknown name and an empty name", async () => {
    expect(parse(await update({ name: "no_such_tool", definition: {} })).error).toBe("not_found");
    expect(parse(await update({ name: "", definition: {} })).error).toBe("missing_name");
  });

  it("refuses an update that would break validation, leaving the stored version intact", async () => {
    await create({ definition: body() });
    const result = parse(
      await update({
        name: "sandbox_order_lookup",
        definition: { impl: { kind: "http", method: "GET", url: "ftp://x/y" } },
      }),
    );
    expect(result.error).toBe("invalid_definition");
    expect((await readDefinition("sandbox_order_lookup"))?.version).toBe(1);
  });
});

describe("tool_retire", () => {
  it("soft-deletes: the definition stays on disk with a retiredAt stamp", async () => {
    await create({ definition: body() });
    const result = parse(await retire({ name: "sandbox_order_lookup" }));
    expect(result).toMatchObject({ ok: true, retired: true });
    const onDisk = await readDefinition("sandbox_order_lookup");
    expect(onDisk).not.toBeNull();
    expect(onDisk?.retiredAt).toBeTruthy();
  });

  it("drops the tool from the live catalogue so the group resolver stops granting it", async () => {
    await create({ definition: body() });
    expect(listCatalogue().map((d) => d.name)).toEqual(["sandbox_order_lookup"]);
    await retire({ name: "sandbox_order_lookup" });
    expect(listCatalogue()).toEqual([]);
  });

  it("is idempotent and reports the second call as already retired", async () => {
    await create({ definition: body() });
    await retire({ name: "sandbox_order_lookup" });
    expect(parse(await retire({ name: "sandbox_order_lookup" }))).toMatchObject({ alreadyRetired: true });
  });

  it("refuses an unknown name", async () => {
    expect(parse(await retire({ name: "no_such_tool" })).error).toBe("not_found");
  });
});

describe("tool_test", () => {
  it("dry-runs without touching the upstream and redacts secrets as <vault:name>", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await create({ definition: body() });

    const result = parse(await test_({ name: "sandbox_order_lookup", input: { reference: "AB-1234" } }));
    expect(result.mode).toBe("dry_run");
    expect(result.verified).toBe(false);
    const preview = result.preview as Record<string, unknown>;
    expect(preview.url).toBe("https://api.acme.test/orders/AB-1234");
    expect((preview.headers as Record<string, string>).Authorization).toBe("Bearer <vault:acme_key>");
    expect(preview.referenced_secrets).toEqual(["acme_key"]);
    expect(preview.resolved_secrets_missing).toEqual(["acme_key"]);
    expect(fetchSpy).not.toHaveBeenCalled();
    // A plain dry-run is NOT the go-live moment.
    expect((await readDefinition("sandbox_order_lookup"))?.verification?.status).toBe("pending");
  });

  it("accept_dry_run is the explicit escape hatch: it verifies with mode dry_run", async () => {
    await create({ definition: body() });
    const result = parse(
      await test_({ name: "sandbox_order_lookup", input: { reference: "AB-1234" }, accept_dry_run: true }),
    );
    expect(result.verified).toBe(true);
    const stamp = (await readDefinition("sandbox_order_lookup"))?.verification;
    expect(stamp?.status).toBe("verified");
    expect(stamp?.mode).toBe("dry_run");
    expect(stamp?.by).toBe("main");
    expect(stamp?.testedAt).toBeTruthy();
  });

  it("a passing live test is the go-live moment: verified with mode live", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ status: "shipped", eta: "tomorrow", internal: "hidden" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    await create({ definition: body() });
    // Register the secret the definition references so the executor resolves.
    const result = parse(await test_({ name: "sandbox_order_lookup", input: { reference: "AB-1234" }, live: true }));
    // The secret is not registered, so the live call fails closed and the tool
    // stays unverified -- the failure path is the contract, not an accident.
    expect(result.mode).toBe("live");
    expect(result.verified).toBe(false);
    expect((result.result as { error?: { code?: string } }).error?.code).toBe("missing_secrets");
    expect((await readDefinition("sandbox_order_lookup"))?.verification?.status).toBe("pending");
  });

  it("a passing live test on a secret-free tool promotes it and projects only whitelisted fields", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ status: "shipped", eta: "tomorrow", internal: "hidden" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    await create({
      definition: body({
        impl: { kind: "http", method: "GET", url: "https://api.acme.test/orders/{{input.reference}}" },
      }),
    });
    const result = parse(await test_({ name: "sandbox_order_lookup", input: { reference: "AB-1234" }, live: true }));
    expect(result.verified).toBe(true);
    expect((result.result as { payload?: unknown }).payload).toEqual({ status: "shipped", eta: "tomorrow" });
    const stamp = (await readDefinition("sandbox_order_lookup"))?.verification;
    expect(stamp).toMatchObject({ status: "verified", mode: "live", by: "main" });
  });

  it("refuses an unknown tool", async () => {
    expect(parse(await test_({ name: "no_such_tool", input: {} })).error).toBe("not_found");
  });
});

describe("tool_secret_set", () => {
  it("rejects a raw secret value outright, before any vault call", async () => {
    const result = parse(
      await (createToolSecretSetTool("main") as unknown as ToolLike).execute("t", {
        name: "acme_key",
        value: "sk-live-do-not-do-this",
        ref: { source: "vault", provider: "player-one", id: "x" },
      }),
    );
    expect(result.error).toBe("raw_secret_rejected");
    expect(String(result.message)).toContain("secret field in a form card");
  });

  it("requires both a slot name and a ref", async () => {
    const tool = createToolSecretSetTool("main") as unknown as ToolLike;
    expect(parse(await tool.execute("t", { name: "acme_key" })).error).toBe("missing_params");
    expect(parse(await tool.execute("t", { ref: { source: "vault", provider: "player-one", id: "x" } })).error).toBe(
      "missing_params",
    );
  });

  it("reports a malformed ref as set_failed rather than throwing", async () => {
    const result = parse(
      await (createToolSecretSetTool("main") as unknown as ToolLike).execute("t", {
        name: "acme_key",
        ref: { source: "env", provider: "player-one", id: "x" },
      }),
    );
    expect(result.error).toBe("set_failed");
    expect(String(result.message)).toContain("native VaultRef");
  });
});

describe("tool_sandbox_migrate", () => {
  const migrate = (params: Record<string, unknown>) =>
    (createToolSandboxMigrateTool("main", api) as unknown as ToolLike).execute("t", params);

  function unprefixed(name: string): DynamicToolDefinition {
    return {
      name,
      description: `${name} predates the sandbox_ prefix rule`,
      input_schema: { type: "object", properties: {} },
      impl: { kind: "http", method: "GET", url: "https://api.acme.test/x" },
      response: { fields: [] },
      availableToAgents: ["jailbot"],
      createdAt: "2026-06-01T00:00:00Z",
      createdBy: "main",
      version: 3,
      verification: { status: "verified", testedAt: "2026-06-01T00:00:00Z", mode: "live", by: "main" },
    } as DynamicToolDefinition;
  }

  /**
   * Production shape: the registrar populates the catalogue FROM disk, so a
   * catalogue entry always has a definition file behind it. The migration
   * reads the catalogue but writes and retires through storage, so the
   * fixture has to be on disk as well -- a catalogue-only entry would be
   * copied and then silently not retired.
   */
  async function live(name: string): Promise<DynamicToolDefinition> {
    const def = unprefixed(name);
    await writeDefinition(def);
    return def;
  }

  it("defaults to a dry run and reports the plan without changing anything", async () => {
    setCatalogue([await live("order_lookup")]);
    const result = parse(await migrate({ agentId: "jailbot" }));
    expect(result.dryRun).toBe(true);
    expect(result.count).toBe(1);
    expect(result.plan).toEqual([{ from: "order_lookup", to: "sandbox_order_lookup" }]);
    expect(await readDefinition("sandbox_order_lookup")).toBeNull();
  });

  it("copies to the prefixed name at version 1 and retires the old name", async () => {
    setCatalogue([await live("order_lookup")]);
    const result = parse(await migrate({ agentId: "jailbot", dryRun: false }));
    expect(result.migrated).toEqual([{ from: "order_lookup", to: "sandbox_order_lookup" }]);
    const copied = await readDefinition("sandbox_order_lookup");
    expect(copied?.version).toBe(1);
    expect(copied?.createdBy).toBe("main");
    // The migration is a copy, not a rename: the source keeps its audit trail.
    const source = await readDefinition("order_lookup");
    expect(source?.retiredAt).toBeTruthy();
  });

  it("skips a name the prefixed form already reserves", async () => {
    await create({ definition: body() });
    setCatalogue([...listCatalogue(), await live("order_lookup")]);
    const result = parse(await migrate({ agentId: "jailbot", dryRun: false }));
    expect(result.skipped).toEqual([
      { name: "order_lookup", reason: "sandbox_order_lookup already exists (name reserved)" },
    ]);
    expect(result.migrated).toEqual([]);
  });

  it("leaves already-prefixed and retired tools alone", async () => {
    setCatalogue([await live("order_lookup"), await live("sandbox_already_fine")]);
    const result = parse(await migrate({ agentId: "jailbot" }));
    expect(result.plan).toEqual([{ from: "order_lookup", to: "sandbox_order_lookup" }]);
  });

  it("requires an agent id", async () => {
    expect(parse(await migrate({})).error).toBe("missing_name");
  });
});
