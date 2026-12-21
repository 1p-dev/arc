import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Model,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdHarnessTurnOrigin, resetHarnessTurnOriginsForTests } from "../acp/control-plane/harness-turn-origin.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { setHarnessPlacerForTests } from "./harness-pool/place.js";
import { forgetStickyAccountsForTests, stickyAccountOf } from "./harness-pool/sticky.js";
import type { ProtocolProxyModel } from "./protocol-proxy-inference.js";
import { closeUsageDb, setUsageDbPathForTests } from "./usage-db/database.js";

/**
 * End-to-end pin and serving-account coverage for `/v1/chat/completions` through the real `servedFromHarnessList` and
 * `openHarnessPool` (T-cfaebc89adb2): Kimi Code (`prompt_cache_key`) and OpenCode (`x-session-id`) hold their session
 * pin over whatever account model resolution picked, record the serving account only when the call succeeds, and
 * respect the #499 "Let my agents use it" switch even when the session's pin names an off account.
 */

const world = vi.hoisted(() => ({
  store: undefined as unknown as AuthProfileStore,
  caller: undefined as undefined | Record<string, unknown>,
  recordedPins: [] as Array<{ sessionKey: string; provider: string; profileId: string; conversation?: string }>,
  clearedPins: [] as Array<{ sessionKey: string; provider: string; profileId: string }>,
  resolve: vi.fn(),
  run: vi.fn(),
  clearSessionWaiting: vi.fn(async (..._args: unknown[]) => {}),
}));

vi.mock("./protocol-proxy-inference.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./protocol-proxy-inference.js")>()),
  resolveProtocolProxyModel: world.resolve,
  runProtocolProxyModel: world.run,
}));
vi.mock("../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => world.store,
}));
vi.mock("../agents/model-auth.js", () => ({
  resolveApiKeyForProvider: async (params: { profileId?: string }) => {
    if (!params.profileId) {
      throw new Error("no account named");
    }
    return { apiKey: `key-${params.profileId}`, profileId: params.profileId, mode: "oauth" }; // secret-scan-ok: test fixture
  },
}));
vi.mock("../agents/providers/provider-dispatch-prepare.js", () => ({
  prepareProviderDispatch: vi.fn(async () => {}),
}));
vi.mock("./harness-pool/caller.js", () => ({ resolveHarnessCaller: () => world.caller }));
vi.mock("./harness-pool/list-store.js", () => ({
  pluginFamilyReader: () => () => [],
  readHarnessPoolRecordStrict: () => ({ status: "absent" as const }),
  readHarnessPoolList: () =>
    Object.entries(world.store.profiles).map(([profileId, credential]) => ({
      profileId,
      provider: credential.provider,
      phrase: "in_your_plan",
      canBill: false,
      family: true,
    })),
}));
vi.mock("./harness-pool/limit-option.js", () => ({ readHarnessOnLimit: () => "fallover" }));
vi.mock("./harness-pool/session-pin.js", () => ({
  recordSessionAccount: async (entry: {
    sessionKey: string;
    provider: string;
    profileId: string;
    conversation?: string;
  }) => {
    world.recordedPins.push(entry);
  },
  clearSessionAccount: async (entry: { sessionKey: string; provider: string; profileId: string }) => {
    world.clearedPins.push(entry);
  },
}));
vi.mock("./harness-pool/waiting.js", () => ({
  recordSessionWaiting: async () => {},
  clearSessionWaiting: (...args: unknown[]) => world.clearSessionWaiting(...args),
}));

const { handleProtocolProxyChatRequest } = await import("./protocol-proxy-openai.js");

const HOUR = 60 * 60 * 1000;
const AT = "2026-11-27T10:00:00.000Z";
const KEY = { id: "ak_kimi", name: "kimi-seat" };

const kimiModel: Model<"anthropic-messages"> = {
  provider: "kimi",
  id: "kimi-k2.5",
  name: "Kimi K2.5",
  api: "anthropic-messages",
  baseUrl: "https://api.kimi.ai/coding/",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

function resolvedModel(profileId: string): ProtocolProxyModel {
  return {
    id: "kimi/kimi-k2.5",
    model: kimiModel,
    apiKey: `resolved-${profileId}`, // secret-scan-ok: test fixture
    profileId,
    stream: vi.fn() as never,
  };
}

function assistant(text = "ok"): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: kimiModel.api,
    provider: kimiModel.provider,
    model: kimiModel.id,
    stopReason: "stop",
    timestamp: 2,
    usage: {
      input: 4,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 6,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function makeStream(params: {
  result?: AssistantMessage;
  events?: AssistantMessageEvent[];
  error?: Error;
}): AssistantMessageEventStream {
  return {
    result: async () => {
      if (params.error) {
        throw params.error;
      }
      return params.result ?? assistant();
    },
    async *[Symbol.asyncIterator]() {
      for (const event of params.events ?? []) {
        yield event;
      }
    },
  } as unknown as AssistantMessageEventStream;
}

function makeReq(body: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json", ...headers };
  req.push(JSON.stringify(body));
  req.complete = true;
  req.push(null);
  return req;
}

function makeRes(): ServerResponse & { bodyText: () => string } {
  const chunks: Buffer[] = [];
  let headersSent = false;
  const writable = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  const res = Object.assign(writable, {
    statusCode: 200,
    get headersSent() {
      return headersSent;
    },
    setHeader: () => res,
    getHeader: () => undefined,
    removeHeader: () => {},
    writeHead: (status: number) => {
      res.statusCode = status;
      headersSent = true;
      return res;
    },
    bodyText: () => Buffer.concat(chunks).toString("utf8"),
  }) as unknown as ServerResponse & { bodyText: () => string };
  return res;
}

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "translated-pin-"));
  setPlayerOneDbPathForTests(join(tempDir, "1p.db"));
  migratePlayerOneDb(getPlayerOneDb());
  setUsageDbPathForTests(join(tempDir, "usage.db"));
  forgetStickyAccountsForTests();
  resetHarnessTurnOriginsForTests();
  setHarnessPlacerForTests(({ listed }) => listed[0]);
  world.recordedPins.length = 0;
  world.clearedPins.length = 0;
  world.resolve.mockReset();
  world.run.mockReset();
  world.store = {
    version: 1,
    profiles: {
      "kimi:a": { type: "oauth", provider: "kimi", access: "ta", refresh: "ra", expires: Date.now() + HOUR },
      "kimi:b": { type: "oauth", provider: "kimi", access: "tb", refresh: "rb", expires: Date.now() + HOUR },
    },
    order: { kimi: ["kimi:a", "kimi:b"] },
    agentUse: {
      "kimi:a": { allowed: true, by: "operator", at: AT },
      "kimi:b": { allowed: true, by: "operator", at: AT },
    },
  } as unknown as AuthProfileStore;
});

afterEach(() => {
  setHarnessPlacerForTests(undefined);
  forgetStickyAccountsForTests();
  resetHarnessTurnOriginsForTests();
  closeUsageDb();
  closePlayerOneDb();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("/v1/chat/completions holds the harness pin and records the serving account (T-cfaebc89adb2)", () => {
  it("serves Kimi Code from its session pin rather than the account model resolution picked, and records the conversation pin on 200", async () => {
    const sessionKey = "agent:kimi:acp:1";
    world.caller = {
      keyId: KEY.id,
      sessionKey,
      harness: "kimi",
      accounts: { kimi: "kimi:b" },
    };
    // Model resolution picked `kimi:a` (which is also in the list), while the session pin is `kimi:b`.
    world.resolve.mockResolvedValueOnce(resolvedModel("kimi:a"));
    world.run.mockReturnValueOnce(makeStream({ result: assistant("from b") }));

    const req = makeReq({
      model: "kimi/kimi-k2.5",
      prompt_cache_key: "session_kimi_1",
      messages: [{ role: "user", content: "hi" }],
    });
    const res = makeRes();
    await handleProtocolProxyChatRequest(req, res, { apiKey: KEY });

    expect(res.statusCode).toBe(200);
    expect(world.run).toHaveBeenCalledWith(
      expect.objectContaining({
        resolved: expect.objectContaining({ profileId: "kimi:b", apiKey: "key-kimi:b" }),
      }),
    );
    expect(stickyAccountOf(KEY.id, "kimi", "session_kimi_1")).toBe("kimi:b");
    expect(world.recordedPins).toEqual([
      { sessionKey, provider: "kimi", profileId: "kimi:b", conversation: "session_kimi_1" },
    ]);
  });

  it("streams OpenCode from its pinned account using x-session-id and records the serving account on done", async () => {
    const sessionKey = "agent:opencode:acp:1";
    world.caller = {
      keyId: KEY.id,
      sessionKey,
      harness: "opencode",
      accounts: { kimi: "kimi:b" },
    };
    world.resolve.mockResolvedValueOnce(resolvedModel("kimi:a"));
    const final = assistant("streamed");
    world.run.mockReturnValueOnce(
      makeStream({
        events: [
          { type: "text_delta", contentIndex: 0, delta: "streamed", partial: final } as AssistantMessageEvent,
          { type: "done", reason: "stop", message: final } as AssistantMessageEvent,
        ],
      }),
    );

    const req = makeReq(
      {
        model: "kimi/kimi-k2.5",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
      { "x-session-id": "ses_open_1" },
    );
    const res = makeRes();
    await handleProtocolProxyChatRequest(req, res, { apiKey: KEY });

    expect(res.statusCode).toBe(200);
    expect(world.run).toHaveBeenCalledWith(
      expect.objectContaining({
        resolved: expect.objectContaining({ profileId: "kimi:b", apiKey: "key-kimi:b" }),
      }),
    );
    expect(world.recordedPins).toEqual([
      { sessionKey, provider: "kimi", profileId: "kimi:b", conversation: "ses_open_1" },
    ]);
  });

  it("does not record the serving account when the upstream call fails", async () => {
    const sessionKey = "agent:kimi:acp:err";
    world.caller = {
      keyId: KEY.id,
      sessionKey,
      harness: "kimi",
      accounts: {},
    };
    world.resolve.mockResolvedValueOnce(resolvedModel("kimi:a"));
    world.run.mockReturnValueOnce(makeStream({ error: new Error("upstream boom") }));

    const req = makeReq({
      model: "kimi/kimi-k2.5",
      prompt_cache_key: "session_err",
      messages: [{ role: "user", content: "hi" }],
    });
    const res = makeRes();
    await handleProtocolProxyChatRequest(req, res, { apiKey: KEY });

    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(world.recordedPins).toEqual([]);
  });

  it("never picks an account whose agent-use switch is off on an agent turn, even when the session pin names it (#499)", async () => {
    const sessionKey = "agent:kimi:acp:off";
    world.caller = {
      keyId: KEY.id,
      sessionKey,
      harness: "kimi",
      accounts: { kimi: "kimi:b" },
    };
    // Turn `kimi:b` OFF for agent turns; keep `kimi:a` ON.
    world.store.agentUse = {
      "kimi:a": { allowed: true, by: "operator", at: AT },
      "kimi:b": { allowed: false, by: "operator", at: AT },
    };
    // Agent turn (not a person's own chat).
    const releaseAgentTurn = holdHarnessTurnOrigin({
      sessionKey,
      runId: "run-agent",
      origin: { origin: "cron", passedOn: false },
      personsOwnChat: false,
    });
    try {
      // Model resolution also returned the off account `kimi:b`.
      world.resolve.mockResolvedValueOnce(resolvedModel("kimi:b"));
      world.run.mockReturnValueOnce(makeStream({ result: assistant("from allowed a") }));

      const req = makeReq({
        model: "kimi/kimi-k2.5",
        prompt_cache_key: "session_off_1",
        messages: [{ role: "user", content: "hi" }],
      });
      const res = makeRes();
      await handleProtocolProxyChatRequest(req, res, { apiKey: KEY });

      expect(res.statusCode).toBe(200);
      expect(world.run).toHaveBeenCalledWith(
        expect.objectContaining({
          resolved: expect.objectContaining({ profileId: "kimi:a", apiKey: "key-kimi:a" }),
        }),
      );
      expect(world.recordedPins).toEqual([
        { sessionKey, provider: "kimi", profileId: "kimi:a", conversation: "session_off_1" },
      ]);
    } finally {
      releaseAgentTurn();
    }

    // And when EVERY account is off for an agent turn, refuse 503 and never run upstream.
    world.store.agentUse = {
      "kimi:a": { allowed: false, by: "operator", at: AT },
      "kimi:b": { allowed: false, by: "operator", at: AT },
    };
    world.caller = {
      keyId: KEY.id,
      sessionKey,
      harness: "kimi",
      accounts: { kimi: "kimi:b" },
    };
    world.resolve.mockResolvedValueOnce(resolvedModel("kimi:b"));
    world.run.mockClear();

    const reqAllOff = makeReq({
      model: "kimi/kimi-k2.5",
      prompt_cache_key: "session_off_2",
      messages: [{ role: "user", content: "hi" }],
    });
    const resAllOff = makeRes();
    await handleProtocolProxyChatRequest(reqAllOff, resAllOff, { apiKey: KEY });

    expect(resAllOff.statusCode).toBe(503);
    expect(world.run).not.toHaveBeenCalled();
  });

  it("still holds the pin on an off-for-agents account during a person's own chat (#499)", async () => {
    const sessionKey = "agent:kimi:acp:own-chat";
    world.caller = {
      keyId: KEY.id,
      sessionKey,
      harness: "kimi",
      accounts: { kimi: "kimi:b" },
    };
    world.store.agentUse = {
      "kimi:a": { allowed: true, by: "operator", at: AT },
      "kimi:b": { allowed: false, by: "operator", at: AT },
    };
    const releaseOwnChat = holdHarnessTurnOrigin({
      sessionKey,
      runId: "run-person",
      origin: { origin: "operator", passedOn: false },
      personsOwnChat: true,
    });
    try {
      world.resolve.mockResolvedValueOnce(resolvedModel("kimi:a"));
      world.run.mockReturnValueOnce(makeStream({ result: assistant("from pinned b") }));

      const req = makeReq({
        model: "kimi/kimi-k2.5",
        prompt_cache_key: "session_person_1",
        messages: [{ role: "user", content: "hi" }],
      });
      const res = makeRes();
      await handleProtocolProxyChatRequest(req, res, { apiKey: KEY });

      expect(res.statusCode).toBe(200);
      expect(world.run).toHaveBeenCalledWith(
        expect.objectContaining({
          resolved: expect.objectContaining({ profileId: "kimi:b", apiKey: "key-kimi:b" }),
        }),
      );
      expect(world.recordedPins).toEqual([
        { sessionKey, provider: "kimi", profileId: "kimi:b", conversation: "session_person_1" },
      ]);
    } finally {
      releaseOwnChat();
    }
  });

  it("still returns 200 when servingPool.served throws during post-reply bookkeeping", async () => {
    const sessionKey = "agent:kimi:acp:served-throws";
    world.caller = {
      keyId: KEY.id,
      sessionKey,
      harness: "kimi",
      accounts: { kimi: "kimi:b" },
      waitingUntil: Date.now() + 60_000,
    };
    world.resolve.mockResolvedValueOnce(resolvedModel("kimi:a"));
    world.run.mockReturnValueOnce(makeStream({ result: assistant("reply survived bookkeeping error") }));
    world.clearSessionWaiting.mockClear();
    world.clearSessionWaiting.mockRejectedValueOnce(new Error("session store locked"));

    const req = makeReq({
      model: "kimi/kimi-k2.5",
      prompt_cache_key: "session_served_throws",
      messages: [{ role: "user", content: "hi" }],
    });
    const res = makeRes();
    await handleProtocolProxyChatRequest(req, res, { apiKey: KEY });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.bodyText()).choices[0].message.content).toBe("reply survived bookkeeping error");
    expect(world.clearSessionWaiting).toHaveBeenCalledTimes(1);
  });
});
