import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  harnessSessionKey,
  setUpSeatKeyWorld,
  settle,
  storeMachineSeatKey,
  tearDownSeatKeyWorld,
} from "../seat-keys/seat-keys.test-helpers.js";
import { readSeatKeyRow } from "../seat-keys/store.js";
import { MCP_BUDGET } from "./budget.js";
import { mcpHttpHandler } from "./http-route.js";
import { resetMcpRateLimitsForTests } from "./request-budget.js";

/**
 * No seat key opens `/mcp`. A machine seat's key once did, for a harness on another machine; that route is gone
 * (harness agents plan, "Today's routes"), so a machine seat key an older build left live is refused exactly as an
 * unknown key is, from any host, and a harness session's own endpoint key is refused too, since its session reaches
 * `/mcp` with its `eh_` credential. Over real HTTP; the seat keys are real (`seat-keys.test-helpers.ts`).
 */

/** What a request from another machine, through the instance's reverse proxy, carries. */
const FROM_ELSEWHERE = { "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "https", host: "arc.example.com" };

let server: http.Server;
let origin = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    void mcpHttpHandler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetMcpRateLimitsForTests();
});

beforeEach(async () => {
  await setUpSeatKeyWorld();
  resetMcpRateLimitsForTests();
});

afterEach(async () => {
  await tearDownSeatKeyWorld();
});

/** One `initialize` POST, through node:http so a case can set any header, `Host` included. */
async function initialize(token: string | undefined, headers: Record<string, string> = {}): Promise<number> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
  });
  const { port } = new URL(origin);
  return await new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(port),
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          "content-length": Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("a seat key on /mcp", () => {
  it("is refused when it is a machine seat key an older build left live, from another machine or this one", async () => {
    const machine = await storeMachineSeatKey(); // secret-scan-ok: minted in a temp database

    expect(await initialize(machine.token, FROM_ELSEWHERE)).toBe(401);
    expect(await initialize(machine.token)).toBe(401);
    await settle();
    expect(readSeatKeyRow(machine.keyId)).toMatchObject({ endReason: "retired" });
  });

  it("is refused when it is a harness session's endpoint key: its session reaches /mcp with its eh_ credential", async () => {
    const harness = await harnessSessionKey(); // secret-scan-ok: minted in a temp database

    expect(await initialize(harness.token)).toBe(401);
    expect(await initialize(harness.token, FROM_ELSEWHERE)).toBe(401);
    expect(readSeatKeyRow(harness.keyId)?.endedAt).toBeUndefined();
  });

  it("does not count a retired machine seat key as a guess, while an unknown key still counts", async () => {
    const machine = await storeMachineSeatKey(); // secret-scan-ok: minted in a temp database
    await initialize(machine.token);
    await settle();

    for (let attempt = 0; attempt <= MCP_BUDGET.failedAuthPerAddress + 2; attempt += 1) {
      expect(await initialize(machine.token)).toBe(401);
    }
    for (let attempt = 0; attempt < MCP_BUDGET.failedAuthPerAddress; attempt += 1) {
      expect(await initialize("ek_not-a-key-anyone-made")).toBe(401);
    }
    expect(await initialize("ek_not-a-key-anyone-made")).toBe(429);
  });
});
