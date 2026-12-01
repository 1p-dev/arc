// POST /platform/ai-plans/check (A-1201-11): the platform's nudge that this install's AI plans changed. The real
// token check runs: the route is only as safe as who can reach it. The check itself is player-one-plans.test.ts's.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOnePlanNudgeAnswer } from "../agents/providers/player-one-plans.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import {
  PLAYER_ONE_PLANS_CHECK_HTTP_PATH,
  handlePlayerOnePlansHttpRequest,
  type PlayerOnePlansHttpDeps,
} from "./player-one-plans-http.js";

const GATEWAY_TOKEN = "test-gateway-token-ai-plans-0123456789"; // secret-scan-ok: a test token

let auth: ResolvedGatewayAuth = { mode: "token", token: GATEWAY_TOKEN, allowTailscale: false }; // secret-scan-ok: the test token above
const nudge = vi.fn<(n: { id: string; revision: number }) => Promise<PlayerOnePlanNudgeAnswer>>();
const deps: PlayerOnePlansHttpDeps = {
  nudge: (n) => nudge(n),
  get answerWithinMs() {
    return answerWithinMs;
  },
};
let answerWithinMs = 2_000;

let base = "";
let server: ReturnType<typeof createServer> | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    void handlePlayerOnePlansHttpRequest(req, res, { auth, deps }).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end("not found");
      }
    });
  });
  const listening = server;
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server?.close((err) => (err ? reject(err) : resolve())));
});

beforeEach(() => {
  auth = { mode: "token", token: GATEWAY_TOKEN, allowTailscale: false }; // secret-scan-ok: the test token above
  answerWithinMs = 2_000;
  nudge.mockReset().mockResolvedValue({ status: "checked", outcome: "ok", revision: 7 });
});

function post(body: unknown, init: { token?: string | null; path?: string; method?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = init.token === undefined ? GATEWAY_TOKEN : init.token;
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return fetch(`${base}${init.path ?? PLAYER_ONE_PLANS_CHECK_HTTP_PATH}`, {
    method: init.method ?? "POST",
    headers,
    ...(init.method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
}

const NUDGE = { id: "nudge-1", revision: 7, reason: "plan-changed", at: "2026-12-01T17:00:00Z" };

describe("POST /platform/ai-plans/check", () => {
  it("runs one check and answers its outcome and revision", async () => {
    const res = await post(NUDGE);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "ok", revision: 7 });
    expect(nudge).toHaveBeenCalledWith({ id: "nudge-1", revision: 7 });
  });

  it("answers a revision already handled as a duplicate", async () => {
    nudge.mockResolvedValue({ status: "duplicate", revision: 9 });
    const res = await post(NUDGE);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ duplicate: true, revision: 9 });
  });

  it("answers 404 no_plan_source on an install with no plan source", async () => {
    nudge.mockResolvedValue({ status: "no-source" });
    const res = await post(NUDGE);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "no_plan_source" });
  });

  it("answers 202 pending when the check outlasts the bound, and lets it finish", async () => {
    answerWithinMs = 50;
    let finish: () => void = () => {};
    nudge.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ status: "checked", outcome: "ok", revision: 7 });
        }),
    );
    const res = await post(NUDGE);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ outcome: "pending", revision: 7 });
    finish();
    expect(nudge).toHaveBeenCalledTimes(1);
  });

  it("refuses a body without an id or a whole revision, asking nothing", async () => {
    for (const body of [
      { revision: 1 },
      { id: "x" },
      { id: "x", revision: -1 },
      { id: "x", revision: 1.5 },
      { id: "x", revision: 2 ** 40 + 1 },
      { id: "x", revision: Number.MAX_SAFE_INTEGER },
      { id: "", revision: 1 },
      { id: "a b", revision: 1 },
      [1],
    ]) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(nudge).not.toHaveBeenCalled();
  });

  it("needs the gateway token, and is closed under auth none", async () => {
    expect((await post(NUDGE, { token: null })).status).toBe(401);
    expect((await post(NUDGE, { token: "wrong-token" })).status).toBe(401);
    auth = { mode: "none", allowTailscale: false };
    expect((await post(NUDGE, { token: null })).status).toBe(401);
    expect(nudge).not.toHaveBeenCalled();
  });

  it("takes POST only", async () => {
    expect((await post(undefined, { method: "GET" })).status).toBe(405);
  });

  it.each(["/platform/ai-plans/check/", "/api/platform/ai-plans/check", "/platform/AI-plans/check"])(
    "does not claim %s",
    async (path) => {
      expect((await post(NUDGE, { path })).status).toBe(404);
      expect(nudge).not.toHaveBeenCalled();
    },
  );
});
