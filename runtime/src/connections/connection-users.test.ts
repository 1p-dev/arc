import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionUsers } from "./connection-users.js";

const inbox = (id: string, address?: string) => ({
  ...(address ? { address } : {}),
  auth: {
    mode: "oauth2",
    provider: "google-workspace",
    connectionRef: { source: "connection", provider: "player-one", adapter: "google-workspace", id },
  },
});

describe("what signs in with a connection", () => {
  it("finds each email inbox whose sign-in is the connection, and no other", () => {
    const config = {
      channels: {
        email: {
          accounts: {
            work: inbox("google-1", "me@example.com"),
            other: inbox("google-2", "other@example.com"),
            password: { address: "pw@example.com", auth: { mode: "password" } },
            old: { address: "old@example.com" },
            spare: inbox("google-1"),
          },
        },
      },
    };
    expect(connectionUsers(config, "google-1")).toEqual([
      { channel: "email", accountId: "spare" },
      { channel: "email", accountId: "work", address: "me@example.com" },
    ]);
    expect(connectionUsers(config, "dropbox-1")).toEqual([]);
  });

  it("reads a config with no email, or none at all, as nothing", () => {
    expect(connectionUsers({}, "google-1")).toEqual([]);
    expect(connectionUsers(undefined, "google-1")).toEqual([]);
    expect(connectionUsers({ channels: { email: { accounts: [] } } }, "google-1")).toEqual([]);
  });
});

describe("the Connections page's disconnect", () => {
  afterEach(() => {
    vi.doUnmock("../config/config.js");
    vi.doUnmock("./runtime.js");
    vi.resetModules();
  });

  it("restarts an inbox that signed in with the connection, so it shows it needs it back", async () => {
    vi.doMock("../config/config.js", async (original) => ({
      ...(await original<typeof import("../config/config.js")>()),
      loadConfig: () => ({ channels: { email: { accounts: { work: inbox("google-1", "me@example.com") } } } }),
    }));
    const disconnect = vi.fn(async () => ({ status: "disconnected" }));
    vi.doMock("./runtime.js", async (original) => ({
      ...(await original<typeof import("./runtime.js")>()),
      getGatewayConnectionRuntime: () => ({ disconnect }),
    }));
    const { connectionsHandlers } = await import("../gateway/server-methods/connections.js");
    const calls: string[] = [];
    const context = {
      stopChannel: vi.fn(async (channel: string, account: string) => void calls.push(`stop ${channel} ${account}`)),
      startChannel: vi.fn(async (channel: string, account: string) => void calls.push(`start ${channel} ${account}`)),
    };
    const respond = vi.fn();
    await connectionsHandlers["connections.disconnect"]({
      params: { adapter: "google-workspace", itemId: "google-1" },
      respond,
      context,
    } as never);

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["stop email work", "start email work"]);
    expect(respond).toHaveBeenCalledWith(true, {
      status: "disconnected",
      restarted: [{ channel: "email", accountId: "work", address: "me@example.com" }],
    });

    calls.length = 0;
    await connectionsHandlers["connections.disconnect"]({
      params: { adapter: "dropbox", itemId: "dropbox-1" },
      respond,
      context,
    } as never);
    expect(calls).toEqual([]);
  });
});
