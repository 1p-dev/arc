import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  registerRunModelSwitch,
  resetRunModelSwitchHandlersForTests,
} from "../pi-embedded-runner/run/model-switch-seam.js";

const loopbackRequest = vi.fn(async (method: string, _params: Record<string, unknown>) => {
  if (method === "sessions.patch") {
    return { resolved: { modelProvider: "player-one-dev-fake", model: "echo-128k" } };
  }
  if (method === "models.list") {
    return { models: [{ id: "echo-128k", provider: "player-one-dev-fake", contextWindow: 128_000 }] };
  }
  if (method === "routing.get") {
    return { unavailable: [] };
  }
  if (method === "config.get") {
    return { hash: "h", config: { agents: { defaults: {} } } };
  }
  return {};
});

vi.mock("../../gateway/loopback/client.js", () => ({
  // Enumerated, not spread: the real module's graph reaches the session tools
  // and is not worth loading to answer four fake requests.
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({ request: (method: string, params: Record<string, unknown>) => loopbackRequest(method, params) }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({
    agents: { list: [{ id: "main", default: true }, { id: "researcher" }] },
  }),
}));

vi.mock("../../sessions/context-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/context-usage.js")>()),
  getSessionContextUsage: async () => ({
    modelProvider: "player-one-dev-fake",
    model: "echo-64k",
    effective: 1_000,
  }),
}));

const { createModelsTool } = await import("./models.js");
const { setModelSwitch } = await import("../routing/store.js");

/**
 * The next `sessions.patch` answers with `answer`. A switch to a named model reads the catalogue first (to judge it
 * against routing), so a once-only mock would be spent on that read.
 */
function answerNextPatch(answer: () => Promise<unknown>): void {
  const usual = loopbackRequest.getMockImplementation();
  let spent = false;
  loopbackRequest.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "sessions.patch" && !spent) {
      spent = true;
      return (await answer()) as never;
    }
    return usual ? await usual(method, params) : {};
  });
}

type ToolResult = Record<string, unknown>;

function run(sessionKey: string, params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createModelsTool({ sessionKey }).execute as (
      id: string,
      params: Record<string, unknown>,
      ctx?: unknown,
    ) => Promise<ToolResult>
  )("call", params);
}

const WORKER = "agent:researcher:main";

/**
 * The agent's own switch takes effect inside the running turn when that turn
 * can take it (private-repo/1p/tasks/model-switch-mid-turn.md): the tool
 * saves the switch, offers it to the live run, and says which happened.
 */
describe("models switch, mid-turn", () => {
  // The dev fake is never used by itself (canon/fixture-providers.ts), and an agent's own switch to a model outside
  // routing is the gate's to refuse: the operator allows the fake's model, as they turn one on.
  beforeEach(() => {
    setModelSwitch("chat", "player-one-dev-fake/echo-128k", "always");
  });

  afterEach(() => {
    resetRunModelSwitchHandlersForTests();
    setModelSwitch("chat", "player-one-dev-fake/echo-128k", null);
  });

  it("hands the resolved model to the live run and says the switch applies now", async () => {
    const handler = vi.fn(() => ({ accepted: true as const }));
    registerRunModelSwitch([WORKER], handler);

    const result = await run(WORKER, { action: "switch", model: "player-one-dev-fake/echo-128k" });

    expect(result.status).toBe("ok");
    expect(handler).toHaveBeenCalledWith({ provider: "player-one-dev-fake", model: "echo-128k" });
    expect(result.appliesNow).toBe(true);
    expect(String(result.note)).toContain("rest of this turn runs on player-one-dev-fake/echo-128k");
  });

  it("applies from the next run when no live run takes it", async () => {
    const result = await run(WORKER, { action: "switch", model: "player-one-dev-fake/echo-128k" });
    expect(result.appliesNow).toBe(false);
    expect(String(result.note)).toContain("applies from the next run");
  });

  it("does not offer a thinking-only change", async () => {
    const handler = vi.fn(() => ({ accepted: true as const }));
    registerRunModelSwitch([WORKER], handler);
    const result = await run(WORKER, { action: "switch", thinkingLevel: "high" });
    expect(handler).not.toHaveBeenCalled();
    expect(result.appliesNow).toBe(false);
  });

  it("answers a harness chat's refused effort as a refusal, in the harness's words", async () => {
    const sentence = "Effort not changed: GitHub Copilot CLI takes no effort setting.";
    answerNextPatch(async () => {
      throw new Error(sentence);
    });
    const result = await run(WORKER, { action: "switch", thinkingLevel: "low" });
    expect(result).toMatchObject({ status: "error", error: "switch_refused", message: sentence, switched: null });
  });

  it("does not offer a refused switch", async () => {
    const handler = vi.fn(() => ({ accepted: true as const }));
    registerRunModelSwitch([WORKER], handler);
    loopbackRequest.mockClear();
    answerNextPatch(async () => ({
      modelRefused: { message: "That provider is switched off.", candidate: "player-one-dev-fake/echo-128k" },
    }));
    const result = await run(WORKER, { action: "switch", model: "player-one-dev-fake/echo-128k" });
    expect(result.error).toBe("switch_refused");
    expect(handler).not.toHaveBeenCalled();
  });
});
