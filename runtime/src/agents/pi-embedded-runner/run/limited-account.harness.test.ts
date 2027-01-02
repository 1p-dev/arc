import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";

// Off for every other case: the provider then allows moves between its accounts, as its real catalogue file does.
const oneAccountProvider = vi.hoisted(() => ({ id: undefined as string | undefined }));

vi.mock("../../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) => {
      const account = actual.curatedProviderAccount(provider);
      return provider === oneAccountProvider.id ? { ...account, noAccountRotation: true as const } : account;
    },
  };
});

/**
 * Which account each request of a turn goes to when one is at its limit, read off the wire. The turn runs through the
 * real run loop, attempt and Pi session; only the provider is a stand-in on loopback. The cases build on each other: one
 * account, then a second one, then the first still resting from the case before.
 */

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "limited-account-"));
const previousEnv = {
  HOME: process.env.HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
};
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
delete process.env.PLAYER_ONE_CONFIG_PATH;
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

const { runEmbeddedPiAgent } = await import("../run.js");
const { loadConfig } = await import("../../../config/config.js");
const { setSessionsDbPathForTests } = await import("../../../config/sessions/sessions-db.js");
const { upsertAuthProfile } = await import("../../auth-profiles/profiles.js");

const AGENT_ID = "dev";
const PROVIDER = "anthropic";
const MODEL = "claude-sonnet-5-6";
const CASE_BUDGET_MS = scaleTestTimeout(300_000);
const workspaceDir = path.join(tempHome, "workspace");
const agentHome = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const agentDir = path.join(agentHome, "agent");
const sessionsDir = path.join(agentHome, "sessions");

type Refusal = { message: string; retryAfterSec?: number };

/** The account each request came from, oldest first. */
const askedAccounts: string[] = [];
/** What an account answers next; with nothing left it serves the turn. */
const refusals = new Map<string, Refusal[]>();

function writeReply(res: http.ServerResponse, text: string): void {
  const events: Array<Record<string, unknown> & { type: string }> = [
    {
      type: "message_start",
      message: {
        id: "msg_limited_account",
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

function startProvider(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (!(req.url ?? "").startsWith("/v1/messages")) {
        res.writeHead(404).end();
        return;
      }
      const account = String(req.headers["x-api-key"] ?? "none").replace(/-loopback-key$/u, "");
      askedAccounts.push(account);
      const refusal = refusals.get(account)?.shift();
      if (!refusal) {
        writeReply(res, `served by ${account}`);
        return;
      }
      res.writeHead(429, {
        "content-type": "application/json",
        ...(refusal.retryAfterSec === undefined ? {} : { "retry-after": String(refusal.retryAfterSec) }),
      });
      res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: refusal.message } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function connectAccount(name: string): Promise<void> {
  await upsertAuthProfile({
    profileId: `${PROVIDER}:${name}`,
    agentDir,
    credential: {
      type: "api_key",
      provider: PROVIDER,
      key: `${name}-loopback-key`, // secret-scan-ok: inert loopback fixture
    },
  });
}

describe("a turn whose account is at its limit", () => {
  let provider: http.Server | undefined;
  let config: ReturnType<typeof loadConfig>;

  async function runTurn(
    index: number,
    options: { account?: string; callerHasFallbacks?: boolean; callerHasNextCandidate?: boolean } = {},
  ): Promise<string | undefined> {
    const { account = "first", ...walk } = options;
    askedAccounts.length = 0;
    const result = await runEmbeddedPiAgent({
      agentId: AGENT_ID,
      trigger: "user",
      messageChannel: "webchat",
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      workspaceDir,
      agentDir,
      config,
      provider: PROVIDER,
      model: MODEL,
      ...walk,
      authProfileId: `${PROVIDER}:${account}`,
      authProfileIdSource: "auto",
      timeoutMs: scaleTestTimeout(120_000),
      sessionId: `00000000-0000-4000-8000-0000000f${String(index).padStart(4, "0")}`,
      sessionKey: `agent:${AGENT_ID}:aa:limited-account-${index}`,
      sessionFile: path.join(sessionsDir, `limited-account-${index}.jsonl`),
      runId: `limited-account-${index}`,
      prompt: "hello",
    });
    expect(result.meta.error ?? null).toBeNull();
    return result.payloads?.map((payload) => payload.text ?? "").join("");
  }

  beforeAll(async () => {
    setSessionsDbPathForTests(path.join(tempHome, "sessions.db"));
    for (const dir of [workspaceDir, agentDir, sessionsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    provider = await startProvider();
    const baseUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    fs.writeFileSync(
      path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "1p.json"),
      JSON.stringify({
        agents: { list: [{ id: AGENT_ID }], defaults: { workspace: workspaceDir } },
        models: { providers: { [PROVIDER]: { baseUrl, models: [] } } },
        plugins: { enabled: true },
      }),
    );
    config = loadConfig();
  }, CASE_BUDGET_MS);

  afterAll(async () => {
    await new Promise<void>((resolve) => (provider ? provider.close(() => resolve()) : resolve()));
    setSessionsDbPathForTests(null);
    fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }, CASE_BUDGET_MS);

  it(
    "waits out a short limit on the only account",
    async () => {
      await connectAccount("first");
      refusals.set("first", [{ message: "This request would exceed your account's rate limit.", retryAfterSec: 1 }]);
      expect(await runTurn(1)).toBe("served by first");
      expect(askedAccounts).toEqual(["first", "first"]);
    },
    CASE_BUDGET_MS,
  );

  it(
    "waits out a short limit on the last model of a chain",
    async () => {
      refusals.set("first", [{ message: "This request would exceed your account's rate limit." }]);
      expect(await runTurn(2, { callerHasFallbacks: true })).toBe("served by first");
      expect(askedAccounts).toEqual(["first", "first"]);
    },
    CASE_BUDGET_MS,
  );

  it(
    "asks a limited account once and goes to the next one",
    async () => {
      await connectAccount("second");
      const limit = {
        message:
          "This request would exceed your account's rate limit. Please try again later. (reset after 138h53m20s)",
        retryAfterSec: 500_000,
      };
      refusals.set("first", [limit, limit, limit, limit]);
      expect(await runTurn(4)).toBe("served by second");
      expect(askedAccounts).toEqual(["first", "second"]);
    },
    CASE_BUDGET_MS,
  );

  it(
    "asks a limited account once and hands the turn back when another model is queued",
    async () => {
      const limit = { message: "This request would exceed your account's rate limit." };
      refusals.set("second", [limit, limit]);
      await expect(
        runTurn(5, { account: "second", callerHasFallbacks: true, callerHasNextCandidate: true }),
      ).rejects.toMatchObject({ reason: "rate_limit" });
      expect(askedAccounts).toEqual(["second"]);
    },
    CASE_BUDGET_MS,
  );

  it(
    "hands the turn back to the model an agent switched away from, in a chat with no fallbacks",
    async () => {
      await connectAccount("third");
      refusals.set("third", [{ message: "This request would exceed your account's rate limit." }]);
      await expect(runTurn(6, { account: "third", callerHasNextCandidate: true })).rejects.toMatchObject({
        reason: "rate_limit",
      });
      expect(askedAccounts).toEqual(["third"]);
    },
    CASE_BUDGET_MS,
  );

  it(
    "waits out a short limit where the provider allows no move to its other accounts",
    async () => {
      await connectAccount("fourth");
      await connectAccount("fifth");
      refusals.set("fourth", [{ message: "This request would exceed your account's rate limit.", retryAfterSec: 1 }]);
      oneAccountProvider.id = PROVIDER;
      try {
        expect(await runTurn(7, { account: "fourth" })).toBe("served by fourth");
      } finally {
        oneAccountProvider.id = undefined;
      }
      expect(askedAccounts).toEqual(["fourth", "fourth"]);
    },
    CASE_BUDGET_MS,
  );
});
