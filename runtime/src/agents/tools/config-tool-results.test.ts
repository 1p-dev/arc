import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CONFIG_READ_WHOLE_MAX_CHARS, configWriteToolResult } from "./config-tool-results.js";

/**
 * A config read or write never puts the whole config into the calling chat (Frank, 25 Nov 2026: one config.patch
 * result carried ~115k tokens of it). A write answers with what changed, the new hash and the restart; a read answers
 * whole while small, and as an outline of keys, sizes and agent ids when not.
 */

/** A config the size of a busy instance's: many agents, each with a long tool list. */
function bigConfig() {
  const tools = Array.from({ length: 120 }, (_, i) => `tool_${i}_with_a_long_enough_name`);
  return {
    logging: { level: "info" },
    agents: {
      defaults: { model: "m" },
      list: Array.from({ length: 40 }, (_, i) => ({ id: `agent-${i}`, tools: { allow: tools } })),
    },
  };
}

const SENTINEL = "tool_7_with_a_long_enough_name";

const callGatewayTool = vi.fn();
let tool: ReturnType<(typeof import("./gateway-tool.js"))["createGatewayTool"]>;

beforeAll(async () => {
  vi.resetModules();
  vi.doMock("./gateway.js", () => ({ callGatewayTool, readGatewayCallOptions: vi.fn(() => ({})) }));
  const { createGatewayTool } = await import("./gateway-tool.js");
  tool = createGatewayTool({ config: { commands: { restart: true } } });
});

afterAll(() => {
  vi.doUnmock("./gateway.js");
  vi.resetModules();
});

const text = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.find((block) => block.type === "text")?.text ?? "";

describe("a config write's tool result", () => {
  const answer = {
    ok: true,
    path: "/state/1p.json",
    config: bigConfig(),
    changes: [{ path: "logging.level", kind: "changed", before: "info", after: "debug" }],
    changeCount: 1,
    truncated: false,
    hash: "hash-2",
    restart: {
      ok: true,
      pid: 1,
      signal: "SIGUSR1",
      delayMs: 2000,
      mode: "emit",
      coalesced: false,
      cooldownMsApplied: 0,
    },
    sentinel: { path: "/state/restart.json", payload: { note: "n" } },
  };

  it("is what changed, the new hash and whether a restart is scheduled, and never the config", async () => {
    for (const action of ["config.patch", "config.apply"] as const) {
      callGatewayTool.mockReset();
      callGatewayTool.mockImplementation(async (method: string) =>
        method === "config.get" ? { hash: "hash-1" } : answer,
      );
      const result = await tool.execute("call", { action, raw: '{ logging: { level: "debug" } }' });
      expect(result.details, action).toEqual({
        ok: true,
        result: {
          ok: true,
          changes: answer.changes,
          changeCount: 1,
          hash: "hash-2",
          restart: { scheduled: true, delayMs: 2000 },
        },
      });
      expect(text(result), action).not.toContain(SENTINEL);
      expect(text(result).length, action).toBeLessThan(1000);
    }
  });

  it("says a live change and a no-op schedule no restart", () => {
    expect(configWriteToolResult({ restart: { scheduled: false, hot: true, reasons: ["models"] } }).restart).toEqual({
      scheduled: false,
      hot: true,
      reasons: ["models"],
    });
    expect(configWriteToolResult({ restart: { scheduled: false, noop: true } }).restart).toEqual({
      scheduled: false,
      noop: true,
    });
  });
});

describe("a config read's tool result", () => {
  const snapshot = (config: unknown) => ({
    path: "/state/1p.json",
    exists: true,
    hash: "hash-1",
    valid: true,
    issues: [],
    warnings: [],
    raw: JSON.stringify(config),
    parsed: config,
    resolved: config,
    config,
  });

  it("without a path, returns a small config whole, with its hash and no raw or parsed copy", async () => {
    const small = { logging: { level: "info" } };
    callGatewayTool.mockReset();
    callGatewayTool.mockResolvedValue(snapshot(small));
    const result = await tool.execute("call", { action: "config.get" });
    expect(result.details).toEqual({
      ok: true,
      result: { path: "/state/1p.json", hash: "hash-1", valid: true, config: small },
    });
  });

  it("without a path, outlines a large config: its keys, their sizes and the agents' ids, under the limit", async () => {
    callGatewayTool.mockReset();
    callGatewayTool.mockResolvedValue(snapshot(bigConfig()));
    const result = await tool.execute("call", { action: "config.get" });
    const body = text(result);
    expect(body).not.toContain(SENTINEL);
    expect(body.length).toBeLessThan(CONFIG_READ_WHOLE_MAX_CHARS);
    const read = (result.details as { result: Record<string, unknown> }).result;
    expect(read).toMatchObject({ hash: "hash-1", valid: true, outline: { type: "object" } });
    expect(read).not.toHaveProperty("config");
    const keys = (read.outline as { keys: Record<string, unknown> }).keys;
    expect(Object.keys(keys)).toEqual(["logging", "agents"]);
  });

  it("with a path to a large value, outlines it, naming the entries' ids so the caller can narrow", async () => {
    callGatewayTool.mockReset();
    callGatewayTool.mockResolvedValue(snapshot(bigConfig()));
    const result = await tool.execute("call", { action: "config.get", path: "agents.list" });
    expect(text(result)).not.toContain(SENTINEL);
    const read = (result.details as { result: Record<string, unknown> }).result;
    expect(read).toMatchObject({ path: "agents.list", hash: "hash-1", outline: { type: "array", length: 40 } });
    expect((read.outline as { ids: string[] }).ids.slice(0, 2)).toEqual(["agent-0", "agent-1"]);
  });
});
