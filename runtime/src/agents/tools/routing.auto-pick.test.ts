/**
 * The routing tool writes an Auto pick (`{ auto: true }`, with listed models
 * when given) on the default, an agent's route and a rule, and refuses it on
 * one chat, which starts on Auto from the picker instead. The loopback gateway
 * is faked; the router's answer is pinned in routing/router.auto-pick.test.ts.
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
  if (method === "models.list") {
    // The listed model runs by itself, so an Auto pick may hold it (routing.billing-order.test.ts: one that does not).
    return { models: [{ provider: "<provider>", id: "<model>", connected: true, decidedBy: "nothing" }] };
  }
  return {};
});

// Auto has a chat model used automatically to choose from (auto-model/available.ts).
vi.mock("../auto-model/available.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-model/available.js")>()),
  autoHasRoutableChoice: () => true,
}));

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

describe("an Auto pick", () => {
  it("writes the default, an agent's route and a rule as an Auto pick, keeping listed models", async () => {
    expect(await run({ action: "set_default", auto: true })).toMatchObject({
      status: "ok",
      defaultAuto: true,
      models: [],
    });
    expect(
      await run({ action: "set_agent", agentId: "coder", auto: true, models: ["<provider>/<model>"] }),
    ).toMatchObject({
      status: "ok",
      auto: true,
    });
    expect(await run({ action: "set_rule", ruleId: "phone", when: VOICE, auto: true })).toMatchObject({
      status: "ok",
      auto: true,
    });
    expect(store.table).toEqual({
      default: { auto: true },
      rules: [
        {
          id: "agent-coder",
          when: [{ provider: "agent", value: "coder" }],
          use: { auto: true, models: ["<provider>/<model>"] },
        },
        { id: "phone", when: VOICE, use: { auto: true } },
      ],
    });
  });

  it("says what an Auto pick does and that it needs a decision model", async () => {
    const note = String((await run({ action: "set_default", auto: true })).note);
    expect(note).toContain("decision model");
    expect(note).toContain("once");
  });

  it("refuses an Auto pick beside a need, and on one chat, writing nothing", async () => {
    expect(await run({ action: "set_rule", ruleId: "phone", when: VOICE, auto: true, need: "fast" })).toMatchObject({
      status: "error",
      error: "invalid_params",
    });
    expect(await run({ action: "set_chat", auto: true })).toMatchObject({ status: "error", error: "invalid_params" });
    expect(store.writes).toEqual([]);
    expect(loopbackRequest).not.toHaveBeenCalledWith("routing.session.set", expect.anything());
  });
});

describe("the operator's note for Auto", () => {
  it("saves the note trimmed, keeping the rest of the table, and clears it when empty", async () => {
    store.table = { default: { auto: true } };
    expect(await run({ action: "set_auto_note", note: "  Prefer Claude  " })).toMatchObject({
      status: "ok",
      autoNote: "Prefer Claude",
    });
    expect(store.table).toEqual({ default: { auto: true }, autoNote: "Prefer Claude" });
    expect(await run({ action: "set_auto_note", note: "" })).toMatchObject({ status: "ok", autoNote: null });
    expect(store.table).toEqual({ default: { auto: true } });
  });

  it("refuses a note that is too long, or none at all, writing nothing", async () => {
    expect(await run({ action: "set_auto_note", note: "x".repeat(501) })).toMatchObject({
      status: "error",
      error: "invalid_params",
    });
    expect(await run({ action: "set_auto_note" })).toMatchObject({ status: "error", error: "invalid_params" });
    expect(store.writes).toEqual([]);
  });
});
