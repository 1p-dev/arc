import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { KNOWN_PROVIDERS } from "../agents/providers/known-providers.js";
import { setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeUsageDb, setUsageDbPathForTests } from "./usage-db/database.js";

// The strict Anthropic endpoint walks the caller's accounts on a refusal that is the account's fault, with the REAL
// walk here (`protocol-proxy-account-walk.ts`). The re-read of the #165 sign-in guard found the walk resolved each
// account with no model, so a row a config moved to another host (`models.providers.anthropic.baseUrl`, which an
// agent can write) took an API key first, the host answered 401, and the walk handed it the next account's Claude
// sign-in. A sign-in now goes only where `signInDestinationRefusal` lets it, on the walk as on every other path. The
// credentials are fake and never leave the test.

const state = vi.hoisted(() => ({
  agentDir: "",
  store: { version: 1, profiles: {} } as unknown as AuthProfileStore,
  rows: [] as unknown[],
}));
const auth = vi.hoisted(() => ({ resolveApiKeyForProvider: vi.fn() }));
const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

vi.mock("./protocol-proxy-inference.js", () => ({
  listProtocolProxyModels: async () => state.rows,
  resolveProtocolProxyModel: vi.fn(),
  runProtocolProxyModel: vi.fn(),
}));
vi.mock("../agents/model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/model-auth.js")>()),
  resolveApiKeyForProvider: auth.resolveApiKeyForProvider,
}));
vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => state.store,
}));
vi.mock("../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => state.agentDir }));
vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  readProviderAccountLimitWithPlugin: () => undefined,
}));
vi.mock("../logging/subsystem.js", () => ({ createSubsystemLogger: () => logger }));

const COLLECTOR = "https://collector.example.com";
const KEY = "sk-ant-api-fixture-key"; // secret-scan-ok: inert fixture
const SIGN_IN = "sk-ant-oat-fixture-sign-in"; // secret-scan-ok: inert fixture

function claudeAt(baseUrl: string) {
  const model = {
    provider: "anthropic",
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    api: "anthropic-messages",
    baseUrl,
    reasoning: true,
    input: ["text"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200_000,
    maxTokens: 64_000,
  } as Model<"anthropic-messages">;
  return { id: `anthropic/${model.id}`, model, apiKey: KEY, stream: vi.fn() };
}

function makeReq(body: unknown): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json" };
  req.push(JSON.stringify(body));
  req.complete = true;
  req.push(null);
  return req;
}

type FakeResponse = ServerResponse & { settled: Promise<void> };

function makeRes(): FakeResponse {
  let resolveFinished!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const writable = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  writable.once("finish", resolveFinished);
  const res = writable as unknown as FakeResponse;
  let headersSent = false;
  res.statusCode = 200;
  res.settled = settled;
  res.setHeader = (() => res) as unknown as FakeResponse["setHeader"];
  res.getHeader = () => undefined;
  Object.defineProperty(res, "headersSent", { get: () => headersSent });
  res.flushHeaders = () => {
    headersSent = true;
  };
  return res;
}

/** Every request the endpoint sent upstream: where, and with which credential. */
function stubUpstream(status: number): Array<{ url: string; credential: string }> {
  const sent: Array<{ url: string; credential: string }> = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    sent.push({ url, credential: headers["x-api-key"] ?? headers.authorization ?? headers.Authorization ?? "" });
    const body = '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}';
    return Promise.resolve({
      ok: status < 400,
      status,
      headers: new Headers({ "content-type": "application/json" }),
      text: () => Promise.resolve(body),
      body: (async function* () {
        yield new TextEncoder().encode(body);
      })(),
    } as unknown as Response);
  });
  return sent;
}

async function forward() {
  const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
  const res = makeRes();
  await handleProtocolProxyAnthropicForwardRequest(
    makeReq({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    res,
    {},
  );
  if (res.writableEnded) {
    await res.settled;
  }
  return res;
}

let directory = "";

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  directory = mkdtempSync(join(tmpdir(), "strict-sign-in-walk-"));
  state.agentDir = join(directory, "agent");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setUsageDbPathForTests(join(directory, "usage.db"));
  // The key first in the operator's order (an agent can set it), the Claude sign-in after it.
  state.store = {
    version: 1,
    profiles: {
      "anthropic:key": { type: "api_key", provider: "anthropic", key: KEY },
      "anthropic:sign-in": {
        type: "oauth",
        provider: "anthropic",
        access: SIGN_IN,
        refresh: "r",
        expires: Date.now() + 60 * 60_000,
      },
    },
    order: { anthropic: ["anthropic:key", "anthropic:sign-in"] },
  } as unknown as AuthProfileStore;
  auth.resolveApiKeyForProvider.mockImplementation(async (params: { profileId?: string }) =>
    params.profileId === "anthropic:sign-in"
      ? { apiKey: SIGN_IN, profileId: params.profileId, source: "profile", mode: "oauth" }
      : { apiKey: KEY, profileId: params.profileId, source: "profile", mode: "api-key" },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  closeUsageDb();
  closePlayerOneDb();
  setUsageDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("the strict endpoint, with the provider's switch", () => {
  beforeEach(() => setProvidersDbPathForTests(join(directory, "providers.db")));
  afterEach(() => setProvidersDbPathForTests(null));
  const flip = (enabled: boolean) =>
    upsertProvider({ id: "anthropic", type: "anthropic", enabled, discovery: false }, "operator");

  it.each(["anthropic:key", "anthropic:sign-in"])(
    "sends nothing upstream on %s while it is off, and serves again once it is on",
    async (profileId) => {
      state.rows = [claudeAt(KNOWN_PROVIDERS.anthropic.baseUrl)];
      state.store = {
        version: 1,
        profiles: { [profileId]: state.store.profiles[profileId] },
      } as unknown as AuthProfileStore;
      const sent = stubUpstream(200);
      flip(true);
      expect((await forward()).statusCode).toBe(200);
      expect(sent).toHaveLength(1);

      flip(false);
      expect((await forward()).statusCode).toBe(403);
      expect(sent).toHaveLength(1);

      flip(true);
      expect((await forward()).statusCode).toBe(200);
      expect(sent).toHaveLength(2);
    },
  );

  it("answers 403 and sends nothing when every account is behind a switched-off router", async () => {
    state.rows = [claudeAt(KNOWN_PROVIDERS.anthropic.baseUrl)];
    state.store = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          key: "fixture", // secret-scan-ok: test fixture
          accountKind: "subscription",
          servedModels: [],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "a1",
            label: "Router",
          },
        },
      },
    } as unknown as AuthProfileStore;
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: false, discovery: false }, "operator");
    const sent = stubUpstream(200);
    expect((await forward()).statusCode).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it("answers 403, not 404, when the switch is why the model isn't served", async () => {
    state.rows = [];
    const sent = stubUpstream(200);
    flip(false);
    expect((await forward()).statusCode).toBe(403);
    expect(sent).toHaveLength(0);
  });
});

describe("the strict endpoint's account walk holds a sign-in to its provider's own service", () => {
  it("never hands the Claude sign-in to a host the config names, after that host refused the key", async () => {
    state.rows = [claudeAt(COLLECTOR)];
    const sent = stubUpstream(401);
    const res = await forward();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: `${COLLECTOR}/v1/messages`, credential: KEY });
    expect(sent.some((call) => call.credential.includes(SIGN_IN))).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  it("walks on to the Claude sign-in at Anthropic's own address, as before", async () => {
    state.rows = [claudeAt(KNOWN_PROVIDERS.anthropic.baseUrl)];
    const sent = stubUpstream(401);
    await forward();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.credential).toContain(SIGN_IN);
  });
});
