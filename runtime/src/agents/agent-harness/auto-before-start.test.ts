import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import googlePlugin from "../../../extensions/google/index.js";
import openaiCodexPlugin from "../../../extensions/openai-codex/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { JudgementResult } from "../../canon/judgement-contract.js";
import { machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { curatedAutoModelRows } from "../../catalog/curated-models.js";
import { clearRuntimeConfigSnapshot, type PlayerOneConfig, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { RoutingListRef, RoutingPredicate } from "../../config/types.model-routing.js";
import type { judge as judgeFn } from "../../judge/service.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { recordRemovedAccounts } from "../routing/removed-accounts.js";
import { _routerInternals, flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { type StartHarnessDeps, startHarnessTeammate } from "../team-chat/start-harness.js";
import { __clearAllowlistCache } from "../tools/policy/allowlist.js";
import { currentTurnUseScope, runInTurnUseScope } from "../turn-use-scope.js";
import { askAutoAtStart } from "./auto-before-start.js";
import { type OpenHarnessChatDeps, openHarnessAgentChat } from "./open-chat.js";
import { resolveSessionStartTarget } from "./session-target-decision.js";

/**
 * A new chat with an ordinary agent on Auto pick, where a model of the agent's own route names a coding harness: Auto is
 * asked before the place is settled, and the model it picks says where the chat runs. The routing table, the pools, the
 * accounts and the ask are the real ones; the decision model and the harness process are doubled.
 */

const judge = vi.hoisted(() => vi.fn());
vi.mock("../../judge/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../judge/service.js")>()),
  judge,
}));
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin, googlePlugin, openaiCodexPlugin]);

type JudgeRequest = Parameters<typeof judgeFn>[0];

const [firstRow, secondRow] = curatedAutoModelRows("anthropic");
const agyRow = curatedAutoModelRows("google").find((row) => row.id === "gemini-4-neon");
const FIRST = `${firstRow?.provider}/${firstRow?.id}`;
const SECOND = `${secondRow?.provider}/${secondRow?.id}`;
const AGY_MODEL = `${agyRow?.provider}/${agyRow?.id}`;
const CHAT = "agent:planner:chat:11111111-1111-4111-8111-111111111111";
const OWN: RoutingPredicate[] = [{ provider: "agent", value: "planner" }];
const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"] as const;

const savedEnv = new Map<string, string | undefined>();
let root = "";
let cfg: PlayerOneConfig = {};

function route(use: RoutingListRef, when: RoutingPredicate[] = OWN): void {
  writeRoutingTable({ rules: [{ id: "agent-planner", when, use }], default: { models: [FIRST] } });
  flushRouterCaches();
}

function writePool(id: string, accountOrder: string[], allowedHarnesses: Array<"arc" | "claude" | "codex">): void {
  writeAccountPool({
    id,
    name: id,
    isDefault: id === "default",
    strategy: { kind: "inherit" },
    accountOrder,
    allowedHarnesses,
  });
}

/** The decision model picks `ref`, or answers nothing. */
function autoPicks(ref: string | undefined, effort: "low" | "medium" = "medium"): void {
  judge.mockImplementation(async (request: JudgeRequest): Promise<JudgementResult> => {
    const question = request.questions.model;
    const options = question?.type === "choice" ? Object.keys(question.criteria) : [];
    // An option is named by its model's family, or by its ref where the catalogue gives it none.
    const row = [firstRow, secondRow, agyRow].find((candidate) => `${candidate?.provider}/${candidate?.id}` === ref);
    const pick = ref ? options.find((option) => option === (row?.family ?? ref)) : undefined;
    if (ref && question && !pick) {
      throw new Error(`the test's pick ${ref} is not among the options: ${options.join(", ")}`);
    }
    return {
      provider: "typesafe",
      model: "decision-fixture",
      latencyMs: 5,
      answers: pick
        ? {
            model: { type: "choice" as const, choice: pick, probabilities: { [pick]: 1 }, confidence: 0.9 },
            effort: { type: "choice" as const, choice: effort, probabilities: { [effort]: 1 }, confidence: 0.9 },
          }
        : {},
    };
  });
}

/** Sends the chat's first message; answers what it became and what the harness was started with. */
async function open(
  params: Partial<Parameters<typeof openHarnessAgentChat>[0]> = {},
  entry?: SessionEntry,
  models?: OpenHarnessChatDeps["models"],
) {
  const initialize = vi.fn<OpenHarnessChatDeps["initialize"]>(async () => {});
  const opening = await openHarnessAgentChat(
    {
      cfg,
      sessionKey: CHAT,
      readEntry: () => entry,
      byPerson: true,
      prompt: "Refactor the billing module.",
      ...params,
    },
    { initialize, stampOperatorOrigin: async () => {}, ...(models ? { models } : {}) },
  );
  return { opening, started: initialize.mock.calls[0]?.[0] };
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "auto-before-start-"));
  const workspace = path.join(root, "workspaces", "planner");
  fs.mkdirSync(workspace, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = root;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  cfg = {
    acp: { enabled: true },
    agents: { list: [{ id: "main" }, { id: "planner", workspace, tools: { profile: "coding" } }] },
  };
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(cfg));
  setRuntimeConfigSnapshot(cfg);
  setPlayerOneDbPathForTests(path.join(root, "1p.db"));
  setRoutingDbPathForTests(path.join(root, "routing.db"));
  setProvidersDbPathForTests(path.join(root, "providers.db"));
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
  const plan = { type: "oauth" as const, provider: "anthropic", access: "tok", expires: Date.now() + 3_600_000 };
  saveAuthProfileStore({
    version: 1,
    profiles: { "anthropic:sub": plan, "anthropic:other": { ...plan, access: "tok-2" } },
    usageStats: {},
    accountPlace: { "anthropic:sub": "routable", "anthropic:other": "routable" },
  });
  flushRouterCaches();
  _routerInternals.primedCatalogForTests = {
    known: new Set([FIRST, SECOND]),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([["anthropic", firstRow?.id ?? ""]]),
    signature: "auto-before-start-fixture",
  };
  writePool("default", ["anthropic:sub"], ["arc", "claude", "codex"]);
  judge.mockReset();
  autoPicks(SECOND);
});

afterEach(() => {
  _routerInternals.primedCatalogForTests = null;
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  clearRuntimeConfigSnapshot();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

it("has two models of one provider to choose between", () => {
  expect(firstRow && secondRow && FIRST !== SECOND).toBe(true);
});

describe("Auto pick on the agent's own route", () => {
  it("starts the chat where the model it picked runs, on that model, as Auto's pick", async () => {
    route({ auto: true, models: [FIRST, `${SECOND}[harness=claude]`] });
    const { opening, started } = await open();
    expect(opening).toMatchObject({ kind: "opened" });
    expect(started).toMatchObject({ agent: "claude", model: SECOND, pinModel: true, modelInitiatedBy: "auto" });
    expect(started).not.toHaveProperty("modelRule");
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it("runs on Arc when the model it picked is not set to a harness, though the first one is", async () => {
    route({ auto: true, models: [`${FIRST}[harness=claude]`, SECOND] });
    const { opening, started } = await open();
    expect(started).toBeUndefined();
    // The caller writes this on the chat's row, so the chat's first turn asks no second time.
    expect(opening).toMatchObject({
      kind: "none",
      auto: {
        model: SECOND,
        row: {
          autoModelAsked: true,
          providerOverride: secondRow?.provider,
          modelOverride: secondRow?.id,
          modelInitiatedBy: "auto",
          autoModelChoice: { via: "auto", model: SECOND },
        },
      },
    });
  });

  it("is refused with the reason when the picked model's app can't start, and picks no second time", async () => {
    writePool("default", ["anthropic:sub"], ["arc"]);
    route({ auto: true, models: [FIRST, `${SECOND}[harness=claude]`] });
    const { opening, started } = await open();
    expect(opening).toMatchObject({
      kind: "refused",
      message: expect.stringContaining("does not allow Claude Code"),
    });
    expect(started).toBeUndefined();
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it("ends the start at a picked model whose entry names an account, and runs on no other one", async () => {
    route({ auto: true, models: [FIRST, `${SECOND}@anthropic:sub[harness=claude]`, `${SECOND}[harness=arc]`] });
    const { opening, started } = await open();
    expect(opening).toMatchObject({ kind: "refused", message: expect.stringContaining("names an account") });
    expect(opening.kind === "refused" && opening.message).not.toContain("anthropic:sub");
    expect(started).toBeUndefined();
  });

  it("judges who pays on the model it picked, not on the first one", async () => {
    // Nothing can pay for the first model's harness; the picked one's account can.
    route({ auto: true, models: ["openai-codex/gpt-5.3-codex[harness=codex]", `${SECOND}[harness=claude]`] });
    expect((await open()).started).toMatchObject({ agent: "claude", model: SECOND });
    // And the other way round.
    saveAuthProfileStore({ version: 1, profiles: {}, usageStats: {} });
    flushRouterCaches();
    expect((await open()).opening).toMatchObject({ kind: "refused" });
  });

  it("chooses on the pool picked with the first message, which the chat's row does not hold yet", async () => {
    writePool("default", ["anthropic:sub"], ["arc"]);
    writePool("picked", ["anthropic:other"], ["arc", "claude"]);
    route({ auto: true, models: [FIRST, `${SECOND}[harness=claude]`] });
    const { started } = await open({ poolId: "picked" });
    expect(started).toMatchObject({ agent: "claude", model: SECOND, pickedPool: { poolId: "picked" } });
  });

  it("falls to the first model on its own Run on when the decision model gives no answer", async () => {
    autoPicks(undefined);
    route({ auto: true, models: [`${FIRST}[harness=claude]`, SECOND] });
    const { started } = await open();
    expect(started).toMatchObject({ agent: "claude", model: FIRST, modelInitiatedBy: "rule" });
  });

  it("starts at the level Auto picked only where the model is known to take it on that app", async () => {
    route({ auto: true, models: [FIRST, `${SECOND}[harness=claude]`] });
    // Auto hands on a level only where it moves the usual one.
    autoPicks(SECOND, "low");
    const startedWith = async (levels: string[], source: "arc" | "unreadable" = "arc") =>
      (
        await open({}, undefined, async () => ({
          agentId: "planner",
          harness: "claude",
          models: [SECOND],
          source,
          efforts: { [SECOND]: levels },
        }))
      ).started;
    const all = ["low", "medium", "high", "xhigh", "max"];
    const level = (await startedWith(all))?.effort;
    expect(all).toContain(level);
    expect(await startedWith(all.filter((other) => other !== level))).not.toHaveProperty("effort");
    expect(await startedWith(all, "unreadable")).not.toHaveProperty("effort");
  });

  it("reads an entry written by the model's alias as the router does, and starts on the model", async () => {
    cfg = {
      ...cfg,
      agents: { ...cfg.agents, defaults: { models: { [FIRST]: {}, [SECOND]: { alias: "second" } } } },
    };
    route({ auto: true, models: [FIRST, "second[harness=claude]"] });
    expect((await open()).started).toMatchObject({ agent: "claude", model: SECOND });
  });
});

describe("Auto pick on a rule for more than this agent", () => {
  const shared: RoutingPredicate[] = [{ provider: "agent", op: "in", value: ["planner", "main"] }];

  it("starts the chat where the picked model's entry says, not where the first one does", async () => {
    route({ auto: true, models: [FIRST, `${SECOND}[harness=claude]`] }, shared);
    expect((await open()).started).toMatchObject({ agent: "claude", model: SECOND, modelInitiatedBy: "auto" });
    route({ auto: true, models: [`${FIRST}[harness=claude]`, SECOND] }, shared);
    expect(await open()).toMatchObject({ opening: { kind: "none", auto: { model: SECOND } }, started: undefined });
  });

  it("is refused with the reason when the picked model's app can't start", async () => {
    writePool("default", ["anthropic:sub"], ["arc"]);
    route({ auto: true, models: [FIRST, `${SECOND}[harness=claude]`] }, shared);
    expect((await open()).opening).toMatchObject({
      kind: "refused",
      message: expect.stringContaining("does not allow Claude Code"),
    });
  });

  it("sends a model picked by hand where the first entry says, as before", async () => {
    route({ models: [`${FIRST}[harness=claude]`, SECOND] }, shared);
    const decided = await resolveSessionStartTarget({ agentId: "planner", cfg, requestedModel: SECOND });
    expect(decided).toMatchObject({ kind: "target", target: { harness: "claude" } });
  });
});

describe("Auto's pick on Antigravity while its sign-in is only at its limit", () => {
  const NODE = "node-dev-box-a-1111";
  const signIn = machineSignInProfileId(NODE, "google-antigravity", "home-a");
  const shared: RoutingPredicate[] = [{ provider: "agent", op: "in", value: ["planner", "main"] }];

  beforeEach(async () => {
    const by = { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 } as const;
    await changeMachine("box-alpha", () => ({
      write: { kind: "sidekick", name: "box-alpha", nodeId: NODE, setup: [], notes: "", provenance: by },
      result: undefined,
    }));
    upsertProvider({ id: "google", type: "google", enabled: true, discovery: false }, "operator");
    writeAccountPool({
      id: "default",
      name: "default",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub", "google:api"],
      harnessSignInRefs: [signIn],
      allowedHarnesses: ["arc", "claude", "antigravity"],
    });
    const plan = { type: "oauth" as const, provider: "anthropic", access: "tok", expires: Date.now() + 3_600_000 };
    saveAuthProfileStore({
      version: 1,
      profiles: {
        "anthropic:sub": plan,
        "google:api": { type: "api_key", provider: "google", key: "k" }, // secret-scan-ok: test fixture
        [signIn]: {
          type: "machine",
          provider: "google-antigravity",
          nodeId: NODE,
          home: "home-a",
          status: "signed-in",
          statusAt: Date.now() - 10_000,
        },
      },
      usageStats: { [signIn]: { usageCooldownUntil: Date.now() + 3_600_000, usageCooldownReason: "limit" } },
      agentUse: { [signIn]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
      accountPlace: { "anthropic:sub": "routable", "google:api": "routable" },
    });
    _routerInternals.primedCatalogForTests = {
      known: new Set([FIRST, SECOND, AGY_MODEL]),
      capabilities: new Map(),
      contextWindows: new Map(),
      inputs: new Map(),
      firstModelByProvider: new Map([
        ["anthropic", firstRow?.id ?? ""],
        ["google", agyRow?.id ?? ""],
      ]),
      signature: "auto-before-start-antigravity-fixture",
    };
    flushRouterCaches();
    autoPicks(AGY_MODEL);
  });

  it("can be a Google model Antigravity has", () => {
    expect(AGY_MODEL).toBe("google/gemini-4-neon");
  });

  it.each([
    ["the agent's own route", OWN],
    ["a rule for more than this agent", shared],
  ])("goes on to the next model on Arc, and keeps no pick, on %s", async (_name, when) => {
    route({ auto: true, models: [`${AGY_MODEL}[harness=antigravity]`, SECOND] }, when);
    const { opening, started } = await open();
    expect(started).toBeUndefined();
    expect(opening).toEqual({
      kind: "none",
      passedOverHarnessNote: expect.stringMatching(/^This chat runs on Arc/),
      // With the pick on it, the row would run the model that was passed over.
      auto: { row: { autoModelAsked: true } },
    });
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it("goes on to the next model in its own app, as the rule's model and not as Auto's pick", async () => {
    route({ auto: true, models: [`${AGY_MODEL}[harness=antigravity]`, `${SECOND}[harness=claude]`] });
    const { opening, started } = await open();
    expect(opening).toMatchObject({ kind: "opened" });
    expect(started).toMatchObject({ agent: "claude", model: SECOND, modelInitiatedBy: "rule" });
    expect(started).not.toHaveProperty("effort");
  });

  it("keeps the pick and names no model in the line when a second entry runs the picked model on Arc", async () => {
    route({ auto: true, models: [SECOND, `${AGY_MODEL}[harness=antigravity]`, AGY_MODEL] });
    const { opening, started } = await open();
    expect(started).toBeUndefined();
    // The rule's first model on Arc is another one than the pick, which the row keeps and the chat runs.
    expect(opening).toMatchObject({
      kind: "none",
      passedOverHarnessNote: expect.stringMatching(/^This chat runs on Arc: /),
      auto: { model: AGY_MODEL },
    });
  });

  describe("when the rule also names a removed account", () => {
    const REMOVED = `${SECOND}@anthropic:gone[harness=claude]`;
    const LIMITED = `${AGY_MODEL}[harness=antigravity]`;
    beforeEach(() => {
      recordRemovedAccounts(["anthropic:gone"], "operator", Date.UTC(2026, 11, 21));
      flushRouterCaches();
    });

    it.each([
      ["the agent's own route", OWN],
      ["a rule for more than this agent", shared],
    ])("is refused, and runs no later model, when that is the first one, on %s", async (_name, when) => {
      route({ models: [REMOVED, LIMITED, SECOND] }, when);
      const { opening, started } = await open({ startedOnAuto: true });
      expect(opening).toMatchObject({
        kind: "refused",
        message: expect.stringContaining("was removed"),
        // The pick was tried first, and only at its limit.
        diagnostics: [{ harness: "antigravity", code: "pool_sign_in_resting" }],
      });
      expect(started).toBeUndefined();
    });

    it("omits model ref, removal date, and routing settings text when sign-in locations are redacted", async () => {
      route({ models: [REMOVED, LIMITED, SECOND] }, OWN);
      const operatorOpen = await open({ startedOnAuto: true });
      expect(operatorOpen.opening).toMatchObject({ kind: "refused" });
      if (operatorOpen.opening.kind === "refused") {
        expect(operatorOpen.opening.message).toContain(SECOND);
        expect(operatorOpen.opening.message).toContain("Change that entry in Routing");
      }

      const redacted = await resolveSessionStartTarget({
        agentId: "planner",
        cfg,
        requestedModel: AGY_MODEL,
        modelByAuto: true,
        forAgent: true,
        redactSignInLocations: true,
      });
      expect(redacted).toMatchObject({
        kind: "refused",
        code: "removed_account",
        error:
          "The first routing entry for planner is on an account that was removed. Ask the operator. Nothing was started.",
        diagnostics: [{ harness: "antigravity", code: "pool_sign_in_resting" }],
      });
      if (redacted.kind === "refused") {
        expect(redacted.error).not.toContain(SECOND);
        expect(redacted.error).not.toContain("2026-12-21");
        expect(redacted.error).not.toContain("Change that entry in Routing");
        expect(redacted.error).not.toContain("reconnect");
      }
    });

    it("passes over a later one, as without Auto", async () => {
      route({ auto: true, models: [LIMITED, REMOVED, SECOND] }, shared);
      const { opening, started } = await open();
      expect(started).toBeUndefined();
      expect(opening).toMatchObject({ kind: "none", auto: { row: { autoModelAsked: true } } });
      expect(judge).toHaveBeenCalledTimes(1);
    });
  });

  it("is refused when no other model is listed", async () => {
    route({ auto: true, models: [`${AGY_MODEL}[harness=antigravity]`] });
    expect((await open()).opening).toMatchObject({ kind: "refused" });
  });
});

describe("a start that asks no decision model before its place is settled", () => {
  const both = [`${FIRST}[harness=claude]`, SECOND];
  it.each([
    ["when no model of the agent names a harness", { auto: true, models: [FIRST, SECOND] }, {}],
    ["when the models name Arc alone", { auto: true, models: [FIRST, `${SECOND}[harness=arc]`] }, {}],
    ["when Auto pick is off", { models: both }, {}],
    ["when a model was picked for the chat", { auto: true, models: both }, { model: SECOND }],
    ["when a place was picked for the chat", { auto: true, models: both }, { requestedHarness: "arc" as const }],
    ["for a recording, when no model names a harness", { auto: true, models: [FIRST, SECOND] }, { prompt: "" }],
  ])("%s", async (_name, use, params) => {
    route(use);
    const { opening } = await open(params);
    expect(judge).not.toHaveBeenCalled();
    expect(opening).not.toHaveProperty("auto");
  });

  it("for a recording: the first model's own place decides, and the chat does not ask later", async () => {
    route({ auto: true, models: both });
    expect((await open({ prompt: "" })).started).toMatchObject({
      agent: "claude",
      model: FIRST,
      modelInitiatedBy: "rule",
    });
    route({ auto: true, models: [FIRST, `${SECOND}[harness=claude]`] });
    expect((await open({ prompt: "" })).opening).toEqual({ kind: "none", auto: { row: { autoModelAsked: true } } });
    expect(judge).not.toHaveBeenCalled();
  });

  it("when the chat has started", async () => {
    route({ auto: true, models: both });
    const running = { sessionId: "s-1", updatedAt: 1 } as SessionEntry;
    expect((await open({}, running)).opening).toEqual({ kind: "none" });
    expect(judge).not.toHaveBeenCalled();
  });
});

describe("a chat whose own row can't be read", () => {
  const ask = (poolScope: NonNullable<Parameters<typeof askAutoAtStart>[0]["poolScope"]>) =>
    askAutoAtStart({ cfg, agentId: "planner", sessionKey: CHAT, prompt: "Refactor the billing module.", poolScope });

  it("asks nothing, since no pool is known to pay, and does not start", async () => {
    route({ auto: true, models: [FIRST, `${SECOND}[harness=claude]`] });
    const poolScope = { agentId: "planner", sessionRowUnreadable: true as const };
    expect(await ask(poolScope)).toBeUndefined();
    expect(judge).not.toHaveBeenCalled();
    expect(await resolveSessionStartTarget({ agentId: "planner", cfg, poolScope })).toMatchObject({ kind: "refused" });
  });

  it("asks on the pool picked with the message, which is known", async () => {
    writePool("picked", ["anthropic:other"], ["arc", "claude"]);
    route({ auto: true, models: [FIRST, `${SECOND}[harness=claude]`] });
    const picked = { sessionPoolId: "picked", sessionPoolAssignedBy: "operator" as const };
    expect(await ask({ agentId: "planner", sessionRowUnreadable: true, ...picked })).toMatchObject({ model: SECOND });
  });
});

describe("a chat another agent starts", () => {
  const ask = (turn: { unattended: boolean; outside: boolean }) =>
    askAutoAtStart({
      cfg,
      agentId: "planner",
      sessionKey: "agent:planner:subagent:a2a-22222222-2222-4222-8222-222222222222",
      prompt: "Refactor the billing module.",
      turn,
    });

  it("asks in the turn that starts it, on the pool that pays", async () => {
    route({ auto: true, models: [FIRST, `${SECOND}[harness=claude]`] });
    let seen: ReturnType<typeof currentTurnUseScope>;
    const answer = judge.getMockImplementation();
    judge.mockImplementation(async (request: JudgeRequest) => {
      seen = currentTurnUseScope();
      return await answer?.(request);
    });
    // As a teammate start runs: inside the starter's turn, on the starter's pool.
    const started = await runInTurnUseScope({ unattended: false, outside: true, poolId: "other" }, () =>
      ask({ unattended: true, outside: false }),
    );
    expect(started).toMatchObject({ model: SECOND });
    expect(seen).toEqual({ unattended: true, outside: true, poolId: "default" });
  });

  it("asks nothing for an agent's start on Auto when the rule's first model names a removed account", async () => {
    recordRemovedAccounts(["anthropic:gone"], "operator", Date.UTC(2026, 11, 21));
    route({ models: [`${FIRST}@anthropic:gone[harness=claude]`, SECOND] });
    const start = {
      cfg,
      agentId: "planner",
      sessionKey: "agent:planner:subagent:a2a-33333333-3333-4333-8333-333333333333",
      prompt: "Refactor the billing module.",
      startedOnAuto: true,
    };
    expect(await askAutoAtStart({ ...start, startedByAgent: true })).toBeUndefined();
    expect(judge).not.toHaveBeenCalled();
    expect(await resolveSessionStartTarget({ agentId: "planner", cfg, forAgent: true })).toMatchObject({
      kind: "refused",
      code: "removed_account",
    });
    // A person's own start on Auto is their pick for that chat, and overrides the rule.
    expect(await askAutoAtStart(start)).toMatchObject({ model: SECOND });
  });

  it("keeps Auto's pick as Auto's when the harness is started", async () => {
    route({ auto: true, models: [FIRST, `${SECOND}[harness=claude]`] });
    const auto = await ask({ unattended: false, outside: false });
    const spawn = vi.fn<StartHarnessDeps["spawn"]>(async () => ({
      status: "accepted",
      childSessionKey: "agent:planner:acp:new",
      runId: "run-1",
    }));
    const started = await startHarnessTeammate(
      { agentId: "planner", title: "Refactor", message: "Refactor the billing module." },
      { agentSessionKey: "agent:main:main", config: cfg },
      {
        spawn,
        drives: () => true,
        mayStartHarness: async () => true,
        startOutsideRouting: async (_input, _options, start) => ({ result: await start() }),
        arcTeams: { read: () => undefined, write: async () => true },
        agentUse: { readFacts: async () => ({ kind: "untouched" }) },
        models: async () => ({ agentId: "planner", harness: "claude", models: [SECOND], source: "arc" }),
      },
      auto,
    );
    expect(started.status, String(started.error)).toBe("accepted");
    expect(spawn.mock.calls[0]?.[0]).toMatchObject({ harness: "claude", model: SECOND, modelInitiatedBy: "auto" });
    expect(judge).toHaveBeenCalledTimes(1);
  });
});

describe("a chat started on Auto from the picker", () => {
  it("runs where the agent's own route says for the model Auto picked", async () => {
    route({ models: [FIRST, `${SECOND}[harness=claude]`] });
    expect((await open({ startedOnAuto: true })).started).toMatchObject({ agent: "claude", model: SECOND });
  });
});
