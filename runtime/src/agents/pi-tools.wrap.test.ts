/**
 * The calls of one message to the person's computer reach it in the order the model wrote them even when a
 * before-tool-call plugin hook is slower on the first call: the order wrapper sits outside the hook.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDiagnosticSessionStateForTest } from "../logging/diagnostic-session-state.js";
import { initializeGlobalHookRunner, resetGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-helpers.js";

const gatewayMocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: gatewayMocks.callGatewayTool,
  readGatewayCallOptions: gatewayMocks.readGatewayCallOptions,
}));

vi.mock("./tools/nodes-utils.js", () => ({
  resolveNodeId: vi.fn(async () => "pc-1"),
  resolveNode: vi.fn(async () => ({ nodeId: "pc-1", commands: [] as string[] })),
  listNodes: vi.fn(async () => [
    {
      nodeId: "pc-1",
      displayName: "Frank's PC",
      connected: true,
      commands: ["windows.list", "ui.snapshot", "ui.verify", "input.click"],
      caps: ["sidekick.mode:control"],
    },
  ]),
  resolveNodeIdFromList: vi.fn(() => "pc-1"),
}));

const { createNodesTool } = await import("./tools/nodes-tool.js");
const { wrapToolsForRun } = await import("./pi-tools.wrap.js");

const delivered = {
  action: "input.click",
  effect: "unverifiable",
  route: "accessibility",
  mode: "background",
  target: { kind: "window", id: 331_942, title: "Customer - CRM" },
};

describe("wrapToolsForRun", () => {
  let reached: string[] = [];

  beforeEach(() => {
    reached = [];
    resetGlobalHookRunner();
    resetDiagnosticSessionStateForTest();
    gatewayMocks.callGatewayTool.mockReset();
    gatewayMocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
      const call = args as { command: string; params: Record<string, unknown> };
      if (call.command === "input.click") {
        reached.push(String(call.params.element));
      }
      return { payload: delivered };
    });
    // The plugin's hook is slow on the first call of the turn and instant on the rest.
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_tool_call",
          handler: async (event) => {
            const params = (event as { params?: { element?: string } }).params;
            if (params?.element === "s4:1") {
              await new Promise((done) => setTimeout(done, 60));
            }
            return undefined;
          },
        },
      ]),
    );
  });

  afterEach(() => {
    resetGlobalHookRunner();
  });

  it("keeps the model's order of three clicks of one message when the first one's hook is the slowest", async () => {
    const [tool] = wrapToolsForRun([createNodesTool()], { agentId: "main", sessionKey: "main" });
    const click = (element: string) => ({ action: "input_click", window: "331942", element });
    const settled = await Promise.allSettled([
      tool.execute("a", click("s4:1")),
      tool.execute("b", click("s4:2")),
      tool.execute("c", click("s4:3")),
    ]);

    expect(settled.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    expect(reached).toEqual(["s4:1", "s4:2", "s4:3"]);
  });

  it("lets a run that is already stopped answer with the abort wrapper's own error and send nothing", async () => {
    const stop = new AbortController();
    stop.abort();
    const [tool] = wrapToolsForRun([createNodesTool()], {
      agentId: "main",
      sessionKey: "main",
      abortSignal: stop.signal,
    });
    const failure = await tool.execute("a", { action: "input_click", window: "331942", element: "s4:1" }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect((failure as Error).name).toBe("AbortError");
    expect(reached).toEqual([]);
  });
});
