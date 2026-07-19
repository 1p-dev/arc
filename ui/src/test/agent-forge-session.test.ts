import { describe, expect, it, vi } from "vitest";

import type { GatewayClient } from "@/gateway/client";
import { startAgentForgeSession } from "@/lib/agent-forge-session";

const SESSION_KEY = "agent:main:aa:project-forge";

function gatewayWith(
  handler?: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): GatewayClient {
  return {
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (handler) return handler(method, params);
      return { ok: true, payload: { ok: true } };
    }),
  } as unknown as GatewayClient;
}

describe("startAgentForgeSession", () => {
  it("assigns the fixed Forge chat to the selected Project before activation and navigation", async () => {
    const events: string[] = [];
    const gateway = gatewayWith(async (method) => {
      events.push(method);
      return { ok: true, payload: { ok: true } };
    });
    const resetChat = vi.fn(() => events.push("reset"));
    const navigate = vi.fn(() => events.push("navigate"));

    await startAgentForgeSession({
      gateway,
      projectsEnabled: true,
      projectId: "project-client",
      resetChat,
      navigate,
      sessionKey: SESSION_KEY,
    });

    expect(gateway.request).toHaveBeenNthCalledWith(1, "session_index.assignInitial", {
      sessionKey: SESSION_KEY,
      projectId: "project-client",
    });
    expect(gateway.request).toHaveBeenNthCalledWith(2, "forge.session.activate", {
      sessionKey: SESSION_KEY,
    });
    expect(events).toEqual([
      "session_index.assignInitial",
      "reset",
      "forge.session.activate",
      "navigate",
    ]);
    expect(navigate).toHaveBeenCalledWith(
      "/chat/agent/main/aa/project-forge?forge=gallery",
    );
  });

  it("fails closed when the Project assignment cannot be written", async () => {
    const gateway = gatewayWith(async (method) => {
      if (method === "session_index.assignInitial") throw new Error("assignment failed");
      return { ok: true, payload: { ok: true } };
    });
    const resetChat = vi.fn();
    const navigate = vi.fn();

    await expect(startAgentForgeSession({
      gateway,
      projectsEnabled: true,
      projectId: "project-client",
      resetChat,
      navigate,
      sessionKey: SESSION_KEY,
    })).rejects.toThrow("assignment failed");

    expect(gateway.request).toHaveBeenCalledTimes(1);
    expect(resetChat).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("still opens Forge when best-effort activation fails", async () => {
    const gateway = gatewayWith(async (method) => {
      if (method === "forge.session.activate") throw new Error("activation unavailable");
      return { ok: true, payload: { ok: true } };
    });
    const navigate = vi.fn();

    await expect(startAgentForgeSession({
      gateway,
      projectsEnabled: true,
      projectId: "project-client",
      resetChat: vi.fn(),
      navigate,
      sessionKey: SESSION_KEY,
    })).resolves.toBe(SESSION_KEY);

    expect(navigate).toHaveBeenCalledWith(
      "/chat/agent/main/aa/project-forge?forge=gallery",
    );
  });
});
