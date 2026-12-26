import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getFreePort, installGatewayTestHooks } from "./test-helpers.js";

/**
 * #571. `GET /v1/models` did not exist on the direct OpenAI-compatible surface:
 * the POSTs were served with no listing beside them, so a client doing the
 * ordinary list-then-choose had nowhere to look, and the missing route fell
 * through to the web app and came back 200 with HTML (#567).
 *
 * The operator's one question when ruling it should exist was whether it would
 * be behind a key. The auth test below is the answer, and it is asserted rather
 * than assumed because "same auth as the POSTs" is a claim about two code paths
 * agreeing.
 */

installGatewayTestHooks();

let port: number;
let server: Awaited<ReturnType<typeof startServer>>;

async function startServer(p: number, opts?: { openResponsesEnabled?: boolean }) {
  const { startGatewayServer } = await import("./server.js");
  return await startGatewayServer(p, {
    host: "127.0.0.1",
    auth: { mode: "token", token: "secret" },
    controlUiEnabled: false,
    // The listing follows the POST surfaces: with neither enabled there is
    // nothing for a caller to send a model TO, so the route is not registered.
    // Its own test is below.
    openResponsesEnabled: opts?.openResponsesEnabled ?? true,
  });
}

beforeAll(async () => {
  port = await getFreePort();
  server = await startServer(port);
});

afterAll(async () => {
  await server?.close({ reason: "models endpoint test done" });
});

function getModels(headers?: Record<string, string>) {
  return fetch(`http://127.0.0.1:${port}/v1/models`, {
    method: "GET",
    headers: { authorization: "Bearer secret", ...headers },
  });
}

describe("GET /v1/models", () => {
  it("answers at all, which is the whole defect", async () => {
    // The biting assertion: before this route existed the path matched no stage
    // and the request fell through. A 200 here is the change.
    const res = await getModels();
    expect(res.status).toBe(200);
  });

  it("answers in OpenAI's list shape", async () => {
    const res = await getModels();
    const body = (await res.json()) as {
      object?: string;
      data?: Array<{ id?: string; object?: string; owned_by?: string }>;
    };
    expect(body.object).toBe("list");
    expect(Array.isArray(body.data)).toBe(true);
    for (const entry of body.data ?? []) {
      expect(entry.object).toBe("model");
      expect(typeof entry.id).toBe("string");
      expect(typeof entry.owned_by).toBe("string");
    }
  });

  it("lists agent selectors, because they are valid values for the same field", async () => {
    // A client reading this list to decide what it may send needs to see
    // `player-one:<id>`: it is accepted by the POST surfaces and is the remedy
    // the refusal message recommends.
    const res = await getModels();
    const body = (await res.json()) as { data?: Array<{ id?: string; owned_by?: string }> };
    const agents = (body.data ?? []).filter((entry) => entry.owned_by === "player-one");
    expect(agents.length).toBeGreaterThan(0);
    for (const agent of agents) {
      expect(agent.id).toMatch(/^player-one:/);
    }
  });

  it("refuses an unauthenticated GET, the operator's question", async () => {
    // Asserted as its own case because the claim being made is that this route
    // is behind the SAME auth as the POSTs beside it. Both call
    // `authorizeGatewayBearerRequestOrReply`; this proves the GET actually
    // reaches it rather than merely being intended to.
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`, { method: "GET" });
    expect(res.status).toBe(401);
    // And the refusal is parseable JSON in the error shape this surface uses.
    // That is not decoration: the defect this route was built for was a caller
    // getting HTML back on a path it expected JSON from (#567), so "refuses"
    // and "refuses in a shape a client can read" are different claims.
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as { error?: { type?: string } };
    expect(body.error?.type).toBe("unauthorized");
  });

  it("refuses a wrong token as well as a missing one", async () => {
    const res = await getModels({ authorization: "Bearer wrong" });
    expect(res.status).toBe(401);
  });

  it("is not registered at all when no POST surface is enabled", async () => {
    // The gating decision, pinned. This is what the first run of these tests
    // actually measured: every case 404'd because the harness enabled neither
    // surface, which looked like a broken route and was the route correctly
    // declining to exist.
    const offPort = await getFreePort();
    const offServer = await startServer(offPort, { openResponsesEnabled: false });
    try {
      const res = await fetch(`http://127.0.0.1:${offPort}/v1/models`, {
        method: "GET",
        headers: { authorization: "Bearer secret" },
      });
      expect(res.status).toBe(404);
    } finally {
      await offServer.close({ reason: "models gating test done" });
    }
  });

  it("answers 405 on a POST rather than falling through", async () => {
    // Falling through on an unmatched method is how this path came to answer
    // 200 with the web app's HTML in the first place.
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`, {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
  });

  it("refuses requests when gateway auth mode is none", async () => {
    const nonePort = await getFreePort();
    const { startGatewayServer } = await import("./server.js");
    const noneServer = await startGatewayServer(nonePort, {
      host: "127.0.0.1",
      auth: { mode: "none" },
      controlUiEnabled: false,
      openResponsesEnabled: true,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${nonePort}/v1/models`, { method: "GET" });
      expect(res.status).toBe(401);
    } finally {
      await noneServer.close({ reason: "models auth-none test done" });
    }
  });
});
