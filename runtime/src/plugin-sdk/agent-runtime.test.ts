import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

type LiveAgentCommand = typeof import("../commands/agent.js").agentCommand;
type LiveIngressAgentCommand = typeof import("../commands/agent.js").agentCommandFromIngress;

afterEach(() => {
  vi.doUnmock("../commands/agent.js");
  vi.resetModules();
});

describe("plugin-sdk agent runtime", () => {
  it("exports the canonical agent command entrypoints", async () => {
    const agentResult = { source: "agent" };
    const ingressResult = { source: "ingress" };
    const agentCommand = vi.fn().mockResolvedValue(agentResult);
    const agentCommandFromIngress = vi.fn().mockResolvedValue(ingressResult);
    let commandModuleLoads = 0;
    vi.doMock("../commands/agent.js", () => {
      commandModuleLoads += 1;
      return { agentCommand, agentCommandFromIngress };
    });

    const sdk = await import("./agent-runtime.js");
    expect(commandModuleLoads).toBe(0);

    const agentArgs = [
      { message: "local" },
      { log: vi.fn() },
      { resolveProvider: vi.fn() },
    ] as unknown as Parameters<LiveAgentCommand>;
    const ingressArgs = [
      { message: "network", senderIsOwner: true, allowModelOverride: true },
      { log: vi.fn() },
      { resolveProvider: vi.fn() },
    ] as unknown as Parameters<LiveIngressAgentCommand>;

    expectTypeOf(sdk.agentCommand).toEqualTypeOf<LiveAgentCommand>();
    expectTypeOf(sdk.agentCommandFromIngress).toEqualTypeOf<LiveIngressAgentCommand>();
    await expect(sdk.agentCommand(...agentArgs)).resolves.toBe(agentResult);
    await expect(sdk.agentCommandFromIngress(...ingressArgs)).resolves.toBe(ingressResult);
    expect(agentCommand).toHaveBeenCalledWith(...agentArgs);
    expect(agentCommandFromIngress).toHaveBeenCalledWith(...ingressArgs);
    expect(commandModuleLoads).toBe(1);
  });
});
