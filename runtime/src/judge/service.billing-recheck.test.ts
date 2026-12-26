/**
 * An account that ran out of credits is asked again while decision calls pass it over, and serves them again once its
 * provider answers. The real credential store and the real choice of account; only the provider's answers are made up.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recheckAuthSingleStoreEnabled, resolveAuthStorePath } from "../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import type { ProfileUsageStats } from "../agents/auth-profiles/types.js";
import { type CooldownEvent, setCooldownEventSink } from "../agents/cooldown/events.js";
import { createHelperModelChooser } from "../agents/routing/helper-model.runtime.js";
import { runInTurnUseScope, runOutsideAnyTurn } from "../agents/turn-use-scope.js";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { buildProviderHealthSnapshot } from "../gateway/server-methods/provider-health.js";
import { BILLING_RECHECK_INTERVAL_MS, resetBillingRechecksForTests } from "./billing-recheck.js";
import { judge, productionDeps, resolveJudgementTarget, type JudgeServiceDeps } from "./service.js";
import { JudgementError, type JudgementAdapter } from "./types.js";

const HOUR = 60 * 60_000;
const LEAD = "typesafe:default";
const questions: JudgementQuestions = { needed: { type: "noul", instructions: "Is it needed?" } };
const state = { brief: "a request" };

describe("a decision account resting for billing", () => {
  let root: string;
  let agentDir: string;
  let events: CooldownEvent[];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "judge-billing-recheck-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
    recheckAuthSingleStoreEnabled();
    events = [];
    setCooldownEventSink((event) => events.push(event));
    resetBillingRechecksForTests();
  });

  afterEach(() => {
    setCooldownEventSink(null);
    clearRuntimeAuthProfileStoreSnapshots();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    recheckAuthSingleStoreEnabled();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A lead decision account at rest since `ago`, and a second provider that serves meanwhile. */
  function restingStore(stats: Partial<ProfileUsageStats> = {}, extra: Record<string, unknown> = {}): void {
    const now = Date.now();
    const storePath = resolveAuthStorePath(agentDir);
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        profiles: {
          [LEAD]: { type: "api_key", provider: "typesafe", key: "lead-fixture" }, // secret-scan-ok: inert fixture
          "openai:default": { type: "api_key", provider: "openai", key: "second-fixture" }, // secret-scan-ok: inert fixture
        },
        usageStats: {
          [LEAD]: {
            disabledReason: "billing",
            disabledUntil: now + 5 * HOUR,
            lastFailureAt: now - 2 * BILLING_RECHECK_INTERVAL_MS,
            errorCount: 1,
            failureCounts: { billing: 1 },
            ...stats,
          },
        },
        ...extra,
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
  }

  function adapter(provider: string, answer: () => Promise<number> = async () => 0.9) {
    const spy = vi.fn<JudgementAdapter["judge"]>(async ({ model, questions: asked }) => {
      const noul = await answer();
      return {
        model,
        answers: Object.fromEntries(Object.keys(asked).map((id) => [id, { type: "noul" as const, noul }])),
      };
    });
    return { provider, supports: ["choice", "score", "noul"] as JudgementAdapter["supports"], judge: spy };
  }

  function depsWith(lead: JudgementAdapter, second: JudgementAdapter): JudgeServiceDeps {
    return {
      ...productionDeps({ agentDir }),
      chain: () => ["typesafe/jev-1.13.0", "openai/gpt-6-luna"],
      adapters: [lead, second],
      resolveBaseUrl: () => "https://api.example.com/v1",
      sleep: async () => {},
    };
  }

  /** The recheck as another agent's calls run it. */
  const recheckOf = (dir: string) => ({ recheckBilling: productionDeps({ agentDir: dir }).recheckBilling });

  const statsNow = () => {
    clearRuntimeAuthProfileStoreSnapshots();
    return ensureAuthProfileStore(agentDir).usageStats?.[LEAD];
  };
  /** Lets work started beside a call finish. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const refusal = () => new JudgementError("account", "no credits", 402, { billing: true });

  it("is asked once beside the call, and serves the next one when its provider answers", async () => {
    restingStore();
    const lead = adapter("typesafe");
    const second = adapter("openai");
    const first = await judge({ state, questions, agentDir }, depsWith(lead, second));
    expect(first.provider).toBe("openai");
    await vi.waitFor(() => expect(events).toEqual([{ type: "cleared", profileId: LEAD, provider: "typesafe" }]));
    expect(lead.judge).toHaveBeenCalledOnce();
    expect(lead.judge.mock.calls[0]?.[0].state).not.toEqual(state);
    expect(statsNow()?.disabledUntil).toBeUndefined();
    expect(buildProviderHealthSnapshot(ensureAuthProfileStore(agentDir), Date.now()).issues).toEqual([]);

    const next = await judge({ state, questions, agentDir }, depsWith(lead, second));
    expect(next.provider).toBe("typesafe");
  });

  it("never holds the call that found it resting", async () => {
    restingStore();
    const lead = adapter("typesafe", () => new Promise<number>(() => {}));
    const result = await judge({ state, questions, agentDir }, depsWith(lead, adapter("openai")));
    expect(result.provider).toBe("openai");
  });

  it("keeps its rest as it was when it is refused again, and is not asked again within the interval", async () => {
    restingStore();
    const before = statsNow();
    const lead = adapter("typesafe", async () => {
      throw refusal();
    });
    const deps = depsWith(lead, adapter("openai"));
    await Promise.all([judge({ state, questions, agentDir }, deps), judge({ state, questions, agentDir }, deps)]);
    await settle();
    await judge({ state, questions, agentDir }, deps);
    await settle();
    expect(lead.judge).toHaveBeenCalledOnce();
    expect(statsNow()).toEqual(before);
    expect(events).toEqual([]);

    const later = Date.now() + BILLING_RECHECK_INTERVAL_MS + 1;
    await judge({ state, questions, agentDir }, { ...deps, now: () => later });
    await settle();
    expect(lead.judge).toHaveBeenCalledTimes(2);
  });

  it("is rechecked for a call that names its model", async () => {
    restingStore();
    const lead = adapter("typesafe");
    const deps = depsWith(lead, adapter("openai"));
    await expect(judge({ state, questions, agentDir, model: "typesafe/jev-1.13.0" }, deps)).rejects.toThrow();
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(resolveJudgementTarget({ agentDir }, depsWith(lead, adapter("openai")))?.provider).toBe("typesafe");
  });

  it.each([
    ["refused a moment ago", { lastFailureAt: Date.now() }, {}],
    ["told when to come back", { nextProbeAt: Date.now() + HOUR }, {}],
    ["resting for a refused key", { disabledReason: "auth_permanent" as const }, {}],
    ["also at its usage limit", { usageCooldownUntil: Date.now() + HOUR }, {}],
    ["switched off by the operator", {}, { operatorDisabled: { [LEAD]: { setAt: Date.now() } } }],
    ["kept out of decisions", {}, { accountKindPlaces: { [LEAD]: { places: { judgement: "not_routable" } } } }],
  ])("is not asked while it is %s", async (_why, stats, extra) => {
    restingStore(stats, extra);
    const before = statsNow();
    const lead = adapter("typesafe");
    const result = await judge({ state, questions, agentDir }, depsWith(lead, adapter("openai")));
    await settle();
    expect(result.provider).toBe("openai");
    expect(lead.judge).not.toHaveBeenCalled();
    expect(statsNow()).toEqual(before);
  });

  it("is not asked for somebody else's turn while it is off for other people's use", async () => {
    restingStore({}, { othersUse: { [LEAD]: { allowed: false, by: "operator", at: new Date().toISOString() } } });
    const lead = adapter("typesafe");
    await runInTurnUseScope({ unattended: false, outside: true }, () =>
      judge({ state, questions, agentDir }, depsWith(lead, adapter("openai"))).catch(() => undefined),
    );
    await settle();
    expect(lead.judge).not.toHaveBeenCalled();
  });

  it("is asked for a helper job that finds no decision model, and by no lookup", async () => {
    // The only decision account there is: the job goes to a chat model, so nothing else would ever ask it again.
    restingStore({}, { profiles: { [LEAD]: { type: "api_key", provider: "typesafe", key: "lead-fixture" } } }); // secret-scan-ok: inert fixture
    const answer = { model: "jev-1.13.0", answers: { probe: { type: "noul", noul: 0.9 } } };
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200 }));
    vi.stubGlobal("fetch", fetchFn);
    const inside = { unattended: false, outside: false };

    expect(runInTurnUseScope(inside, () => resolveJudgementTarget({ cfg: {}, agentDir }))).toBeNull();
    expect(runOutsideAnyTurn(() => resolveJudgementTarget({ cfg: {}, agentDir }))).toBeNull();
    await settle();
    expect(fetchFn).not.toHaveBeenCalled();

    const chooser = createHelperModelChooser(
      { config: {}, agentId: "main", agentDir },
      { scope: "test-helper-job", label: "a test job" },
    );
    expect(runInTurnUseScope(inside, () => chooser.choose())?.kind).not.toBe("judgement");
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(runInTurnUseScope(inside, () => chooser.choose())?.kind).toBe("judgement");
  });

  it("is rechecked when the list's own pick is asked by name", async () => {
    restingStore();
    const lead = adapter("typesafe");
    const params = { state, questions, agentDir, model: "openai/gpt-6-luna", automatic: true };
    expect((await judge(params, depsWith(lead, adapter("openai")))).provider).toBe("openai");
    await vi.waitFor(() => expect(events).toHaveLength(1));
  });

  it("is asked once for all the agents that share its store", async () => {
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
    vi.stubEnv("PLAYER_ONE_HOME", root);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("PLAYER_ONE_AGENT_DIR", agentDir);
    expect(recheckAuthSingleStoreEnabled()).toBe(true);
    restingStore();
    const lead = adapter("typesafe", async () => {
      throw refusal();
    });
    for (const each of [agentDir, path.join(root, "second-agent")]) {
      const deps = { ...depsWith(lead, adapter("openai")), ...recheckOf(each) };
      await judge({ state, questions, agentDir: each }, deps);
      await settle();
    }
    expect(lead.judge).toHaveBeenCalledOnce();
  });

  it("is asked on a model the operator uses, never on an ignored one", async () => {
    restingStore();
    const lead = adapter("typesafe");
    const deps = {
      ...depsWith(lead, adapter("openai")),
      chain: () => ["typesafe/ignored-model", "typesafe/jev-1.13.0", "openai/gpt-6-luna"],
      ignored: () => new Set(["typesafe/ignored-model"]),
    };
    await judge({ state, questions, agentDir }, deps);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(lead.judge.mock.calls.map(([request]) => request.model)).toEqual(["jev-1.13.0"]);
  });

  it("keeps a refusal of another kind that arrived while it was being asked", async () => {
    restingStore();
    const lead = adapter("typesafe", async () => {
      restingStore({ disabledReason: "auth_permanent", failureCounts: { auth_permanent: 1 } });
      return 0.9;
    });
    await judge({ state, questions, agentDir }, depsWith(lead, adapter("openai")));
    await settle();
    expect(lead.judge).toHaveBeenCalledOnce();
    expect(statsNow()?.disabledReason).toBe("auth_permanent");
    expect(events).toEqual([]);
  });
});
