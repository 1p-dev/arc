/**
 * providers.setAgentUse (A-1127-11): the operator's own switch on Accounts. Admin-scoped, and refused to any connection
 * that is not the operator's own: an agent's `providers` tool reaches the gateway over the loopback as the runtime's
 * backend client, and sets the switch only through its confirm step.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isAdminOnlyMethod, resolveRequiredOperatorScopeForMethod } from "../method-scopes.js";
import type { GatewayClient } from "./types.js";

const store = vi.hoisted(() => ({
  setAccountAgentUse: vi.fn(async (params: { profileId: string; allowed: boolean; by: string }) => ({
    ok: true as const,
    setting: { allowed: params.allowed, by: params.by, at: "2026-11-27T10:00:00.000Z" },
  })),
}));
vi.mock("../../agents/auth-profiles/agent-use.js", () => store);
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));

const { providerAgentUseHandlers } = await import("./providers-agent-use.js");

function client(id: string, displayName?: string): GatewayClient {
  return { connect: { client: { id, displayName, version: "1", platform: "test", mode: "ui" } } } as GatewayClient;
}

async function setAgentUse(who: GatewayClient | null, params: Record<string, unknown>) {
  const respond = vi.fn();
  await providerAgentUseHandlers["providers.setAgentUse"]({
    params,
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "1", method: "providers.setAgentUse" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, { code: string; message: string }?];
}

describe("providers.setAgentUse: the operator's own switch", () => {
  beforeEach(() => {
    store.setAccountAgentUse.mockClear();
  });

  it("needs the operator's admin scope", () => {
    expect(resolveRequiredOperatorScopeForMethod("providers.setAgentUse")).toBe("operator.admin");
    expect(isAdminOnlyMethod("providers.setAgentUse")).toBe(true);
  });

  it("sets it from the operator's own connection, recorded as the operator's", async () => {
    const [ok, result] = await setAgentUse(client("player-one-control-ui", "Player One"), {
      profileId: "google-antigravity:node-1",
      allowed: true,
    });
    expect(ok).toBe(true);
    expect(result).toEqual({
      ok: true,
      profileId: "google-antigravity:node-1",
      agentUse: { allowed: true, by: "operator", at: "2026-11-27T10:00:00.000Z" },
    });
    expect(store.setAccountAgentUse).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "google-antigravity:node-1", allowed: true, by: "operator" }),
    );
  });

  it("refuses an agent's tool over the loopback, and a request with no connection, writing nothing", async () => {
    for (const who of [
      client("gateway-client", "agent"),
      client("gateway-client", "Player One Internal Network"),
      null,
    ]) {
      const [ok] = await setAgentUse(who, { profileId: "google-antigravity:node-1", allowed: true });
      expect(ok).toBe(false);
    }
    expect(store.setAccountAgentUse).not.toHaveBeenCalled();
  });

  it("refuses malformed params", async () => {
    const [ok] = await setAgentUse(client("player-one-control-ui"), { profileId: "x", allowed: "yes" });
    expect(ok).toBe(false);
    expect(store.setAccountAgentUse).not.toHaveBeenCalled();
  });
});
