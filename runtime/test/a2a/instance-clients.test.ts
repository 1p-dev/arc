import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "../../src/gateway/client.js";
import { markModelNewsSeen, requestOnReusedClient } from "./instance-clients.js";

type FakeClient = GatewayClient & { request: ReturnType<typeof vi.fn>; stopAndWait: ReturnType<typeof vi.fn> };

function fakeClient(answer: () => Promise<unknown>): FakeClient {
  return { request: vi.fn(answer), stopAndWait: vi.fn(async () => {}) } as unknown as FakeClient;
}

/** A helper that keeps one client and connects the next from `connects` when it has none. */
function keeper(connects: FakeClient[]) {
  let kept: FakeClient | undefined;
  const forgotten: GatewayClient[] = [];
  return {
    forgotten,
    client: async () => {
      kept ??= connects.shift();
      if (!kept) {
        throw new Error("no client left to connect");
      }
      return kept;
    },
    forget: (dead: GatewayClient) => {
      forgotten.push(dead);
      if (kept === dead) {
        kept = undefined;
      }
    },
  };
}

describe("requestOnReusedClient", () => {
  it("replaces a client whose socket is down and makes the call once on the fresh one", async () => {
    const dead = fakeClient(async () => {
      throw new Error("gateway not connected");
    });
    const fresh = fakeClient(async () => ({ ok: true }));
    const keep = keeper([dead, fresh]);

    await expect(requestOnReusedClient({ ...keep, method: "sessions.list", params: {} })).resolves.toEqual({
      ok: true,
    });

    expect(keep.forgotten).toEqual([dead]);
    expect(dead.stopAndWait).toHaveBeenCalledOnce();
    expect(fresh.request).toHaveBeenCalledOnce();
    expect(fresh.request).toHaveBeenCalledWith("sessions.list", {});
  });

  it("replaces a client that reconnected but had not finished its handshake, and calls once on the fresh one", async () => {
    // The runtime answers a first frame that is not `connect` with this and runs nothing.
    const half = fakeClient(async () => {
      throw new Error("invalid handshake: first request must be connect");
    });
    const fresh = fakeClient(async () => ({ ok: true }));
    const keep = keeper([half, fresh]);

    await expect(requestOnReusedClient({ ...keep, method: "a2a.pair.code", params: {} })).resolves.toEqual({
      ok: true,
    });
    expect(keep.forgotten).toEqual([half]);
    expect(half.stopAndWait).toHaveBeenCalledOnce();
    expect(fresh.request).toHaveBeenCalledOnce();
  });

  it("does not try a refusal again", async () => {
    const refusing = fakeClient(async () => {
      throw new Error("unknown_agent");
    });
    const spare = fakeClient(async () => ({ ok: true }));
    const keep = keeper([refusing, spare]);

    await expect(requestOnReusedClient({ ...keep, method: "agents.get", params: {} })).rejects.toThrow("unknown_agent");
    expect(keep.forgotten).toEqual([]);
    expect(spare.request).not.toHaveBeenCalled();
  });

  it("does not try again a request that was sent and lost with its socket, because it may have run", async () => {
    const lost = fakeClient(async () => {
      throw new Error("gateway closed (4000): tick timeout");
    });
    const spare = fakeClient(async () => ({ ok: true }));
    const keep = keeper([lost, spare]);

    await expect(requestOnReusedClient({ ...keep, method: "chat.send", params: {} })).rejects.toThrow("tick timeout");
    expect(spare.request).not.toHaveBeenCalled();
  });

  it("replaces a client once, not in a loop", async () => {
    const down = () =>
      fakeClient(async () => {
        throw new Error("gateway not connected");
      });
    const third = down();
    const keep = keeper([down(), down(), third]);

    await expect(requestOnReusedClient({ ...keep, method: "sessions.list", params: {} })).rejects.toThrow(
      "gateway not connected",
    );
    expect(keep.forgotten).toHaveLength(1);
    expect(third.request).not.toHaveBeenCalled();
  });
});

describe("markModelNewsSeen", () => {
  const instance = (news: unknown) => {
    const rpc = vi.fn(async (method: string) => (method === "models.news" ? news : {}));
    return { rpc: rpc as unknown as <T>(method: string, params?: Record<string, unknown>) => Promise<T>, calls: rpc };
  };

  it("records the catalogue's revision as seen, as first-run setup does", async () => {
    const fake = instance({ revision: 102, items: [{ revision: 102, text: "news" }] });
    await markModelNewsSeen(fake);
    expect(fake.calls).toHaveBeenCalledWith("models.news", { since: 0 });
    expect(fake.calls).toHaveBeenCalledWith("ui.prefs.set", { prefs: { "modelNews.seenRevision": 102 } });
  });

  it("writes nothing when the catalogue names no revision", async () => {
    const fake = instance({});
    await markModelNewsSeen(fake);
    expect(fake.calls).not.toHaveBeenCalledWith("ui.prefs.set", expect.anything());
  });
});
