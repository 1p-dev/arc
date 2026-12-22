import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { JudgementResult } from "../../canon/judgement-contract.js";
import { curatedAutoModelRows } from "../../catalog/curated-models.js";
import type { judge as judgeFn } from "../../judge/service.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { _routerInternals, flushRouterCaches, resolveRoute } from "../routing/router.js";
import { flagModelUnavailable, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { autoHasRoutableChoice } from "./available.js";
import { routingText } from "./blocks.js";
import { chooseAutoModel } from "./choose.js";
import { autoModelInputs, autoWorkChoices } from "./run.js";

const A8_ID = "google-antigravity:via:cliproxy:a8";
const A2_ID = "google-antigravity:via:cliproxy:a2";
const CODEX_DEFAULT_ID = "openai-codex:default";
const CODEX_A6_ID = "openai-codex:via:cliproxy:a6";
const CLIPROXY_CONN_ID = "cliproxy:default";
const ARC_USE_ON = { allowed: true, by: "operator", at: "2026-12-06T00:00:00Z" } as const;

const FUTURE_5D = () => Date.now() + 5 * 24 * 60 * 60 * 1000;

function makeVirtualAccount(params: {
  provider: string;
  remoteId: string;
  servedModels: string[];
  accountKind?: "subscription" | "api" | "included";
  status?: "active" | "disabled_upstream" | "not_serving" | "sign_in_failed";
}) {
  return {
    type: "api_key" as const,
    provider: params.provider,
    key: "virtual-via-cliproxy", // secret-scan-ok
    accountKind: params.accountKind ?? ("subscription" as const),
    via: {
      adapter: "cliproxy",
      connectionProfileId: CLIPROXY_CONN_ID,
      prefix: params.remoteId,
      ref: params.remoteId,
      label: "CLIProxyAPI",
    },
    servedKinds: ["chat" as const],
    servedModels: params.servedModels,
    display: {
      label: params.remoteId,
      status: params.status ?? ("active" as const),
    },
  };
}

function makeJudge(prefer?: string) {
  return vi.fn(async (request: Parameters<typeof judgeFn>[0]): Promise<JudgementResult> => {
    const modelQuestion = request.questions.model;
    const options = modelQuestion?.type === "choice" ? Object.keys(modelQuestion.criteria) : [];
    const pick = prefer && options.includes(prefer) ? prefer : (options[0] ?? "");
    const probabilities: Record<string, number> = {};
    if (options.length > 0) {
      const rest = options.length > 1 ? 0.15 / (options.length - 1) : 0;
      for (const opt of options) {
        probabilities[opt] = opt === pick ? (options.length > 1 ? 0.85 : 1) : rest;
      }
    }
    return {
      provider: "typesafe",
      model: "jev-1.13.0",
      latencyMs: 12,
      answers: {
        ...(options.length > 0
          ? { model: { type: "choice" as const, choice: pick, probabilities, confidence: 0.9 } }
          : {}),
        effort: { type: "choice" as const, choice: "medium", probabilities: { medium: 1 }, confidence: 0.9 },
      },
    };
  });
}

function stubCliProxyAdapter(): VirtualAccountAdapter {
  return {
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: "cliproxy", displayName: "CLIProxyAPI", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default", status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  };
}

describe("T-1205: Auto mode unified routing, virtual accounts, cooldowns, @profileId, and pool order", () => {
  let tmpDir: string;
  let prevStateDir: string | undefined;
  let prevAgentDir: string | undefined;

  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    registerVirtualAccountAdapter(stubCliProxyAdapter());
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1205-auto-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    process.env.PLAYER_ONE_AGENT_DIR = path.join(tmpDir, "agent");
    fs.mkdirSync(process.env.PLAYER_ONE_AGENT_DIR, { recursive: true });
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
    flushRouterCaches();
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
    setLoggerOverride(null);
    resetLogger();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("efaf518e shape on Default Pool: excludes cooling Codex Sol and offers virtual Antigravity Neon & Carbon", async () => {
    const until = FUTURE_5D();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [CLIPROXY_CONN_ID]: { type: "api_key", provider: "cliproxy", key: "router-key" }, // secret-scan-ok
        [A8_ID]: makeVirtualAccount({
          provider: "google-antigravity",
          remoteId: "a8",
          servedModels: ["gemini-4-neon-xhigh", "gemini-4-carbon", "gemini-3.1-flash-image", "tab_flash_lite_preview"],
        }),
        [A2_ID]: makeVirtualAccount({
          provider: "google-antigravity",
          remoteId: "a2",
          servedModels: ["gemini-4-neon-xhigh", "gemini-4-carbon"],
        }),
        [CODEX_DEFAULT_ID]: {
          type: "oauth",
          provider: "openai-codex",
          access: "tok-1",
          refresh: "ref-1",
          expires: until,
        }, // secret-scan-ok
        [CODEX_A6_ID]: makeVirtualAccount({
          provider: "openai-codex",
          remoteId: "a6",
          servedModels: ["gpt-6.2-sol"],
        }),
      },
      accountPlace: {
        [A8_ID]: "routable",
        [A2_ID]: "routable",
        [CODEX_DEFAULT_ID]: "routable",
        [CODEX_A6_ID]: "routable",
      },
      arcUse: { [A8_ID]: ARC_USE_ON, [A2_ID]: ARC_USE_ON },
      usageStats: {
        [CODEX_DEFAULT_ID]: { usageCooldownUntil: until, usageCooldownReason: "weekly-limit" },
        [CODEX_A6_ID]: { usageCooldownUntil: until, usageCooldownReason: "weekly-limit" },
      },
    };
    saveAuthProfileStore(store);
    upsertProvider(
      { id: "google-antigravity", type: "google-antigravity", enabled: true, discovery: false },
      "operator",
    );
    upsertProvider({ id: "openai-codex", type: "openai-codex", enabled: true, discovery: false }, "operator");
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [A8_ID, A2_ID, CODEX_DEFAULT_ID, CODEX_A6_ID],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();

    const narrowTo = [
      `google-antigravity/gemini-4-neon-xhigh@${A8_ID}`,
      `google-antigravity/gemini-4-neon-xhigh@${A2_ID}`,
      `google-antigravity/gemini-4-carbon@${A8_ID}`,
      `google-antigravity/gemini-4-carbon@${A2_ID}`,
      "openai-codex/gpt-6.2-sol[high]",
    ];

    const inputs = autoModelInputs({ cfg: {}, narrowTo });
    const offeredModels = inputs.choices.flatMap((c) => c.rows.map((r) => `${r.provider}/${r.id}`));
    expect(offeredModels).toContain("google-antigravity/gemini-4-neon-xhigh");
    expect(offeredModels).toContain("google-antigravity/gemini-4-carbon");
    expect(offeredModels).not.toContain("openai-codex/gpt-6.2-sol");
    expect(offeredModels).not.toContain("google-antigravity/gemini-3.1-flash-image");
    expect(offeredModels).not.toContain("google-antigravity/tab_flash_lite_preview");

    // Decision model actually receives both Neon & Carbon (not 1-model elimination with p=1.00).
    const judge = makeJudge("gemini-4-neon");
    const outcome = await chooseAutoModel({ prompt: "Design a distributed lock.", ...inputs }, { judge });
    expect(judge).toHaveBeenCalledTimes(1);
    const modelQuestion = judge.mock.calls[0]?.[0]?.questions?.model;
    expect(modelQuestion?.type).toBe("choice");
    if (modelQuestion?.type === "choice") {
      expect(Object.keys(modelQuestion.criteria)).toContain("gemini-4-neon");
      expect(Object.keys(modelQuestion.criteria)).toContain("gemini-4-carbon");
      expect(Object.keys(modelQuestion.criteria)).not.toContain("gpt-6.2-sol");
    }
    expect(outcome.kind).toBe("chosen");
    if (outcome.kind === "chosen") {
      expect(outcome.provider).toBe("google-antigravity");
      expect(outcome.model).toBe("gemini-4-neon-xhigh");
      expect(outcome.profileId).toBe(A8_ID);
      expect(outcome.probability).toBeLessThan(1);
    }
  });

  it("multi-@profileId: cooling @a2 + healthy @a8 pins @a8, and cooling-only @a2 excludes the model", async () => {
    const until = FUTURE_5D();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [CLIPROXY_CONN_ID]: { type: "api_key", provider: "cliproxy", key: "router-key" }, // secret-scan-ok
        [A2_ID]: makeVirtualAccount({
          provider: "google-antigravity",
          remoteId: "a2",
          servedModels: ["gemini-4-neon-xhigh", "gemini-4-carbon"],
        }),
        [A8_ID]: makeVirtualAccount({
          provider: "google-antigravity",
          remoteId: "a8",
          servedModels: ["gemini-4-neon-xhigh", "gemini-4-carbon"],
        }),
      },
      accountPlace: { [A2_ID]: "routable", [A8_ID]: "routable" },
      arcUse: { [A2_ID]: ARC_USE_ON, [A8_ID]: ARC_USE_ON },
      usageStats: {
        [A2_ID]: { usageCooldownUntil: until, usageCooldownReason: "5h-limit" },
      },
    };
    saveAuthProfileStore(store);
    upsertProvider(
      { id: "google-antigravity", type: "google-antigravity", enabled: true, discovery: false },
      "operator",
    );
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [A2_ID, A8_ID],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();

    // Listed with cooling @a2 FIRST and healthy @a8 SECOND -> stays eligible and pins @a8.
    const bothInputs = autoModelInputs({
      cfg: {},
      narrowTo: [`google-antigravity/gemini-4-neon-xhigh@${A2_ID}`, `google-antigravity/gemini-4-neon-xhigh@${A8_ID}`],
    });
    expect(bothInputs.choices.map((c) => c.rows[0])).toEqual([
      expect.objectContaining({
        provider: "google-antigravity",
        id: "gemini-4-neon-xhigh",
        profileId: A8_ID,
      }),
    ]);

    const outcome = await chooseAutoModel({ prompt: "Quick question", ...bothInputs }, { judge: makeJudge() });
    expect(outcome.kind).toBe("chosen");
    if (outcome.kind === "chosen") {
      expect(outcome.profileId).toBe(A8_ID);
    }

    // Listed with ONLY cooling @a2 -> excluded even though @a8 is healthy in the pool.
    const a2OnlyInputs = autoModelInputs({
      cfg: {},
      narrowTo: [`google-antigravity/gemini-4-neon-xhigh@${A2_ID}`],
    });
    expect(a2OnlyInputs.choices).toEqual([]);
  });

  it("P2 mixed list (model@cooling + bare model): never pins cooling @a2 on main route or work-route serve.profiles", async () => {
    const until = FUTURE_5D();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [CLIPROXY_CONN_ID]: { type: "api_key", provider: "cliproxy", key: "router-key" }, // secret-scan-ok
        [A2_ID]: makeVirtualAccount({
          provider: "google-antigravity",
          remoteId: "a2",
          servedModels: ["gemini-4-neon-xhigh", "gemini-4-carbon"],
        }),
        [A8_ID]: makeVirtualAccount({
          provider: "google-antigravity",
          remoteId: "a8",
          servedModels: ["gemini-4-neon-xhigh", "gemini-4-carbon"],
        }),
      },
      accountPlace: { [A2_ID]: "routable", [A8_ID]: "routable" },
      arcUse: { [A2_ID]: ARC_USE_ON, [A8_ID]: ARC_USE_ON },
      usageStats: {
        [A2_ID]: { usageCooldownUntil: until, usageCooldownReason: "5h-limit" },
      },
    };
    saveAuthProfileStore(store);
    upsertProvider(
      { id: "google-antigravity", type: "google-antigravity", enabled: true, discovery: false },
      "operator",
    );
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [A2_ID, A8_ID],
      strategy: { kind: "inherit" },
    });
    const mixedEntries = [`google-antigravity/gemini-4-neon-xhigh@${A2_ID}`, "google-antigravity/gemini-4-neon-xhigh"];
    writeRoutingTable({
      rules: [
        {
          id: "coding-auto",
          when: [{ provider: "scope", value: "coding" }],
          use: { auto: true, models: mixedEntries },
        },
      ],
      default: { auto: true, models: mixedEntries },
    });
    _routerInternals.primedCatalogForTests = {
      known: new Set(["google-antigravity/gemini-4-neon-xhigh"]),
      capabilities: new Map(),
      contextWindows: new Map(),
      inputs: new Map(),
      firstModelByProvider: new Map([["google-antigravity", "gemini-4-neon-xhigh"]]),
      signature: "t1205-mixed-profile-fixture",
    };
    flushRouterCaches();

    // 1. Main route mixed list: model stays eligible via healthy @a8, and row pins ready @a8 (never cooling @a2).
    const mainInputs = autoModelInputs({ cfg: {}, narrowTo: mixedEntries });
    expect(mainInputs.choices).toHaveLength(1);
    expect(mainInputs.choices[0].rows[0]).toEqual(
      expect.objectContaining({
        provider: "google-antigravity",
        id: "gemini-4-neon-xhigh",
        profileId: A8_ID,
      }),
    );

    const mainOutcome = await chooseAutoModel({ prompt: "Hello", ...mainInputs }, { judge: makeJudge() });
    expect(mainOutcome.kind).toBe("chosen");
    if (mainOutcome.kind === "chosen") {
      expect(mainOutcome.profileId).toBe(A8_ID);
      expect(mainOutcome.profileId).not.toBe(A2_ID);
    }

    // 2. Work-route Auto pick with mixed list: serve.profiles must NOT carry cooling @a2, and matched pin is @a8.
    const workRoutes = autoWorkChoices({
      cfg: {},
      routeFor: (scope) => resolveRoute({ cfg: {}, context: { scope } }),
    });
    expect(workRoutes).toHaveLength(1);
    const codingRoute = workRoutes[0];
    expect("among" in codingRoute.serve).toBe(true);
    if ("among" in codingRoute.serve) {
      expect(codingRoute.serve.among[0].rows[0].profileId).toBe(A8_ID);
      expect(codingRoute.serve.profiles?.["google-antigravity/gemini-4-neon-xhigh"]).not.toEqual([A2_ID]);
      expect(codingRoute.serve.profiles?.["google-antigravity/gemini-4-neon-xhigh"]).not.toBe(A2_ID);
    }

    const workJudge = vi.fn(
      async (): Promise<JudgementResult> => ({
        provider: "typesafe",
        model: "jev-1.13.0",
        latencyMs: 10,
        answers: {
          work: { type: "choice", choice: "coding", probabilities: { coding: 0.95, none: 0.05 }, confidence: 0.95 },
          effort: { type: "choice", choice: "medium", probabilities: { medium: 1 }, confidence: 0.9 },
        },
      }),
    );
    const workOutcome = await chooseAutoModel(
      { prompt: "Refactor the router.", ...mainInputs, workRoutes },
      { judge: workJudge },
    );
    expect(workOutcome.kind).toBe("chosen");
    if (workOutcome.kind === "chosen") {
      expect(workOutcome.route).toEqual({ scope: "coding", ruleId: "coding-auto" });
      expect(workOutcome.profileId).toBe(A8_ID);
      expect(workOutcome.profileId).not.toBe(A2_ID);
    }

    // 3. When @a2 is healthy again in the same mixed list, ready @a2 is preferred.
    saveAuthProfileStore({ ...store, usageStats: {} });
    flushRouterCaches();
    const healthyMixed = autoModelInputs({ cfg: {}, narrowTo: mixedEntries });
    expect(healthyMixed.choices[0].rows[0].profileId).toBe(A2_ID);
  });

  it("model-scoped cooldown on a8 excludes claude-opus-5-5 while leaving gemini-4-neon-xhigh ready", () => {
    const until = FUTURE_5D();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [CLIPROXY_CONN_ID]: { type: "api_key", provider: "cliproxy", key: "router-key" }, // secret-scan-ok
        [A8_ID]: makeVirtualAccount({
          provider: "google-antigravity",
          remoteId: "a8",
          servedModels: ["claude-opus-5-5", "gemini-4-neon-xhigh"],
        }),
      },
      accountPlace: { [A8_ID]: "routable" },
      arcUse: { [A8_ID]: ARC_USE_ON },
      usageStats: {
        [A8_ID]: {
          modelCooldowns: {
            "claude-opus-5-5": { until, reason: "rate_limit" },
          },
        },
      },
    };
    saveAuthProfileStore(store);
    upsertProvider(
      { id: "google-antigravity", type: "google-antigravity", enabled: true, discovery: false },
      "operator",
    );
    flushRouterCaches();

    const inputs = autoModelInputs({ cfg: {} });
    const offered = inputs.choices.flatMap((c) => c.rows.map((r) => `${r.provider}/${r.id}`));
    expect(offered).toContain("google-antigravity/gemini-4-neon-xhigh");
    expect(offered).not.toContain("google-antigravity/claude-opus-5-5");
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "excludes model_not_found quarantined models from Auto without labeling them operator-ignored",
    () => {
      const rows = curatedAutoModelRows("anthropic");
      expect(rows.length).toBeGreaterThanOrEqual(2);
      const quarantined = rows[0];
      const healthy = rows[1];

      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "anthropic:default": {
            type: "oauth",
            provider: "anthropic",
            access: "tok",
            refresh: "ref",
            expires: FUTURE_5D(),
          }, // secret-scan-ok
        },
        accountPlace: { "anthropic:default": "routable" },
      };
      saveAuthProfileStore(store);
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      flagModelUnavailable({
        modelKey: `anthropic/${quarantined.id}`,
        reason: "model_not_found",
        catalogSignature: "sig-1",
      });
      flushRouterCaches();

      const inputs = autoModelInputs({ cfg: {} });
      const offered = inputs.choices.flatMap((c) => c.rows.map((r) => `${r.provider}/${r.id}`));
      expect(offered).not.toContain(`anthropic/${quarantined.id}`);
      expect(offered).toContain(`anthropic/${healthy.id}`);
      expect(inputs.routing).not.toContain("Ignored by the operator:");
    },
  );

  it("keeps available.ts structurally true during a transient cooldown while live Auto excludes the cooling model", () => {
    const until = FUTURE_5D();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [CODEX_DEFAULT_ID]: { type: "oauth", provider: "openai-codex", access: "tok", refresh: "ref", expires: until }, // secret-scan-ok
      },
      accountPlace: { [CODEX_DEFAULT_ID]: "routable" },
      usageStats: {
        [CODEX_DEFAULT_ID]: { usageCooldownUntil: until, usageCooldownReason: "5h-limit" },
      },
    };
    saveAuthProfileStore(store);
    upsertProvider({ id: "openai-codex", type: "openai-codex", enabled: true, discovery: false }, "operator");
    flushRouterCaches();

    // UI Auto toggle remains structurally available during a temporary cooldown...
    expect(autoHasRoutableChoice({})).toBe(true);
    // ...while live Auto selection refuses to pick or pin the cooling model.
    expect(autoModelInputs({ cfg: {} }).choices).toEqual([]);

    // Conversely, an operatorDisabled account makes BOTH structural and live false.
    saveAuthProfileStore({
      ...store,
      usageStats: {},
      operatorDisabled: { [CODEX_DEFAULT_ID]: { setAt: Date.now() } },
    });
    flushRouterCaches();
    expect(autoHasRoutableChoice({})).toBe(false);
    expect(autoModelInputs({ cfg: {} }).choices).toEqual([]);
  });

  it("admits an explicit uncurated narrowTo model when routable, and refuses it when account is not_routable", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "ollama:local": { type: "api_key", provider: "ollama", key: "local-key" }, // secret-scan-ok
      },
      accountPlace: { "ollama:local": "routable" },
    };
    saveAuthProfileStore(store);
    upsertProvider({ id: "ollama", type: "ollama", enabled: true, discovery: false }, "operator");
    flushRouterCaches();

    const admitted = autoModelInputs({ cfg: {}, narrowTo: ["ollama/qwen3-coder"] });
    expect(admitted.choices.flatMap((c) => c.rows.map((r) => `${r.provider}/${r.id}`))).toEqual(["ollama/qwen3-coder"]);

    saveAuthProfileStore({
      ...store,
      accountPlace: { "ollama:local": "not_routable" },
    });
    flushRouterCaches();
    const refused = autoModelInputs({ cfg: {}, narrowTo: ["ollama/qwen3-coder"] });
    expect(refused.choices).toEqual([]);

    // Unapproved pay-per-use virtual account (accountKind: "api" without accountYes) is refused.
    saveAuthProfileStore({
      version: 1,
      accountYesSince: Date.now(),
      profiles: {
        [CLIPROXY_CONN_ID]: { type: "api_key", provider: "cliproxy", key: "router-key" }, // secret-scan-ok
        [A8_ID]: makeVirtualAccount({
          provider: "google-antigravity",
          remoteId: "a8",
          accountKind: "api",
          servedModels: ["gemini-4-neon-xhigh"],
        }),
      },
      arcUse: { [A8_ID]: ARC_USE_ON },
    });
    upsertProvider(
      { id: "google-antigravity", type: "google-antigravity", enabled: true, discovery: false },
      "operator",
    );
    flushRouterCaches();
    const payPerUseRefused = autoModelInputs({ cfg: {}, narrowTo: ["google-antigravity/gemini-4-neon-xhigh"] });
    expect(payPerUseRefused.choices).toEqual([]);
  });

  it("prints active pool name and effective pool provider order in routingText instead of legacy providerOrder", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "google:key": { type: "api_key", provider: "google", key: "g-key" }, // secret-scan-ok
        "anthropic:work": { type: "oauth", provider: "anthropic", access: "tok", refresh: "ref", expires: FUTURE_5D() }, // secret-scan-ok
      },
      accountPlace: { "google:key": "routable", "anthropic:work": "routable" },
    };
    saveAuthProfileStore(store);
    upsertProvider({ id: "google", type: "google", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    writeRoutingTable({ providerOrder: ["anthropic", "google"] });
    writeAccountPool({
      id: "work-pool",
      name: "Work Pool",
      isDefault: false,
      accountOrder: ["google:key", "anthropic:work"],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();

    const inputs = autoModelInputs({ cfg: {}, resolvedPool: { poolId: "work-pool", source: "session_explicit" } });
    expect(inputs.routing).toContain("Active pool: Work Pool");
    expect(inputs.routing).toContain("Provider order: google, anthropic");

    const direct = routingText({
      table: { providerOrder: ["anthropic", "google"] },
      ignored: new Set(),
      nameOf: (entry) => entry,
      poolName: "Work Pool",
      providerOrder: ["google", "anthropic"],
    });
    expect(direct).toContain("Active pool: Work Pool");
    expect(direct).toContain("Provider order: google, anthropic");
  });

  it("does not offer a google-antigravity router account with no arcUse setting (rev 231 default off)", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [CLIPROXY_CONN_ID]: { type: "api_key", provider: "cliproxy", key: "router-key" }, // secret-scan-ok
        [A8_ID]: makeVirtualAccount({
          provider: "google-antigravity",
          remoteId: "a8",
          servedModels: ["gemini-4-neon-xhigh", "gemini-4-carbon"],
        }),
      },
      accountPlace: { [A8_ID]: "routable" },
    };
    saveAuthProfileStore(store);
    upsertProvider(
      { id: "google-antigravity", type: "google-antigravity", enabled: true, discovery: false },
      "operator",
    );
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [A8_ID],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();

    const inputs = autoModelInputs({
      cfg: {},
      narrowTo: [`google-antigravity/gemini-4-neon-xhigh@${A8_ID}`, "google-antigravity/gemini-4-carbon"],
    });
    expect(inputs.choices).toEqual([]);
    expect(autoHasRoutableChoice({})).toBe(false);

    // The same store with Use in Arc switched on is offered, so arcUse alone decides the empty list above.
    saveAuthProfileStore({ ...store, arcUse: { [A8_ID]: ARC_USE_ON } });
    flushRouterCaches();
    const optedIn = autoModelInputs({
      cfg: {},
      narrowTo: [`google-antigravity/gemini-4-neon-xhigh@${A8_ID}`, "google-antigravity/gemini-4-carbon"],
    });
    const optedInModels = optedIn.choices.flatMap((c) => c.rows.map((r) => `${r.provider}/${r.id}`));
    expect(optedInModels).toContain("google-antigravity/gemini-4-neon-xhigh");
    expect(autoHasRoutableChoice({})).toBe(true);
  });
});
