import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RcloneTokenBroker, type BrokerRefresh } from "./rclone-token-broker.js";

const SCOPE = { provider: "box", connectionId: "vault-1", projectId: "project-a", operationId: "op-1" };

async function post(
  url: string,
  body: string,
  headers: Record<string, string> = {},
  path = "/token",
): Promise<{ status: number; json: Record<string, unknown> }> {
  const target = new URL(url);
  return await new Promise((resolve, reject) => {
    const req = request(
      {
        host: target.hostname,
        port: target.port,
        path,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function form(lease: string): string {
  return new URLSearchParams({ grant_type: "refresh_token", refresh_token: lease, client_id: "x" }).toString();
}

let broker: RcloneTokenBroker | undefined;

afterEach(async () => {
  await broker?.close();
  broker = undefined;
});

function brokerWith(refresh: BrokerRefresh, now = () => Date.now()) {
  broker = new RcloneTokenBroker({ refresh, now });
  return broker;
}

describe("the rclone token broker", () => {
  it("listens on loopback only and serves a refreshed token for a live lease", async () => {
    const refresh = vi.fn<BrokerRefresh>(async () => ({ accessToken: "token-2", expiresAt: Date.now() + 3_600_000 }));
    const b = brokerWith(refresh);
    const { lease, tokenUrl } = await b.issue({ ...SCOPE, initialAccessToken: "token-1" });
    expect(tokenUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/token$/u);
    const reply = await post(tokenUrl, form(lease));
    expect(reply.status).toBe(200);
    expect(reply.json).toMatchObject({ access_token: "token-2", token_type: "Bearer", refresh_token: lease });
    expect(Number(reply.json.expires_in)).toBeGreaterThan(3_500);
    expect(refresh).toHaveBeenCalledWith(expect.objectContaining(SCOPE), false);
  });

  it("refreshes for real when the token it would serve is the one the child already holds", async () => {
    const refresh = vi.fn<BrokerRefresh>(async (_scope, force) => ({
      accessToken: force ? "token-2" : "token-1",
      expiresAt: Date.now() + 3_600_000,
    }));
    const b = brokerWith(refresh);
    const { lease, tokenUrl } = await b.issue({ ...SCOPE, initialAccessToken: "token-1" });
    const reply = await post(tokenUrl, form(lease));
    expect(reply.json.access_token).toBe("token-2");
    expect(refresh.mock.calls.map(([, force]) => force)).toEqual([false, true]);
  });

  it("shares one refresh between concurrent requests on a lease", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refresh = vi.fn<BrokerRefresh>(async () => {
      await gate;
      return { accessToken: "token-2", expiresAt: Date.now() + 3_600_000 };
    });
    const b = brokerWith(refresh);
    const { lease, tokenUrl } = await b.issue({ ...SCOPE, initialAccessToken: "token-1" });
    const replies = Promise.all([post(tokenUrl, form(lease)), post(tokenUrl, form(lease))]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    expect((await replies).map((reply) => reply.json.access_token)).toEqual(["token-2", "token-2"]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("refuses an unknown, released, expired or operation-ended lease", async () => {
    let now = 1_000;
    const refresh = vi.fn<BrokerRefresh>(async () => ({ accessToken: "t", expiresAt: now + 3_600_000 }));
    const b = brokerWith(refresh, () => now);
    const first = await b.issue({ ...SCOPE, initialAccessToken: "token-1", lifetimeMs: 10_000 });
    expect((await post(first.tokenUrl, form("not-a-lease"))).json).toEqual({ error: "invalid_grant" });
    b.release(first.lease);
    expect((await post(first.tokenUrl, form(first.lease))).json).toEqual({ error: "invalid_grant" });
    const second = await b.issue({ ...SCOPE, initialAccessToken: "token-1", lifetimeMs: 10_000 });
    now += 10_001;
    expect((await post(second.tokenUrl, form(second.lease))).json).toEqual({ error: "invalid_grant" });
    const third = await b.issue({ ...SCOPE, operationId: "op-2", initialAccessToken: "token-1" });
    b.releaseOperation("op-2");
    expect((await post(third.tokenUrl, form(third.lease))).json).toEqual({ error: "invalid_grant" });
    expect(refresh).not.toHaveBeenCalled();
    expect(b.activeLeaseCount()).toBe(0);
  });

  it("refuses requests that came through a proxy, other paths, other grants and oversized bodies", async () => {
    const refresh = vi.fn<BrokerRefresh>(async () => ({ accessToken: "t", expiresAt: Date.now() + 3_600_000 }));
    const b = brokerWith(refresh);
    const { lease, tokenUrl } = await b.issue({ ...SCOPE, initialAccessToken: "token-1" });
    expect((await post(tokenUrl, form(lease), { "X-Forwarded-For": "203.0.113.9" })).status).toBe(403);
    expect((await post(tokenUrl, form(lease), { Forwarded: "for=203.0.113.9" })).status).toBe(403);
    expect((await post(tokenUrl, form(lease), {}, "/other")).status).toBe(404);
    expect(
      (await post(tokenUrl, new URLSearchParams({ grant_type: "client_credentials", refresh_token: lease }).toString()))
        .status,
    ).toBe(400);
    expect((await post(tokenUrl, `grant_type=refresh_token&refresh_token=${"x".repeat(9_000)}`)).status).toBe(400);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("answers a revoked connection as invalid_grant and anything else as unavailable, without the token", async () => {
    const b = brokerWith(async () => {
      throw new Error("Box connection needs to be reconnected");
    });
    const { lease, tokenUrl } = await b.issue({ ...SCOPE, initialAccessToken: "token-1" });
    expect(await post(tokenUrl, form(lease))).toEqual({ status: 400, json: { error: "invalid_grant" } });
    await b.close();
    const other = brokerWith(async () => {
      throw new Error("vault locked token-secret");
    });
    const issued = await other.issue({ ...SCOPE, initialAccessToken: "token-1" });
    const reply = await post(issued.tokenUrl, form(issued.lease));
    expect(reply).toEqual({ status: 503, json: { error: "temporarily_unavailable" } });
  });
});
