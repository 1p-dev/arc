/**
 * The routing tool writes a route by need (`{ need: "fast" | "cheap" }`)
 * wherever it writes a chain of models, and simulates a job's need. The
 * loopback gateway is faked, so these pin what the tool writes and asks; the
 * router's answer to a need ref is pinned in routing/router.need.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ table: {} as Record<string, unknown>, writes: [] as Record<string, unknown>[] }));

const loopbackRequest = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
  if (method === "routing.get") {
    return { table: structuredClone(store.table) };
  }
  if (method === "routing.set") {
    store.table = structuredClone(params.table as Record<string, unknown>);
    store.writes.push(store.table);
    return { diagnostics: [] };
  }
  return {};
});

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({ request: (method: string, params: Record<string, unknown>) => loopbackRequest(method, params) }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

const { createRoutingTool } = await import("./routing.js");

type ToolResult = Record<string, unknown>;

function run(params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createRoutingTool({ sessionKey: "agent:main:chat-1" }).execute as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<ToolResult>
  )("call", params);
}

const VOICE = [{ provider: "surface", value: "voice" }];

beforeEach(() => {
  loopbackRequest.mockClear();
  store.table = {};
  store.writes = [];
});

describe("routing by need", () => {
  it("writes a rule, an agent's rule and the default as a need", async () => {
    expect(await run({ action: "set_rule", ruleId: "phone", when: VOICE, need: "fast" })).toMatchObject({
      status: "ok",
      need: "fast",
    });
    expect(await run({ action: "set_agent", agentId: "helper", need: "cheap" })).toMatchObject({
      status: "ok",
      need: "cheap",
    });
    expect(await run({ action: "set_default", need: "cheap" })).toMatchObject({ status: "ok", defaultNeed: "cheap" });
    expect(store.table).toEqual({
      rules: [
        { id: "phone", when: VOICE, use: { need: "fast" } },
        { id: "agent-helper", when: [{ provider: "agent", value: "helper" }], use: { need: "cheap" } },
      ],
      default: { need: "cheap" },
    });
  });

  it("sets this chat's route to a need", async () => {
    const result = await run({ action: "set_chat", need: "fast" });
    expect(result).toMatchObject({ status: "ok", need: "fast" });
    expect(loopbackRequest).toHaveBeenCalledWith("routing.session.set", {
      sessionKey: "agent:main:chat-1",
      use: { need: "fast" },
    });
  });

  it("says a need route names no model and how to see its answer", async () => {
    const result = await run({ action: "set_default", need: "fast" });
    expect(String(result.note)).toContain("names no model");
    expect(String(result.note)).toContain("need:'fast'");
  });

  it("refuses models and a need together, and a need it does not rank, writing nothing", async () => {
    for (const params of [
      { action: "set_rule", ruleId: "phone", when: VOICE, need: "fast", models: ["<provider>/<model>"] },
      { action: "set_default", need: "default" },
      { action: "set_chat", need: "quick" },
    ]) {
      expect(await run(params)).toMatchObject({ status: "error", error: "invalid_params" });
    }
    expect(store.writes).toEqual([]);
    expect(loopbackRequest).not.toHaveBeenCalledWith("routing.session.set", expect.anything());
  });

  it("still writes a chain of models as before", async () => {
    await run({ action: "set_rule", ruleId: "phone", when: VOICE, models: ["<provider>/<model>"] });
    expect(store.table).toEqual({ rules: [{ id: "phone", when: VOICE, use: { models: ["<provider>/<model>"] } }] });
  });

  it("simulates a job's need", async () => {
    await run({ action: "simulate", surface: "fold", need: "cheap" });
    expect(loopbackRequest).toHaveBeenCalledWith("routing.test", { context: { surface: "fold", need: "cheap" } });
    expect(await run({ action: "simulate", need: "quick" })).toMatchObject({ status: "error" });
  });
});
