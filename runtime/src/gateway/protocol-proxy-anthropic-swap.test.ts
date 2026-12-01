import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, type ModelHandle, useFixtureCatalogue } from "../../test/helpers/models.js";
import { clampEffortLevel, curatedRequestContract } from "../catalog/curated-models.js";
import { requestViolations } from "../catalog/request-contract-check.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeUsageDb, setUsageDbPathForTests } from "./usage-db/database.js";

// A strict Anthropic request served as another model than it names (the harness safety net, harness-pool/model-id.ts)
// carries a body built for the model it named: it is held to the row it reaches, and a request served as named is
// forwarded byte for byte as ever. The rows are the fixture's adaptive Claude-shaped rows, and each expectation is
// read from the row.

const inference = vi.hoisted(() => ({ list: vi.fn() }));
const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
const world = vi.hoisted(() => ({
  main: undefined as undefined | { provider: string; id: string },
  /** The routing profile the harness key's session is bound to, with the providers it serves. */
  profiled: undefined as
    | undefined
    | {
        profile: string;
        main?: string;
        provider: string;
        served: Array<{ id: string; provider?: string; names: object }>;
      },
}));
const HARNESS_KEY = "ak_harness_session";

vi.mock("./protocol-proxy-inference.js", () => ({
  listProtocolProxyModels: inference.list,
  resolveProtocolProxyModel: vi.fn(),
  runProtocolProxyModel: vi.fn(),
}));
// The caller is a harness session's key started on `world.main`; its pool is the plain walk, doubled with one account.
vi.mock("./harness-pool/caller.js", () => ({
  resolveHarnessCaller: (keyId?: string) =>
    keyId === HARNESS_KEY ? { keyId, sessionKey: "agent:main:harness", harness: "claude" } : undefined,
}));
vi.mock("../seat-keys/harness-session-registry.js", () => ({
  harnessSessionModelOfKey: (keyId: string) => (keyId === HARNESS_KEY ? world.main : undefined),
  // The session's routing profile, when a test binds one (`harness-pool/session-serving.ts`).
  harnessSessionModelsOfKey: (keyId: string) => (keyId === HARNESS_KEY ? world.profiled : undefined),
}));
vi.mock("./harness-pool/pool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./harness-pool/pool.js")>();
  return {
    ...actual,
    openHarnessPool: (params: Parameters<typeof actual.openHarnessPool>[0]) =>
      actual.openHarnessPool({ ...params, apiKeyId: undefined }),
  };
});
vi.mock("./protocol-proxy-account-walk.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./protocol-proxy-account-walk.js")>();
  return {
    ...actual,
    createAccountWalk: () => {
      let index = 0;
      return {
        next: async () => (index++ === 0 ? { isProbe: false, apiKey: "upstream-secret" } : undefined), // secret-scan-ok: test fixture
        attempts: () => index,
        store: { version: 1, profiles: {} },
        agentDir: "/test/agent",
        liftRestriction: () => {},
      };
    },
  };
});
vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  readProviderAccountLimitWithPlugin: () => undefined,
}));
vi.mock("../logging/subsystem.js", () => ({ createSubsystemLogger: () => logger }));

useFixtureCatalogue();

/** A row as the endpoint serves it. */
function served(row: ModelHandle) {
  const model = {
    provider: row.provider,
    id: row.id,
    name: row.row.name,
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.example",
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    contextWindow: row.row.contextWindow ?? 200_000,
    maxTokens: row.row.maxTokens ?? 64_000, // secret-scan-ok: output-token limit
  } as Model<"anthropic-messages">;
  return { id: row.ref, model, apiKey: "upstream-secret", stream: vi.fn() }; // secret-scan-ok: test fixture
}

/** What the served row's contract still finds refused in `body`; empty when the row takes it. */
function refused(row: ModelHandle, body: unknown): string[] {
  const contract = curatedRequestContract(row.provider, row.id, "anthropic-messages");
  expect(contract).toBeDefined();
  return contract ? requestViolations(contract, body) : [];
}

async function hold(row: ModelHandle, body: Record<string, unknown>) {
  const { holdSwappedAnthropicBody } = await import("./protocol-proxy-anthropic-swap.js");
  return holdSwappedAnthropicBody({ provider: row.provider, id: row.id, api: "anthropic-messages" }, body);
}

const messages = [{ role: "user", content: "hi" }];

describe("a body built for another model is held to the row it is served as", () => {
  it("sends a thinking budget to an adaptive row as adaptive thinking at the effort the budget stands for", async () => {
    const row = fixtureModel("shape-always");
    const body = {
      model: row.id,
      max_tokens: 32_000,
      temperature: 1,
      thinking: { type: "enabled", budget_tokens: 31_999 },
      messages,
    };
    const before = structuredClone(body);
    expect(refused(row, body).length).toBeGreaterThan(0);

    const held = await hold(row, body);

    expect(refused(row, held)).toEqual([]);
    // A budget past 16,384 tokens is a deep think: high, a level this row lists.
    expect(row.row.effort?.levels).toContain("high");
    expect(held.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(held.output_config).toEqual({ effort: "high" });
    expect(held).not.toHaveProperty("temperature");
    expect(held.messages).toBe(body.messages);
    // The caller's own object is not edited: a retry on another account starts from the same body.
    expect(body).toEqual(before);
  });

  it("puts an effort the row does not list on its ladder, keeping the thinking it came with or its absence", async () => {
    const row = fixtureModel("post-47-wide");
    const levels = row.row.effort?.levels ?? [];
    const spec = row.row.effort;
    expect(spec).toBeDefined();
    for (const effort of ["xhigh", "max"] as const) {
      expect(levels).not.toContain(effort);
      const expected = spec ? clampEffortLevel(effort, spec) : undefined;
      expect(levels).toContain(expected);
      for (const thinking of [{ type: "adaptive", display: "omitted" }, undefined]) {
        const body = {
          model: row.id,
          max_tokens: 8_000,
          output_config: { effort },
          messages,
          ...(thinking ? { thinking } : {}),
        };

        const held = await hold(row, body);

        expect(refused(row, held)).toEqual([]);
        expect(held.output_config).toEqual({ effort: expected });
        expect(held.thinking).toBe(thinking);
        expect(body.output_config).toEqual({ effort });
      }
    }
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringMatching(/evt=request-contract-held .*field=thinking .*model=player-one-fixture-l22\/post-47-wide/),
    );
  });

  it("lowers an output cap above the row's to the row's", async () => {
    const row = fixtureModel("shape-always");
    const cap = row.row.maxTokens ?? 0;
    expect(cap).toBeGreaterThan(0);
    const body = {
      model: row.id,
      max_tokens: cap * 4,
      thinking: { type: "enabled", budget_tokens: cap * 2 },
      messages,
    };

    const held = await hold(row, body);

    expect(refused(row, held)).toEqual([]);
    expect(held.max_tokens).toBe(cap);
    expect(held.thinking).toEqual({ type: "adaptive", display: "summarized" });
  });

  it("runs thinking off on a row that cannot switch it off at the row's lowest level", async () => {
    const row = fixtureModel("shape-always");
    expect(row.row.effort?.levels).not.toContain("off");
    const body = { model: row.id, max_tokens: 4_000, thinking: { type: "disabled" }, messages };

    const held = await hold(row, body);

    expect(refused(row, held)).toEqual([]);
    expect(held.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(held.output_config).toEqual({ effort: row.row.effort?.levels[0] });
  });

  it("holds an off setting's effort to the highest that setting accepts, on the row's own off setting", async () => {
    const row = fixtureModel("shape-between");
    const off = row.row.thinkingOff;
    expect(off?.maxEffort).toBeDefined();
    expect(off?.type).not.toBe("disabled");
    // The row's own off setting above its ceiling, and another off setting at the ceiling: both run at the ceiling.
    for (const [type, effort] of [
      [off?.type, "xhigh"],
      ["disabled", off?.maxEffort],
    ] as const) {
      const body = { model: row.id, max_tokens: 4_000, thinking: { type }, output_config: { effort }, messages };
      expect(refused(row, body).length).toBeGreaterThan(0);

      const held = await hold(row, body);

      expect(refused(row, held)).toEqual([]);
      expect(held.thinking).toEqual({ type: off?.type });
      expect(held.output_config).toEqual({ effort: off?.maxEffort });
    }
  });

  it("leaves thinking the row takes as it was built, and relaxes only what the row refuses", async () => {
    const row = fixtureModel("shape-always");
    expect(row.row.forcedToolChoice).toBe(false);
    const thinking = { type: "adaptive", display: "omitted" };
    const body = {
      model: row.id,
      max_tokens: 4_000,
      thinking,
      output_config: { effort: "medium" },
      tool_choice: { type: "any" },
      tools: [{ name: "read", input_schema: { type: "object" } }],
      messages,
    };

    const held = await hold(row, body);

    expect(refused(row, held)).toEqual([]);
    expect(held.thinking).toBe(thinking);
    expect(held.output_config).toEqual({ effort: "medium" });
    expect(held.tool_choice).toEqual({ type: "auto" });
  });

  it("sends a model with no catalogue row the body as it was built", async () => {
    const body = {
      model: "custom-model",
      max_tokens: 1_000_000,
      temperature: 0.2,
      thinking: { type: "enabled" },
      messages,
    };
    const { holdSwappedAnthropicBody } = await import("./protocol-proxy-anthropic-swap.js");

    const held = holdSwappedAnthropicBody(
      { provider: "custom-anthropic", id: "custom-model", api: "anthropic-messages" },
      body,
    );

    expect(held).toEqual(body);
  });
});

// ── The strict endpoint, end to end ─────────────────────────────────────────

function makeReq(raw: string): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json" };
  req.push(raw);
  req.complete = true;
  req.push(null);
  return req;
}

type FakeRes = ServerResponse & { settled: Promise<void>; headerMap: Map<string, unknown> };

function makeRes(): FakeRes {
  const headerMap = new Map<string, unknown>();
  let finish!: () => void;
  const settled = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const writable = new Writable({ write: (_chunk, _enc, cb) => cb() });
  writable.once("finish", finish);
  const res = writable as unknown as FakeRes;
  res.statusCode = 200;
  res.settled = settled;
  res.headerMap = headerMap;
  res.setHeader = ((name: string, value: unknown) => {
    headerMap.set(name.toLowerCase(), value);
    return res;
  }) as unknown as FakeRes["setHeader"];
  Object.defineProperty(res, "headersSent", { get: () => false });
  return res;
}

/** Forwards `raw` through the strict endpoint as `keyId` and returns the body and URL the upstream received. */
async function forward(
  raw: string,
  keyId?: string,
  route: "messages" | "count" = "messages",
): Promise<{ sent: string; url: string; status: number }> {
  const sent: string[] = [];
  const urls: string[] = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    urls.push(url);
    sent.push(typeof init.body === "string" ? init.body : "");
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      text: () => Promise.resolve("{}"),
      body: (async function* () {
        yield new TextEncoder().encode('{"type":"message","usage":{"input_tokens":1,"output_tokens":1}}');
      })(),
    } as unknown as Response);
  });
  const strict = await import("./protocol-proxy-anthropic-strict.js");
  const handle =
    route === "count"
      ? strict.handleProtocolProxyAnthropicCountTokensRequest
      : strict.handleProtocolProxyAnthropicForwardRequest;
  const res = makeRes();
  await handle(makeReq(raw), res, keyId ? { apiKey: { id: keyId, name: "harness" } } : {});
  await res.settled;
  return { sent: sent[0] ?? "", url: urls[0] ?? "", status: res.statusCode };
}

describe("the strict endpoint holds a body to its row on a swap, and only then", () => {
  let directory = "";
  const always = () => fixtureModel("shape-always");
  const budgetBody = (model: string) =>
    JSON.stringify({
      model,
      max_tokens: 32_000,
      temperature: 1,
      thinking: { type: "enabled", budget_tokens: 31_999 },
      messages,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    directory = mkdtempSync(join(tmpdir(), "anthropic-swap-"));
    setPlayerOneDbPathForTests(join(directory, "1p.db"));
    setUsageDbPathForTests(join(directory, "usage.db"));
    inference.list.mockResolvedValue([served(always())]);
    world.main = { provider: always().provider, id: always().id };
    world.profiled = undefined;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    closeUsageDb();
    closePlayerOneDb();
    setUsageDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  it("holds the body of a harness served its session's model in place of one the endpoint does not serve", async () => {
    // The counting route carries the same body, so it is held the same way.
    for (const route of ["messages", "count"] as const) {
      const { sent, status } = await forward(
        budgetBody("fixture-model-the-endpoint-does-not-serve"),
        HARNESS_KEY,
        route,
      );

      expect(status).toBe(200);
      const body = JSON.parse(sent) as Record<string, unknown>;
      expect(body.model).toBe(always().id);
      expect(refused(always(), body)).toEqual([]);
      expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(body).not.toHaveProperty("temperature");
    }
  });

  it("forwards a request served as named byte for byte, a harness's or anyone's, whatever the row refuses", async () => {
    const raw = budgetBody(always().id);
    expect(refused(always(), JSON.parse(raw))).not.toEqual([]);

    expect((await forward(raw, HARNESS_KEY)).sent).toBe(raw);
    expect((await forward(raw, HARNESS_KEY, "count")).sent).toBe(raw);
    expect((await forward(raw, "ak_someone_else")).sent).toBe(raw);
    expect((await forward(raw)).sent).toBe(raw);
  });

  // Review of lane W, finding 1: a session's key is held to its routing profile on the strict route too, which forwards
  // the body as it came, so a model of a provider outside the profile is refused there, never served as another.
  it("refuses a model outside its session's routing profile, on messages and on counting, and calls nothing", async () => {
    world.profiled = { profile: "gpt-coding", provider: "openai-codex", served: [{ id: "gpt-6.2-sol", names: {} }] };
    for (const route of ["messages", "count"] as const) {
      const { sent, status } = await forward(budgetBody(always().id), HARNESS_KEY, route);
      expect(status).toBe(403);
      expect(sent).toBe("");
    }
    // Another key, and a session whose profile serves the provider, are served as before.
    expect((await forward(budgetBody(always().id), "ak_someone_else")).status).toBe(200);
    world.profiled = { profile: "claude-code", provider: always().provider, served: [{ id: always().id, names: {} }] };
    expect((await forward(budgetBody(always().id), HARNESS_KEY)).status).toBe(200);
  });

  it("routes a harness session's bare id to its custom provider profile, follows main on mixed profiles, and still 403s outside the profile", async () => {
    const sharedId = always().id;
    const anthropicOnlyId = "claude-anthropic-only-fixture";
    const anthropicRow = {
      ...served(always()),
      id: `anthropic/${sharedId}`,
      model: { ...served(always()).model, provider: "anthropic" },
    };
    const anthropicOnlyRow = {
      ...served(always()),
      id: `anthropic/${anthropicOnlyId}`,
      model: { ...served(always()).model, provider: "anthropic", id: anthropicOnlyId },
    };
    const onePRow = {
      ...served(always()),
      id: `1p-provider/${sharedId}`,
      model: {
        ...served(always()).model,
        provider: "1p-provider",
        baseUrl: "https://providers.1p.dev",
      },
    };
    inference.list.mockResolvedValue([anthropicRow, anthropicOnlyRow, onePRow]);

    // 1p-provider-only profile: bare shared id forwards untouched to providers.1p.dev on messages and count_tokens.
    world.main = { provider: "1p-provider", id: sharedId };
    world.profiled = {
      profile: "one-p",
      main: sharedId,
      provider: "1p-provider",
      served: [{ id: sharedId, names: {} }],
    };
    const rawShared = budgetBody(sharedId);
    const msg = await forward(rawShared, HARNESS_KEY, "messages");
    expect(msg).toMatchObject({ status: 200, url: "https://providers.1p.dev/v1/messages", sent: rawShared });
    const count = await forward(rawShared, HARNESS_KEY, "count");
    expect(count).toMatchObject({
      status: 200,
      url: "https://providers.1p.dev/v1/messages/count_tokens",
      sent: rawShared,
    });

    // Models outside the 1p-provider-only profile (both bare anthropic-only and qualified anthropic/*) still 403.
    expect(await forward(budgetBody(anthropicOnlyId), HARNESS_KEY)).toMatchObject({ status: 403, url: "" });
    expect(await forward(budgetBody(`anthropic/${sharedId}`), HARNESS_KEY)).toMatchObject({ status: 403, url: "" });

    // Mixed profile follows the session's main provider.
    world.main = { provider: "1p-provider", id: sharedId };
    world.profiled = {
      profile: "mixed",
      main: sharedId,
      provider: "1p-provider",
      served: [
        { id: sharedId, provider: "anthropic", names: {} },
        { id: sharedId, provider: "1p-provider", names: {} },
      ],
    };
    expect(await forward(rawShared, HARNESS_KEY)).toMatchObject({
      status: 200,
      url: "https://providers.1p.dev/v1/messages",
    });

    world.main = { provider: "anthropic", id: sharedId };
    world.profiled = {
      profile: "mixed",
      main: sharedId,
      provider: "anthropic",
      served: [
        { id: sharedId, provider: "1p-provider", names: {} },
        { id: sharedId, provider: "anthropic", names: {} },
      ],
    };
    expect(await forward(rawShared, HARNESS_KEY)).toMatchObject({
      status: 200,
      url: "https://api.anthropic.example/v1/messages",
    });

    // Anthropic-only profile is unchanged.
    world.main = { provider: "anthropic", id: sharedId };
    world.profiled = {
      profile: "claude-code",
      main: sharedId,
      provider: "anthropic",
      served: [{ id: sharedId, names: {} }],
    };
    expect(await forward(rawShared, HARNESS_KEY)).toMatchObject({
      status: 200,
      url: "https://api.anthropic.example/v1/messages",
    });
  });
});
