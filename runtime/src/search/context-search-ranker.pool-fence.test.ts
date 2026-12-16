/**
 * End-to-end Account Pool fence verification for decision-model selection,
 * automatic failover, hydrated search preparation, and chat-ranker fallback.
 *
 * Uses a real `routing.db` (`account_pools` + `agent_pools`) and real temp
 * `auth-profiles.json` store with zero mocks of routing, provider-access,
 * helper-model, or judge modules. Only wire transports (`globalThis.fetch` and
 * `completeSimpleText`) are stubbed so every assertion proves what keys and
 * models would actually be dispatched.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import * as poolFenceSeen from "../agents/routing/pool-fence-seen.js";
import { writeAccountPool, writeAgentPool } from "../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { judge, prepareJudgeTarget, resolveJudgementTarget } from "../judge/service.js";
import { type Candidate } from "./context-search-candidates.js";
import { createRankedSearchDeps } from "./context-search-ranker.runtime.js";
import { assignCandidateKeys, renderRankingFailure } from "./context-search-rankers.js";
import { createHydratedJudge } from "./hydrate/judge.runtime.js";

const completeSimpleTextMock = vi.fn();

vi.mock("../agents/simple-completion.js", () => ({
  completeSimpleText: (...args: unknown[]) => completeSimpleTextMock(...args),
}));

const TYPESAFE_NO_CREDITS_BODY = {
  detail: {
    error_type: "insufficient_credits",
    message:
      "Your organization has no available TypeSafe API credits. Please add more credits at https://console.typesafe.ai/settings/billing",
  },
};

const KEYED = assignCandidateKeys([
  {
    kind: "memory",
    id: "pool-fencing-note",
    label: "Pool fencing note",
    text: "Pools are the payer boundary; Default Pool is an ordinary pool.",
    source: "fold:arc",
    sources: ["fold:arc"],
    budgetSource: "fold",
  } satisfies Candidate,
]);

type WireCall = {
  url: string;
  apiKey: string | null;
};

function readHeader(headers: HeadersInit | undefined, name: string): string | null {
  const lower = name.toLowerCase();
  if (!headers) {
    return null;
  }
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === lower);
    return found ? found[1] : null;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return null;
}

function extractApiKey(headers: HeadersInit | undefined): string | null {
  const auth = readHeader(headers, "authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const goog = readHeader(headers, "x-goog-api-key");
  if (goog) {
    return goog.trim();
  }
  const xApiKey = readHeader(headers, "x-api-key");
  return xApiKey ? xApiKey.trim() : null;
}

function noulAnswersForBody(
  bodyText: string | undefined,
  score = 0.91,
): Record<string, { type: "noul"; noul: number }> {
  const parsed = bodyText ? (JSON.parse(bodyText) as { questions?: Record<string, unknown> }) : {};
  const answers: Record<string, { type: "noul"; noul: number }> = {};
  for (const key of Object.keys(parsed.questions ?? {})) {
    answers[key] = { type: "noul", noul: score };
  }
  return answers;
}

describe("context_search ranking & judge failover pool fence", () => {
  let root: string;
  let agentDir: string;
  let previousSingleStore: string | undefined;
  let wireCalls: WireCall[];
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  function writeAuthStore(profiles: Record<string, { type: "api_key"; provider: string; key: string }>): void {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  function installFetchStub(
    handlers: {
      failKeys?: ReadonlySet<string>;
    } = {},
  ): void {
    wireCalls = [];
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const apiKey = extractApiKey(init?.headers); // secret-scan-ok: reads Authorization header sent by mock fetch
      wireCalls.push({ url, apiKey });
      if (apiKey && handlers.failKeys?.has(apiKey)) {
        return new Response(JSON.stringify(TYPESAFE_NO_CREDITS_BODY), {
          status: 402,
          headers: { "content-type": "application/json" },
        });
      }
      const bodyText = typeof init?.body === "string" ? init.body : undefined;
      const parsed = bodyText ? (JSON.parse(bodyText) as { model?: string }) : {};
      return new Response(
        JSON.stringify({
          model: parsed.model ?? "mock-decision-model",
          answers: noulAnswersForBody(bodyText),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
  }

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "search-ranker-pool-fence-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    completeSimpleTextMock.mockReset();
    wireCalls = [];
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    setRoutingDbPathForTests(null);
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("never picks a Default-only decision model on a named-pool turn; goes to the pool's chat fallback (and 'Nothing ranked.' if chat fails)", async () => {
    writeAuthStore({
      "typesafe:default": { type: "api_key", provider: "typesafe", key: "ts-default-key" },
      "openai:default": { type: "api_key", provider: "openai", key: "oa-default-key" },
      "anthropic:g1": { type: "api_key", provider: "anthropic", key: "anth-g1-key" },
    });
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["typesafe:default", "openai:default"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-g1",
      name: "G1 Pool",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool("agent-g1", "pool-g1");
    installFetchStub();

    const cfg: PlayerOneConfig = {};

    // Sanity assert (non-vacuous): Default turns (explicit poolId: "default" AND unset) DO pick Default-only TypeSafe.
    const defaultExplicit = createRankedSearchDeps({
      agentId: "main",
      agentDir,
      config: cfg,
      poolId: "default",
      modelProvider: "openai",
      modelId: "gpt-6-mini",
    });
    expect(defaultExplicit.chooseRanker()).toMatchObject({
      kind: "judgement",
      step: "judgement",
      provider: "typesafe",
    });
    const defaultUnset = createRankedSearchDeps({
      agentId: "main",
      agentDir,
      config: cfg,
      modelProvider: "openai",
      modelId: "gpt-6-mini",
    });
    expect(defaultUnset.chooseRanker()).toMatchObject({
      kind: "judgement",
      step: "judgement",
      provider: "typesafe",
    });
    const defaultRun = await defaultExplicit.runRanker(defaultExplicit.chooseRanker()!, "pool fencing", KEYED);
    expect(defaultRun.ok).toBe(true);
    expect(wireCalls.map((c) => c.apiKey)).toEqual(["ts-default-key"]);

    // Named-pool turn (both via explicit poolId and via agent pool binding): skips Default-only TypeSafe & OpenAI,
    // selects G1's own chat model, and sends zero requests to Default accounts.
    wireCalls.length = 0;
    completeSimpleTextMock.mockResolvedValueOnce('{"c01": 0.9}');

    const g1Deps = createRankedSearchDeps({
      agentId: "agent-g1",
      agentDir,
      config: cfg,
      modelProvider: "anthropic",
      modelId: "claude-haiku-4-5",
    });
    const g1Choice = g1Deps.chooseRanker();
    expect(g1Choice).toMatchObject({ kind: "chat", provider: "anthropic" });
    expect(g1Choice?.provider).not.toBe("typesafe");
    expect(g1Choice?.provider).not.toBe("openai");

    const g1Run = await g1Deps.runRanker(g1Choice!, "pool fencing", KEYED);
    expect(g1Run).toMatchObject({ ok: true, scores: new Map([["c01", 0.9]]) });
    expect(wireCalls).toEqual([]);
    expect(completeSimpleTextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "pool-g1",
        modelRef: expect.objectContaining({ provider: "anthropic" }),
      }),
    );

    // When G1's chat fallback also fails, search reports "Nothing ranked." with the cause.
    completeSimpleTextMock.mockRejectedValueOnce(new Error("Anthropic rate limit exceeded"));
    const failedRun = await g1Deps.runRanker(g1Choice!, "pool fencing", KEYED);
    expect(failedRun.ok).toBe(false);
    if (!failedRun.ok) {
      const rendered = renderRankingFailure(failedRun.reason);
      expect(rendered).toContain("Nothing ranked.");
      expect(rendered).toContain("Anthropic rate limit exceeded");
      expect(rendered).toContain("raw: true");
    }
  });

  it("never crosses into a Default-only decision model during automatic failover when a named pool's decision model runs out of credits", async () => {
    writeAuthStore({
      "openai:default": { type: "api_key", provider: "openai", key: "oa-default-key" },
      "typesafe:g1": { type: "api_key", provider: "typesafe", key: "ts-g1-key" },
      "anthropic:g1": { type: "api_key", provider: "anthropic", key: "anth-g1-key" },
    });
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:default"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-g1",
      name: "G1 Pool",
      isDefault: false,
      accountOrder: ["typesafe:g1", "anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    installFetchStub({ failKeys: new Set(["ts-g1-key"]) });

    const cfg: PlayerOneConfig = {};

    // Sanity assert: Default-only OpenAI IS chosen on a Default turn (both explicit "default" and unset).
    expect(resolveJudgementTarget({ cfg, agentDir, poolId: "default" })).toMatchObject({ provider: "openai" });
    expect(resolveJudgementTarget({ cfg, agentDir })).toMatchObject({ provider: "openai" });

    // G1 turn: first pick is G1's TypeSafe; when ts-g1-key returns 402 out-of-credits, failover MUST NOT
    // reach Default-only openai:default, and instead falls over to G1's chat ranker.
    completeSimpleTextMock.mockResolvedValueOnce('{"c01": 0.85}');
    const g1Deps = createRankedSearchDeps({
      agentId: "main",
      agentDir,
      config: cfg,
      poolId: "pool-g1",
      modelProvider: "anthropic",
      modelId: "claude-haiku-4-5",
    });
    const choice = g1Deps.chooseRanker();
    expect(choice).toMatchObject({ kind: "judgement", step: "judgement", provider: "typesafe" });

    const run = await g1Deps.runRanker(choice!, "pool failover", KEYED);
    expect(run).toMatchObject({ ok: true, kind: "chat", scores: new Map([["c01", 0.85]]) });
    // Only ts-g1-key was ever sent on the wire; oa-default-key was NEVER touched.
    expect(wireCalls.map((c) => c.apiKey)).toEqual(["ts-g1-key"]);
    expect(completeSimpleTextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "pool-g1",
        modelRef: expect.objectContaining({ provider: "anthropic" }),
      }),
    );

    // Confirm ts-g1-key was benched as billing on the auth store.
    clearRuntimeAuthProfileStoreSnapshots();
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(store.usageStats?.["typesafe:g1"]?.disabledReason).toBe("billing");

    // If G1's chat fallback ALSO fails, return "Nothing ranked." with the plain-words cause.
    // Unbench ts-g1-key to replay the full failover -> chat failure path.
    writeAuthStore({
      "openai:default": { type: "api_key", provider: "openai", key: "oa-default-key" },
      "typesafe:g1": { type: "api_key", provider: "typesafe", key: "ts-g1-key" },
      "anthropic:g1": { type: "api_key", provider: "anthropic", key: "anth-g1-key" },
    });
    wireCalls.length = 0;
    completeSimpleTextMock.mockRejectedValueOnce(new Error("chat fallback timed out"));
    const bothFailed = await g1Deps.runRanker(choice!, "pool failover", KEYED);
    expect(bothFailed.ok).toBe(false);
    expect(wireCalls.map((c) => c.apiKey)).toEqual(["ts-g1-key"]);
    if (!bothFailed.ok) {
      const rendered = renderRankingFailure(bothFailed.reason);
      expect(rendered).toContain("Nothing ranked.");
      expect(rendered).toContain("the decision model's account is out of credits");
      expect(rendered).toContain("chat fallback timed out");
    }
  });

  it("fails over to a second decision model inside the same named pool without touching Default-only decision models", async () => {
    writeAuthStore({
      "openai:default": { type: "api_key", provider: "openai", key: "oa-default-key" },
      "typesafe:g1": { type: "api_key", provider: "typesafe", key: "ts-g1-key" },
      "google:g1": { type: "api_key", provider: "google", key: "google-g1-key" },
    });
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:default"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-g1",
      name: "G1 Pool",
      isDefault: false,
      accountOrder: ["typesafe:g1", "google:g1"],
      strategy: { kind: "inherit" },
    });
    installFetchStub({ failKeys: new Set(["ts-g1-key"]) });

    const cfg: PlayerOneConfig = {};

    // Sanity assert: Default turn picks openai:default and never sees G1's accounts.
    expect(resolveJudgementTarget({ cfg, agentDir, poolId: "default" })).toMatchObject({ provider: "openai" });

    // G1 turn: ts-g1-key fails with 402 -> fails over to google-g1-key (never oa-default-key, never chat).
    const g1Deps = createRankedSearchDeps({
      agentId: "main",
      agentDir,
      config: cfg,
      poolId: "pool-g1",
    });
    const choice = g1Deps.chooseRanker();
    expect(choice).toMatchObject({ kind: "judgement", step: "judgement", provider: "typesafe" });

    const run = await g1Deps.runRanker(choice!, "in-pool failover", KEYED);
    expect(run).toMatchObject({ ok: true, provider: "google" });
    expect(wireCalls.map((c) => c.apiKey)).toEqual(["ts-g1-key", "google-g1-key"]);
    expect(completeSimpleTextMock).not.toHaveBeenCalled();
  });

  it("fences hydrated search prepareJudgeTarget, prepared-target reuse, and failover strictly to the turn's pool", async () => {
    writeAuthStore({
      "openai:default": { type: "api_key", provider: "openai", key: "oa-default-key" },
      "typesafe:g1": { type: "api_key", provider: "typesafe", key: "ts-g1-key" },
      "anthropic:g1": { type: "api_key", provider: "anthropic", key: "anth-g1-key" },
    });
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:default"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-g1",
      name: "G1 Pool",
      isDefault: false,
      accountOrder: ["typesafe:g1", "anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    installFetchStub({ failKeys: new Set(["ts-g1-key"]) });

    const cfg: PlayerOneConfig = {};

    // Sanity assert + cross-pool reuse guard: a target prepared for Default MUST NOT be reused on a G1 judge() call.
    const defaultTarget = resolveJudgementTarget({ cfg, agentDir, poolId: "default" });
    expect(defaultTarget).toMatchObject({ provider: "openai" });
    const preparedDefault = await prepareJudgeTarget({
      model: `${defaultTarget!.provider}/${defaultTarget!.model}`,
      automatic: true,
      cfg,
      agentDir,
      poolId: "default",
    });
    await expect(
      judge({
        state: { brief: "cross-pool guard" },
        questions: { q: { type: "noul", instructions: "Relevant?" } },
        model: `${defaultTarget!.provider}/${defaultTarget!.model}`,
        automatic: true,
        cfg,
        agentDir,
        poolId: "pool-g1",
        prepared: preparedDefault,
      }),
    ).rejects.toThrow();
    expect(wireCalls).toEqual([]);

    // Hydrated search on G1 turn: prepares ts-g1-key, gets 402, NEVER crosses to oa-default-key,
    // and fails over to G1's anthropic chat ranker.
    completeSimpleTextMock.mockResolvedValueOnce('{"c01": 0.88}');
    const g1Ctx = {
      agentId: "main",
      agentDir,
      config: cfg,
      poolId: "pool-g1",
      modelProvider: "anthropic",
      modelId: "claude-haiku-4-5",
    };
    const g1Ranker = createRankedSearchDeps(g1Ctx);
    const judgeGroup = createHydratedJudge(g1Ctx, g1Ranker);
    const result = await judgeGroup("memory", "hydrated pool fence", KEYED);

    expect(result).toMatchObject({ ok: true, scores: new Map([["c01", 0.88]]) });
    expect(wireCalls.map((c) => c.apiKey)).toEqual(["ts-g1-key"]);
    expect(completeSimpleTextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "pool-g1",
        modelRef: expect.objectContaining({ provider: "anthropic" }),
      }),
    );
  });

  it("enforces Default Pool parity: Default turns (explicit 'default' and unset) never reach a G1-only decision model on first pick or failover", async () => {
    writeAuthStore({
      "typesafe:default": { type: "api_key", provider: "typesafe", key: "ts-default-key" },
      "openai:g1": { type: "api_key", provider: "openai", key: "oa-g1-key" },
    });
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["typesafe:default"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-g1",
      name: "G1 Pool",
      isDefault: false,
      accountOrder: ["openai:g1"],
      strategy: { kind: "inherit" },
    });
    installFetchStub({ failKeys: new Set(["ts-default-key"]) });

    const cfg: PlayerOneConfig = {};

    // Sanity assert: G1 turn DOES pick openai:g1.
    expect(resolveJudgementTarget({ cfg, agentDir, poolId: "pool-g1" })).toMatchObject({ provider: "openai" });

    // Default turn (explicit poolId: "default"): ts-default-key fails 402 -> MUST NOT reach oa-g1-key.
    await expect(
      judge({
        state: { brief: "default parity" },
        questions: { q: { type: "noul", instructions: "Relevant?" } },
        cfg,
        agentDir,
        poolId: "default",
      }),
    ).rejects.toThrow();
    expect(wireCalls.map((c) => c.apiKey)).toEqual(["ts-default-key"]);

    // Restore store and verify Default turn with unset poolId behaves identically.
    writeAuthStore({
      "typesafe:default": { type: "api_key", provider: "typesafe", key: "ts-default-key" },
      "openai:g1": { type: "api_key", provider: "openai", key: "oa-g1-key" },
    });
    wireCalls.length = 0;
    await expect(
      judge({
        state: { brief: "default parity unset" },
        questions: { q: { type: "noul", instructions: "Relevant?" } },
        cfg,
        agentDir,
      }),
    ).rejects.toThrow();
    expect(wireCalls.map((c) => c.apiKey)).toEqual(["ts-default-key"]);
  });

  it("honours per-pool disabledKinds.judgement by skipping decision models in that pool and falling through to its chat fallback", () => {
    writeAuthStore({
      "typesafe:default": { type: "api_key", provider: "typesafe", key: "ts-default-key" },
      "typesafe:g1": { type: "api_key", provider: "typesafe", key: "ts-g1-key" },
      "anthropic:g1": { type: "api_key", provider: "anthropic", key: "anth-g1-key" },
    });
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["typesafe:default"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-g1",
      name: "G1 Pool",
      isDefault: false,
      accountOrder: ["typesafe:g1", "anthropic:g1"],
      disabledKinds: { judgement: true },
      strategy: { kind: "inherit" },
    });

    const cfg: PlayerOneConfig = {};

    // Sanity assert: Default turn still picks TypeSafe.
    expect(resolveJudgementTarget({ cfg, agentDir, poolId: "default" })).toMatchObject({ provider: "typesafe" });

    // G1 turn: judgement disabled in pool-g1 -> no decision model, goes straight to G1's chat ranker.
    expect(resolveJudgementTarget({ cfg, agentDir, poolId: "pool-g1" })).toBeNull();
    const g1Deps = createRankedSearchDeps({
      agentId: "main",
      agentDir,
      config: cfg,
      poolId: "pool-g1",
      modelProvider: "anthropic",
      modelId: "claude-haiku-4-5",
    });
    expect(g1Deps.chooseRanker()).toMatchObject({ kind: "chat", provider: "anthropic" });
  });

  it("respects per-pool account routability when Default's account is routable for judgement but the named pool's account of the same provider is kept out", () => {
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "typesafe:default": { type: "api_key", provider: "typesafe", key: "ts-default-key" },
          "typesafe:g1": { type: "api_key", provider: "typesafe", key: "ts-g1-key" },
          "google:g1": { type: "api_key", provider: "google", key: "google-g1-key" },
        },
        accountKindPlaces: {
          "typesafe:default": { places: { judgement: "routable" } },
          "typesafe:g1": { places: { judgement: "not_routable" } },
          "google:g1": { places: { judgement: "routable" } },
        },
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["typesafe:default"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-g1",
      name: "G1 Pool",
      isDefault: false,
      accountOrder: ["typesafe:g1", "google:g1"],
      strategy: { kind: "inherit" },
    });

    const cfg: PlayerOneConfig = {};

    // Sanity assert: Default's typesafe:default IS routable and chosen on Default turns.
    expect(resolveJudgementTarget({ cfg, agentDir, poolId: "default" })).toMatchObject({ provider: "typesafe" });

    // G1 turn: typesafe:g1 is kept out of judgement, so G1 skips TypeSafe and picks google:g1 directly.
    expect(resolveJudgementTarget({ cfg, agentDir, poolId: "pool-g1" })).toMatchObject({ provider: "google" });
  });
});
