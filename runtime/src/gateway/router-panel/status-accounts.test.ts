import { describe, expect, it, type Mock, vi } from "vitest";
import type { ProviderRecord } from "../../agents/providers/store.js";
import { ADMIN_SCOPE, READ_SCOPE } from "../method-scopes.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "../server-methods/types.js";
import type { RouterAccountsView } from "./accounts.js";
import { createRouterPanelRpcHandlers, type RouterPanelStatusResponse } from "./rpc.js";

// Router plan B-6 part 2: the router's window reads the accounts behind it (emails), their 30-day usage and the two
// links from `routers.panel.status`. The operator gets them; an agent over the gateway and a read-only client are
// refused (a trusted agent reads them through the providers tool instead, in process).

const VIEW: RouterAccountsView = {
  usageDays: 30,
  upstreams: [
    {
      id: "claude-code",
      company: "anthropic",
      kind: "subscription",
      label: "Claude Code",
      source: "management",
      modelCount: 20,
      accounts: [{ ref: "8640a1b2c3d4e5f6", label: "one@example.test", status: "active" }], // pii-ok: fake address
    },
  ],
};

function client(kind: "operator" | "read-only" | "agent"): GatewayClient {
  if (kind === "agent") {
    return {
      connect: { client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME } },
    } as unknown as GatewayClient;
  }
  return {
    connect: {
      role: "operator",
      scopes: kind === "operator" ? [ADMIN_SCOPE] : [READ_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;
}

function handlersFor(
  rows: Record<string, ProviderRecord>,
  readAccounts: Mock<(id: string) => RouterAccountsView | undefined> = vi.fn((_id: string) => VIEW),
) {
  const handlers = createRouterPanelRpcHandlers({
    resolveRouterOrigin: () => undefined,
    getProvider: (id) => rows[id],
    validateVaultItem: async () => ({ ok: true, item: { id: "item", name: "key" } }),
    readAccounts,
  });
  const status = async (instanceId: string, who: GatewayClient) => {
    let out: { ok: boolean; payload?: RouterPanelStatusResponse; error?: unknown } = { ok: false };
    await handlers["routers.panel.status"]({
      params: { instanceId },
      respond: (ok: boolean, payload?: RouterPanelStatusResponse, error?: unknown) => {
        out = { ok, payload, error };
      },
      client: who,
      req: { type: "req", id: "1", method: "routers.panel.status" },
    } as never);
    return out;
  };
  return { status, readAccounts };
}

const ROUTER: ProviderRecord = {
  id: "cliproxy",
  type: "cliproxy",
  baseUrl: "https://providers.1p.dev/v1",
  enabled: true,
  discovery: true,
  position: 0,
} as ProviderRecord;

describe("routers.panel.status: the accounts behind the router", () => {
  it("gives the operator the accounts, their usage and the two links", async () => {
    const { status, readAccounts } = handlersFor({ cliproxy: ROUTER });
    const res = await status("cliproxy", client("operator"));
    expect(res.ok).toBe(true);
    expect(res.payload?.accounts).toEqual(VIEW);
    expect(res.payload?.links).toEqual({
      management: "https://providers.1p.dev/management.html",
      priorityList: "https://providers.1p.dev/management.html#/routing",
    });
    expect(readAccounts).toHaveBeenCalledWith("cliproxy");
  });

  it.each(["read-only", "agent"] as const)("refuses a %s caller before reading anything", async (kind) => {
    const { status, readAccounts } = handlersFor({ cliproxy: ROUTER });
    const res = await status("cliproxy", client(kind));
    expect(res.ok).toBe(false);
    expect(res.payload).toBeUndefined();
    expect(readAccounts).not.toHaveBeenCalled();
  });

  it("serves a named instance by its type, and nothing for a provider that is not a router", async () => {
    const { status, readAccounts } = handlersFor({
      "cliproxy-2": { ...ROUTER, id: "cliproxy-2", baseUrl: "https://router.example.test/cpa/v1/" },
      openai: { ...ROUTER, id: "openai", type: "openai" },
    });
    const named = await status("cliproxy-2", client("operator"));
    expect(named.payload?.links?.management).toBe("https://router.example.test/cpa/management.html");
    expect(named.payload?.accounts).toEqual(VIEW);
    const other = await status("openai", client("operator"));
    expect(other.payload?.reason).toBe("not_router_provider");
    expect(other.payload).not.toHaveProperty("accounts");
    expect(readAccounts).toHaveBeenCalledTimes(1);
  });

  it("shows an unlinked router's state with no accounts, and the links still", async () => {
    const { status } = handlersFor(
      { cliproxy: ROUTER },
      vi.fn((_id: string): RouterAccountsView | undefined => undefined),
    );
    const res = await status("cliproxy", client("operator"));
    expect(res.payload?.managementKeyLinked).toBe(false);
    expect(res.payload).not.toHaveProperty("accounts");
    expect(res.payload?.links?.priorityList).toBe("https://providers.1p.dev/management.html#/routing");
  });

  it("gives no links when the address has a path segment Accounts would mask", async () => {
    const { status } = handlersFor({ cliproxy: { ...ROUTER, baseUrl: "https://router.example.test/x9y8z7w6/v1" } });
    const res = await status("cliproxy", client("operator"));
    expect(res.payload).not.toHaveProperty("links");
  });
});
