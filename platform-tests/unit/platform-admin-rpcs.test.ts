/**
 * Chunk 14 (site admin / platform) pin: `gateway.restart` and the five
 * `agent-tags.*` runtime methods, at the RPC boundary. Written against the
 * plugin implementation (`plugin/src/rpc/admin.ts`) and repointed, unchanged,
 * at the two core handler maps it became: `gateway.restart` joined
 * `systemHandlers` beside the other `runtime.*` control verbs, and the tag
 * methods became `server-methods/agent-tags.ts`.
 *
 * These six had no test of any kind. What is pinned is exactly what a client
 * sees: the response ORDER for the restart (the payload flushes before the
 * config write, which is the whole design -- the process dies moments later),
 * the config mutation it schedules, and for the tag methods the validation
 * strings, the shapes, and the fact that `agent-tags.set` answers with the tags
 * the STORE canonicalised rather than the ones the caller sent.
 *
 * The tag store is driven for real (`runtime/src/agents/tags/store.ts`, chunk
 * 04's, which arrived with no tests of its own) on a temp orchestration DB, so
 * the reserved-System rules are exercised through the RPC that fronts them.
 * Only `mutateConfigFile` is doubled: the restart's whole observable effect is
 * the call it makes.
 */
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const configMocks = vi.hoisted(() => ({ mutateConfigFile: vi.fn() }));

// The handler imports the writer directly now, so the double names the module
// rather than the seam it used to reach it through: a double of a module the
// code no longer calls is inert, and the suite then passes for the wrong reason.
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mutateConfigFile: configMocks.mutateConfigFile,
}));

import { agentTagsHandlers } from "../../runtime/src/gateway/server-methods/agent-tags.js";
import { systemHandlers } from "../../runtime/src/gateway/server-methods/system.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

type Response = { ok: boolean; payload: unknown };

let tmpDir: string;
let methods: Map<string, (request: unknown) => Promise<void>>;
let warnings: string[];

// The plugin registered these six through api.registerGatewayMethod from one
// file; they are two core handler maps now. `systemHandlers` carries other
// methods this pin does not own, so only the moved name is taken from it.
function install() {
  methods = new Map();
  warnings = [];
  const moved = {
    "gateway.restart": systemHandlers["gateway.restart"],
    ...agentTagsHandlers,
  };
  for (const [name, handler] of Object.entries(moved)) {
    methods.set(name, handler as (request: unknown) => Promise<void>);
  }
}

async function call(method: string, params?: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  await methods.get(method)!({
    params,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
    // `api.logger` on the plugin side; the runtime hands the plugin registry
    // this exact logger, so the sink is unchanged.
    context: { logGateway: { warn: (message: string) => warnings.push(message) } },
  } as never);
  if (!response) throw new Error(`${method} did not respond`);
  return response;
}

/** `listTags` only counts an agent that still has a workspace row. */
function giveAgentAWorkspace(agentId: string) {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt, agentId)
       VALUES (?, ?, ?, '', '', 0, ?, ?, ?)`,
    )
    .run(`ws-${agentId}`, agentId, agentId, now, now, agentId);
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "platform-admin-rpc-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "orchestration.db"));
  configMocks.mutateConfigFile.mockReset().mockResolvedValue(undefined);
  install();
});

afterEach(() => {
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("gateway.restart", () => {
  it("answers the client BEFORE it touches the config", async () => {
    vi.useFakeTimers();
    const response = await call("gateway.restart");

    // The response is flushed first on purpose: the config touch kills the
    // process, so a client that waited for the write would see a dropped socket
    // instead of a success.
    expect(response).toEqual({ ok: true, payload: { restarting: true } });
    expect(configMocks.mutateConfigFile).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(configMocks.mutateConfigFile).toHaveBeenCalledTimes(1);
    const [mutate, options] = configMocks.mutateConfigFile.mock.calls[0] as [
      (config: Record<string, any>) => boolean,
      { label: string },
    ];
    expect(options).toEqual({ label: "gateway-restart-touch" });

    // The mutation stamps env.vars, which matches no reload rule, so the
    // watcher falls through to a full restart rather than a hot reload.
    const config: Record<string, any> = {};
    expect(mutate(config)).toBe(true);
    expect(Object.keys(config.env.vars)).toEqual(["PLAYER_ONE_RESTART_AT"]);
    expect(Date.parse(config.env.vars.PLAYER_ONE_RESTART_AT)).not.toBeNaN();
  });

  it("keeps an existing env block and only adds the stamp", async () => {
    vi.useFakeTimers();
    await call("gateway.restart");
    await vi.advanceTimersByTimeAsync(500);
    const mutate = configMocks.mutateConfigFile.mock.calls[0][0] as (
      config: Record<string, any>,
    ) => boolean;
    const config: Record<string, any> = { env: { vars: { EXISTING: "keep" } } };
    mutate(config);
    expect(config.env.vars.EXISTING).toBe("keep");
    expect(config.env.vars.PLAYER_ONE_RESTART_AT).toBeTypeOf("string");
  });

  it("warns instead of throwing when the config touch fails", async () => {
    vi.useFakeTimers();
    configMocks.mutateConfigFile.mockRejectedValue(new Error("disk full"));
    await call("gateway.restart");
    await vi.advanceTimersByTimeAsync(500);
    expect(warnings).toEqual([
      expect.stringContaining("gateway.restart: config touch failed:"),
    ]);
  });
});

describe("agent-tags.list", () => {
  it("returns the seeded layout, counting only agents that still have a workspace", async () => {
    // A fresh store seeds Management/Workers/System, but listTags filters to
    // agents with a workspace row -- a deleted agent must not inflate a count.
    expect(await call("agent-tags.list")).toEqual({ ok: true, payload: { tags: [] } });

    giveAgentAWorkspace("main");
    giveAgentAWorkspace("coordinator");
    giveAgentAWorkspace("general");

    const response = await call("agent-tags.list");
    expect(response.ok).toBe(true);
    expect(response.payload).toEqual({
      tags: [
        { tag: "Management", position: 0, agentCount: 2 },
        { tag: "Workers", position: 1, agentCount: 1 },
        // `coordinator` is a REQUIRED system agent, so the schema's boot repair
        // gives it the reserved System marker on top of its seeded Management
        // tag. The other three System agents have no workspace row here, so
        // they do not count.
        { tag: "System", position: 2, agentCount: 1 },
      ],
    });
  });
});

describe("agent-tags.get", () => {
  it("refuses a missing agentId with a stable string", async () => {
    expect(await call("agent-tags.get", {})).toEqual({
      ok: false,
      payload: { error: "missing agentId", message: "agentId is required." },
    });
    expect(await call("agent-tags.get")).toEqual({
      ok: false,
      payload: { error: "missing agentId", message: "agentId is required." },
    });
  });

  it("echoes the agentId beside its tags", async () => {
    expect(await call("agent-tags.get", { agentId: "main" })).toEqual({
      ok: true,
      payload: { agentId: "main", tags: ["Management"] },
    });
  });

  it("answers an unknown agent with an empty list rather than an error", async () => {
    expect(await call("agent-tags.get", { agentId: "nobody" })).toEqual({
      ok: true,
      payload: { agentId: "nobody", tags: [] },
    });
  });
});

describe("agent-tags.set", () => {
  it("refuses a missing agentId and a non-array tags value with stable strings", async () => {
    expect(await call("agent-tags.set", { tags: [] })).toEqual({
      ok: false,
      payload: { error: "missing agentId", message: "agentId is required." },
    });
    expect(await call("agent-tags.set", { agentId: "main" })).toEqual({
      ok: false,
      payload: { error: "tags must be an array" },
    });
    expect(await call("agent-tags.set", { agentId: "main", tags: "Management" })).toEqual({
      ok: false,
      payload: { error: "tags must be an array" },
    });
  });

  it("answers with the tags the store canonicalised, not the ones sent", async () => {
    // Duplicates collapse case-insensitively, and the LAST spelling wins: the
    // store dedupes through `new Map(...)` keyed on the lowercased tag, so a
    // later entry overwrites an earlier one. Position is the first occurrence's.
    const response = await call("agent-tags.set", {
      agentId: "main",
      tags: ["Ops", " ops ", "Delivery"],
    });
    expect(response).toEqual({ ok: true, payload: { agentId: "main", tags: ["ops", "Delivery"] } });
    // The read is alphabetical, which is a different order from the write.
    expect(await call("agent-tags.get", { agentId: "main" })).toEqual({
      ok: true,
      payload: { agentId: "main", tags: ["Delivery", "ops"] },
    });
  });

  it("turns a store refusal into an ok:false with the store's message", async () => {
    // The reserved System marker drives project membership, so it may not be
    // granted to an ordinary agent...
    expect(await call("agent-tags.set", { agentId: "main", tags: ["System"] })).toEqual({
      ok: false,
      payload: { error: "system_tag_reserved" },
    });
    // ...nor taken away from a required one. The refusal comes BEFORE the
    // auto-append that puts System back for a required agent, so dropping it is
    // an error rather than a silent no-op.
    expect(await call("agent-tags.set", { agentId: "passthrough", tags: ["Workers"] })).toEqual({
      ok: false,
      payload: { error: "system_tag_required" },
    });
    // Keeping it is how a required agent gets a second tag.
    expect(
      await call("agent-tags.set", { agentId: "passthrough", tags: ["Workers", "System"] }),
    ).toEqual({ ok: true, payload: { agentId: "passthrough", tags: ["Workers", "System"] } });
    // ...and the Engram agent refuses every edit.
    expect(await call("agent-tags.set", { agentId: "engram", tags: ["System"] })).toEqual({
      ok: false,
      payload: { error: "protected_system_agent" },
    });
  });
});

describe("agent-tags.reorder", () => {
  it("refuses a non-array with its own string, distinct from set's", async () => {
    expect(await call("agent-tags.reorder", {})).toEqual({
      ok: false,
      payload: { error: "tags must be an ordered array" },
    });
  });

  it("writes the order the list then reports", async () => {
    giveAgentAWorkspace("main");
    giveAgentAWorkspace("general");
    expect(await call("agent-tags.reorder", { tags: ["Workers", "Management"] })).toEqual({
      ok: true,
      payload: { reordered: true },
    });
    const response = await call("agent-tags.list");
    expect((response.payload as { tags: Array<{ tag: string }> }).tags.map((t) => t.tag)).toEqual([
      "Workers",
      "Management",
    ]);
  });
});

describe("agent-tags.bulk", () => {
  it("flattens the store's Map into a plain record", async () => {
    const response = await call("agent-tags.bulk");
    expect(response.ok).toBe(true);
    const { agentTags } = response.payload as { agentTags: Record<string, string[]> };
    // A plain object, not a Map -- the UI reads it straight off the wire.
    expect(Object.getPrototypeOf(agentTags)).toBe(Object.prototype);
    // The seeded layout plus the boot repair's reserved marker on all four
    // required system agents.
    expect(agentTags).toEqual({
      main: ["Management"],
      coordinator: ["Management", "System"],
      general: ["Workers"],
      passthrough: ["System"],
      "flowdown-compiler": ["System"],
      engram: ["System"],
    });
  });
});
