import { afterEach, describe, expect, it, vi } from "vitest";
import {
  prepareAgentExecVaultUse,
  registerAgentExecVaultUseHandler,
  resetAgentExecVaultUseHandlerForTests,
} from "./agent-exec-use.js";

describe("agent exec vault-use bridge", () => {
  afterEach(() => resetAgentExecVaultUseHandlerForTests());

  it("fails closed until the trusted bridge is registered", async () => {
    await expect(
      prepareAgentExecVaultUse({
        bindingId: "binding-1",
        agentId: "worker-a",
        sessionKey: "agent:worker-a:test:vault",
        workspaceRoot: "/workspace/worker-a",
        workdir: "/workspace/worker-a",
        runtimeIdentity: "uid:22001",
      }),
    ).rejects.toThrow(/not registered/i);
  });

  it("returns only broker session metadata and a child environment", async () => {
    const handler = vi.fn(async () => ({
      bindingId: "binding-1",
      sessionId: "session-1",
      environment: { EXAMPLE_API_KEY: "easy-vault:session-1" },
    }));
    const unregister = registerAgentExecVaultUseHandler(handler);
    const input = {
      bindingId: "binding-1",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:vault",
      workspaceRoot: "/workspace/worker-a",
      workdir: "/workspace/worker-a",
      runtimeIdentity: "uid:22001",
    };

    await expect(prepareAgentExecVaultUse(input)).resolves.toEqual({
      bindingId: "binding-1",
      sessionId: "session-1",
      environment: { EXAMPLE_API_KEY: "easy-vault:session-1" },
    });
    expect(handler).toHaveBeenCalledWith(input);
    unregister();
    await expect(prepareAgentExecVaultUse(input)).rejects.toThrow(/not registered/i);
  });
});
